import { DatabaseSync, type StatementSync } from "node:sqlite";
import { chmodSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { Address, Hex } from "viem";
import { deny, type AssetId } from "./config.js";
import { checkDaily } from "./policy.js";
import { randomId } from "./secrets.js";

/** Statuses that hold budget: nothing about them is final yet. */
export const OPEN = [
  "reserved",
  "signed",
  "submitted",
  "submitted_external",
  "needs_review",
] as const;
const OPEN_SQL = OPEN.map((s) => `'${s}'`).join(",");
export const SCHEMA_VERSION = "2";
export const QUARANTINE_TENANT = "quarantine:v1";

export type SendRow = {
  id: string;
  tenant: string;
  agent: string | null;
  idem: string;
  asset: string;
  wallet: string;
  signer: Address;
  recipient: Address;
  amount: bigint;
  chain: number;
  nonce: number | null;
  hash: Hex | null;
  raw: Hex | null;
  status: string;
  policy_version: string;
  settled_day: string | null;
  request: string | null;
};
export type WalletRow = {
  id: string;
  tenant: string;
  address: Address;
  kind: "watch" | "external" | "managed";
  label: string;
  approver: boolean;
  sealed_key: string | null;
  per_tx: bigint;
  daily: bigint;
  recipients: Address[];
  assets: AssetId[];
  allow_mainnet: boolean;
  policy_version: number;
};
export type AgentRow = {
  id: string;
  tenant: string;
  name: string;
  scopes: string[];
  wallets: string[];
  per_tx: bigint;
  daily: bigint;
  delegated: boolean;
  expires_at: number;
  revoked_at: number | null;
  paused: boolean;
};
export type RequestRow = {
  id: string;
  tenant: string;
  agent: string | null;
  idem: string;
  asset: AssetId;
  wallet: string;
  sender: Address;
  recipient: Address;
  amount: bigint;
  chain: number;
  token: Address;
  status: string;
  expires_at: number;
  send: string | null;
};
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tenants(id TEXT PRIMARY KEY, sends_paused INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wallets(
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, address TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('watch','external','managed')),
  label TEXT NOT NULL DEFAULT '', approver INTEGER NOT NULL DEFAULT 0, sealed_key TEXT,
  per_tx INTEGER NOT NULL DEFAULT 0, daily INTEGER NOT NULL DEFAULT 0,
  recipients TEXT NOT NULL DEFAULT '[]', assets TEXT NOT NULL DEFAULT '["base-sepolia-tusdt"]',
  allow_mainnet INTEGER NOT NULL DEFAULT 0, policy_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS wallets_live ON wallets(tenant,address) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS agents(
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL,
  scopes TEXT NOT NULL, wallets TEXT NOT NULL, per_tx INTEGER NOT NULL, daily INTEGER NOT NULL,
  delegated INTEGER NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  revoked_at INTEGER, paused INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS payment_sends(
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, agent TEXT, idem TEXT NOT NULL, asset TEXT NOT NULL,
  wallet TEXT NOT NULL, signer TEXT NOT NULL, recipient TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>0), chain INTEGER NOT NULL, nonce INTEGER,
  hash TEXT, raw TEXT, status TEXT NOT NULL, policy_version TEXT NOT NULL, settled_day TEXT,
  request TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(tenant,idem), UNIQUE(chain,signer,nonce));
CREATE INDEX IF NOT EXISTS sends_wallet ON payment_sends(wallet,status,settled_day);
CREATE INDEX IF NOT EXISTS sends_agent ON payment_sends(agent,status,settled_day);
CREATE INDEX IF NOT EXISTS sends_hash ON payment_sends(hash);
CREATE TABLE IF NOT EXISTS send_attempts(send TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(send,hash));
CREATE TABLE IF NOT EXISTS payment_requests(
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, agent TEXT, idem TEXT NOT NULL, asset TEXT NOT NULL,
  wallet TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, amount INTEGER NOT NULL,
  chain INTEGER NOT NULL, token TEXT NOT NULL, status TEXT NOT NULL, expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL, send TEXT, UNIQUE(tenant,idem));
CREATE TABLE IF NOT EXISTS link_challenges(
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, address TEXT NOT NULL, approver INTEGER NOT NULL,
  message TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS merchants(
  tenant TEXT PRIMARY KEY, sealed_key TEXT NOT NULL, asset TEXT NOT NULL,
  success_url TEXT NOT NULL, cancel_url TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS merchant_links(
  tenant TEXT NOT NULL, reference TEXT NOT NULL, asset TEXT NOT NULL, amount INTEGER NOT NULL,
  checkout_url TEXT NOT NULL, intent_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(tenant,reference));
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tenant TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, decision TEXT NOT NULL, policy_version TEXT, request_id TEXT);
CREATE INDEX IF NOT EXISTS audit_tenant ON audit(tenant,id);`;

export type LedgerOptions = {
  /** Address of the v0.1 operator wallet. v1 rows signed by any other key are quarantined. */
  operator?: Address;
  now?: () => number;
};

/**
 * Durable payment journal, tenant-scoped. Every read that returns business
 * data takes a tenant; only the reconciler reads across tenants, and it only
 * applies public chain facts.
 */
export class Ledger {
  readonly db: DatabaseSync;
  readonly now: () => number;
  /** Path of the copy taken before a v1 → v2 migration, when one ran. */
  backup?: string;
  constructor(
    readonly path: string,
    opts: LedgerOptions = {},
  ) {
    this.now = opts.now || Date.now;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (process.platform !== "win32") chmodSync(path, 0o600);
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
    );
    this.migrate(opts.operator);
  }
  private q(sql: string): StatementSync {
    const s = this.db.prepare(sql);
    s.setReadBigInts(true);
    return s;
  }
  utcDay(at = this.now()) {
    return new Date(at).toISOString().slice(0, 10);
  }
  close() {
    this.db.close();
  }
  tx<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = run();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private migrate(operator?: Address) {
    const has = (t: string) =>
      !!this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(t);
    const legacy = has("sends") && !has("meta");
    if (legacy) {
      // Keep a restorable copy of the v1 journal before touching it.
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
      let target = this.path + ".v1-backup-" + stamp;
      while (existsSync(target)) target += "x";
      this.db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'");
      this.backup = target;
    }
    this.tx(() => {
      this.db.exec(SCHEMA);
      if (legacy) {
        const rows = this.q("SELECT * FROM sends").all() as any[];
        const insert = this.q(`INSERT INTO payment_sends(id,tenant,agent,idem,asset,wallet,signer,recipient,amount,chain,nonce,hash,raw,status,policy_version,settled_day,request,created_at,updated_at)
          VALUES(?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,'v1',?,NULL,?,?)`);
        for (const r of rows) {
          let asset = "unknown",
            recipient = "",
            sender = String(r.signer);
          try {
            const t = JSON.parse(String(r.terms));
            [asset, sender, recipient] = [t[0], t[1], t[2]];
          } catch {}
          // Only rows the configured operator key signed belong to the operator.
          const owned =
            operator &&
            String(r.signer).toLowerCase() === operator.toLowerCase() &&
            sender.toLowerCase() === operator.toLowerCase();
          const status =
            r.status === "reserved" ? (r.raw ? "signed" : "reserved") : String(r.status);
          const now = this.now();
          insert.run(
            randomId(),
            owned ? "operator" : QUARANTINE_TENANT,
            String(r.id),
            asset,
            owned ? "operator" : "quarantine",
            String(r.signer),
            recipient,
            r.amount,
            r.chain,
            r.nonce,
            r.hash,
            r.raw,
            status,
            r.settled_day,
            now,
            now,
          );
        }
        this.db.exec("ALTER TABLE sends RENAME TO sends_v1");
        // Signed bytes now live only in payment_sends.
        this.db.exec("UPDATE sends_v1 SET raw=NULL");
      }
      this.db
        .prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('schema',?)")
        .run(SCHEMA_VERSION);
    });
  }

  // ---------- sends ----------
  private send(r: any): SendRow {
    return {
      ...r,
      amount: BigInt(r.amount),
      chain: Number(r.chain),
      nonce: n(r.nonce),
    } as SendRow;
  }
  findSend(tenant: string, idem: string): SendRow | undefined {
    const r = this.q("SELECT * FROM payment_sends WHERE tenant=? AND idem=?").get(
      tenant,
      idem,
    );
    return r ? this.send(r) : undefined;
  }
  sendById(id: string) {
    const r = this.q("SELECT * FROM payment_sends WHERE id=?").get(id);
    return r ? this.send(r) : undefined;
  }
  sendByHash(hash: Hex, chain: number): SendRow | undefined {
    const r = this.q(
      `SELECT s.* FROM payment_sends s LEFT JOIN send_attempts a ON a.send=s.id
       WHERE s.chain=? AND (s.hash=? OR a.hash=?) LIMIT 1`,
    ).get(chain, hash, hash);
    return r ? this.send(r) : undefined;
  }
  attempts(id: string): Hex[] {
    return (
      this.q("SELECT hash FROM send_attempts WHERE send=? ORDER BY created_at").all(
        id,
      ) as any[]
    ).map((r) => r.hash);
  }
  /** Spent (finalized today) and open amounts for a wallet or agent. */
  usage(column: "wallet" | "agent", value: string, omit = "") {
    const row = this.q(`SELECT
      COALESCE(SUM(CASE WHEN status='finalized' THEN amount ELSE 0 END),0) AS spent,
      COALESCE(SUM(CASE WHEN status IN (${OPEN_SQL}) THEN amount ELSE 0 END),0) AS reserved
      FROM payment_sends WHERE ${column}=? AND id<>?
      AND (status IN (${OPEN_SQL}) OR (status='finalized' AND settled_day=?))`).get(
      value,
      omit,
      this.utcDay(),
    ) as { spent: bigint; reserved: bigint };
    return row;
  }
  checkBudget(
    wallet: string,
    walletDaily: bigint,
    amount: bigint,
    agent?: { id: string; daily: bigint },
    omit = "",
  ) {
    const w = this.usage("wallet", wallet, omit);
    checkDaily(walletDaily, w.spent, w.reserved, amount);
    if (agent) {
      const a = this.usage("agent", agent.id, omit);
      checkDaily(agent.daily, a.spent, a.reserved, amount, "AGENT_DAILY_LIMIT_USD");
    }
  }
  /**
   * Reserve budget and, for server-held signers, the nonce, before any signature
   * exists. A signature produced afterwards can only spend reserved budget at a
   * nonce no other request holds.
   */
  reserve(r: {
    tenant: string;
    agent: string | null;
    idem: string;
    asset: AssetId;
    wallet: string;
    signer: Address;
    recipient: Address;
    amount: bigint;
    chain: number;
    pendingNonce: number | null;
    policyVersion: string;
    walletDaily: bigint;
    agentDaily?: bigint;
    request?: string;
    externalHash?: Hex;
  }): SendRow {
    return this.tx(() => {
      const prior = this.findSend(r.tenant, r.idem);
      if (prior) {
        sameTerms(prior, r);
        return prior;
      }
      this.checkBudget(
        r.wallet,
        r.walletDaily,
        r.amount,
        r.agent && r.agentDaily !== undefined
          ? { id: r.agent, daily: r.agentDaily }
          : undefined,
      );
      let nonce: number | null = null;
      if (r.pendingNonce !== null) {
        const top = this.q(
          "SELECT MAX(nonce) AS top FROM payment_sends WHERE chain=? AND signer=? AND nonce IS NOT NULL",
        ).get(r.chain, r.signer) as { top: bigint | null };
        nonce = Math.max(
          r.pendingNonce,
          top.top === null ? 0 : Number(top.top) + 1,
        );
      }
      const id = randomId();
      const now = this.now();
      this.q(`INSERT INTO payment_sends(id,tenant,agent,idem,asset,wallet,signer,recipient,amount,chain,nonce,hash,raw,status,policy_version,settled_day,request,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL,?,?,?)`).run(
        id,
        r.tenant,
        r.agent,
        r.idem,
        r.asset,
        r.wallet,
        r.signer,
        r.recipient,
        r.amount,
        r.chain,
        nonce,
        r.externalHash || null,
        r.externalHash ? "submitted_external" : "reserved",
        r.policyVersion,
        r.request || null,
        now,
        now,
      );
      if (r.externalHash)
        this.q("INSERT OR IGNORE INTO send_attempts VALUES(?,?,?)").run(
          id,
          r.externalHash,
          now,
        );
      return this.sendById(id)!;
    });
  }
  /** Persist the exact signed bytes before they leave the process. */
  signed(id: string, hash: Hex, raw: Hex) {
    const now = this.now();
    this.tx(() => {
      this.q(
        "UPDATE payment_sends SET hash=?,raw=?,status='signed',updated_at=? WHERE id=? AND status IN ('reserved','signed')",
      ).run(hash, raw, now, id);
      this.q("INSERT OR IGNORE INTO send_attempts VALUES(?,?,?)").run(id, hash, now);
    });
  }
  /** Signing failed before any bytes existed: nothing can be broadcast, release the row. */
  discard(id: string) {
    this.q(
      "DELETE FROM payment_sends WHERE id=? AND status='reserved' AND hash IS NULL AND NOT EXISTS(SELECT 1 FROM send_attempts WHERE send=?)",
    ).run(id, id);
  }
  submitted(id: string) {
    this.q(
      "UPDATE payment_sends SET status='submitted',updated_at=? WHERE id=? AND status='signed'",
    ).run(this.now(), id);
  }
  /** v0.1 call shape: settle by transaction hash (any attempt of the payment). */
  settle(hash: Hex, success: boolean, day: string) {
    const r = this.q(
      "SELECT s.id FROM payment_sends s LEFT JOIN send_attempts a ON a.send=s.id WHERE s.hash=? OR a.hash=? LIMIT 1",
    ).get(hash.toLowerCase(), hash.toLowerCase()) as { id: string } | undefined;
    if (r) this.resolve(r.id, success ? "finalized" : "reverted", day);
  }
  /** finalized / reverted / mismatch release or book the amount; needs_review keeps it held. */
  resolve(
    id: string,
    status: "finalized" | "reverted" | "mismatch" | "needs_review",
    day: string | null,
    hash?: Hex,
  ) {
    const keep = status === "needs_review";
    this.q(
      `UPDATE payment_sends SET status=?,settled_day=?,${keep ? "" : "raw=NULL,"}hash=COALESCE(?,hash),updated_at=?
       WHERE id=? AND status IN (${OPEN_SQL})`,
    ).run(status, day, hash || null, this.now(), id);
  }
  openSends(): SendRow[] {
    return (
      this.q(
        "SELECT * FROM payment_sends WHERE status IN ('signed','submitted','submitted_external') ORDER BY created_at",
      ).all() as any[]
    ).map((r) => this.send(r));
  }

  // ---------- tenants ----------
  ensureTenant(id: string) {
    this.q("INSERT OR IGNORE INTO tenants(id,sends_paused,created_at) VALUES(?,0,?)").run(
      id,
      this.now(),
    );
  }
  tenantPaused(id: string) {
    const r = this.q("SELECT sends_paused FROM tenants WHERE id=?").get(id) as any;
    return !!r && Number(r.sends_paused) === 1;
  }
  setTenantPaused(id: string, paused: boolean) {
    this.ensureTenant(id);
    this.q("UPDATE tenants SET sends_paused=? WHERE id=?").run(paused ? 1 : 0, id);
  }

  // ---------- wallets ----------
  private wallet(r: any): WalletRow {
    return {
      ...r,
      approver: Number(r.approver) === 1,
      per_tx: BigInt(r.per_tx),
      daily: BigInt(r.daily),
      recipients: JSON.parse(r.recipients),
      assets: JSON.parse(r.assets),
      allow_mainnet: Number(r.allow_mainnet) === 1,
      policy_version: Number(r.policy_version),
    };
  }
  wallets(tenant: string): WalletRow[] {
    return (
      this.q(
        "SELECT * FROM wallets WHERE tenant=? AND revoked_at IS NULL ORDER BY created_at",
      ).all(tenant) as any[]
    ).map((r) => this.wallet(r));
  }
  walletById(tenant: string, id: string) {
    const r = this.q(
      "SELECT * FROM wallets WHERE tenant=? AND id=? AND revoked_at IS NULL",
    ).get(tenant, id);
    return r ? this.wallet(r) : undefined;
  }
  addWallet(w: {
    tenant: string;
    address: Address;
    kind: WalletRow["kind"];
    label: string;
    approver?: boolean;
    sealedKey?: string;
    id?: string;
  }) {
    this.ensureTenant(w.tenant);
    const id = w.id || "w_" + randomId(9);
    try {
      this.q(
        "INSERT INTO wallets(id,tenant,address,kind,label,approver,sealed_key,created_at) VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        id,
        w.tenant,
        w.address,
        w.kind,
        w.label,
        w.approver ? 1 : 0,
        w.sealedKey || null,
        this.now(),
      );
    } catch {
      deny("WALLET_EXISTS", "This address is already connected to the account.");
    }
    return this.walletById(w.tenant, id)!;
  }
  revokeWallet(tenant: string, id: string) {
    return (
      Number(
        this.q(
          "UPDATE wallets SET revoked_at=?,sealed_key=NULL WHERE tenant=? AND id=? AND revoked_at IS NULL",
        ).run(this.now(), tenant, id).changes,
      ) > 0
    );
  }
  setPolicy(
    tenant: string,
    id: string,
    p: {
      perTx: bigint;
      daily: bigint;
      recipients: Address[];
      assets: AssetId[];
      allowMainnet: boolean;
    },
  ) {
    const r = this.q(
      `UPDATE wallets SET per_tx=?,daily=?,recipients=?,assets=?,allow_mainnet=?,policy_version=policy_version+1
       WHERE tenant=? AND id=? AND revoked_at IS NULL`,
    ).run(
      p.perTx,
      p.daily,
      JSON.stringify(p.recipients),
      JSON.stringify(p.assets),
      p.allowMainnet ? 1 : 0,
      tenant,
      id,
    );
    if (!Number(r.changes)) deny("NOT_FOUND", "Wallet not found.");
    return this.walletById(tenant, id)!;
  }

  // ---------- agents ----------
  private agent(r: any): AgentRow {
    return {
      ...r,
      scopes: JSON.parse(r.scopes),
      wallets: JSON.parse(r.wallets),
      per_tx: BigInt(r.per_tx),
      daily: BigInt(r.daily),
      delegated: Number(r.delegated) === 1,
      expires_at: Number(r.expires_at),
      revoked_at: n(r.revoked_at),
      paused: Number(r.paused) === 1,
    };
  }
  createAgent(a: {
    tenant: string;
    name: string;
    tokenHash: string;
    scopes: string[];
    wallets: string[];
    perTx: bigint;
    daily: bigint;
    delegated: boolean;
    expiresAt: number;
  }) {
    this.ensureTenant(a.tenant);
    const id = "ag_" + randomId(9);
    this.q(
      "INSERT INTO agents(id,tenant,name,token_hash,scopes,wallets,per_tx,daily,delegated,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      id,
      a.tenant,
      a.name,
      a.tokenHash,
      JSON.stringify(a.scopes),
      JSON.stringify(a.wallets),
      a.perTx,
      a.daily,
      a.delegated ? 1 : 0,
      a.expiresAt,
      this.now(),
    );
    return this.agentById(a.tenant, id)!;
  }
  agentByToken(tokenHash: string): AgentRow | undefined {
    const r = this.q("SELECT * FROM agents WHERE token_hash=?").get(tokenHash);
    return r ? this.agent(r) : undefined;
  }
  agentById(tenant: string, id: string) {
    const r = this.q("SELECT * FROM agents WHERE tenant=? AND id=?").get(tenant, id);
    return r ? this.agent(r) : undefined;
  }
  agents(tenant: string) {
    return (
      this.q("SELECT * FROM agents WHERE tenant=? ORDER BY created_at").all(
        tenant,
      ) as any[]
    ).map((r) => this.agent(r));
  }
  revokeAgent(tenant: string, id: string) {
    return (
      Number(
        this.q(
          "UPDATE agents SET revoked_at=? WHERE tenant=? AND id=? AND revoked_at IS NULL",
        ).run(this.now(), tenant, id).changes,
      ) > 0
    );
  }
  pauseAgent(tenant: string, id: string, paused: boolean) {
    return (
      Number(
        this.q("UPDATE agents SET paused=? WHERE tenant=? AND id=?").run(
          paused ? 1 : 0,
          tenant,
          id,
        ).changes,
      ) > 0
    );
  }

  // ---------- approval requests ----------
  private request(r: any): RequestRow {
    return {
      ...r,
      amount: BigInt(r.amount),
      chain: Number(r.chain),
      expires_at: Number(r.expires_at),
    };
  }
  createRequest(r: Omit<RequestRow, "id" | "status" | "send">): RequestRow {
    return this.tx(() => {
      const prior = this.q(
        "SELECT * FROM payment_requests WHERE tenant=? AND idem=?",
      ).get(r.tenant, r.idem);
      if (prior) {
        const p = this.request(prior);
        sameTerms(
          { asset: p.asset, signer: p.sender, recipient: p.recipient, amount: p.amount },
          { asset: r.asset, signer: r.sender, recipient: r.recipient, amount: r.amount },
        );
        return p;
      }
      if (this.findSend(r.tenant, r.idem))
        deny("IDEMPOTENCY_CONFLICT", "This key already identifies a different payment.");
      const id = "pr_" + randomId(18);
      this.q(`INSERT INTO payment_requests(id,tenant,agent,idem,asset,wallet,sender,recipient,amount,chain,token,status,expires_at,created_at,send)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'awaiting_approval',?,?,NULL)`).run(
        id,
        r.tenant,
        r.agent,
        r.idem,
        r.asset,
        r.wallet,
        r.sender,
        r.recipient,
        r.amount,
        r.chain,
        r.token,
        r.expires_at,
        this.now(),
      );
      return this.requestById(id)!;
    });
  }
  requestByIdem(tenant: string, idem: string): RequestRow | undefined {
    const r = this.q("SELECT * FROM payment_requests WHERE tenant=? AND idem=?").get(
      tenant,
      idem,
    );
    return r ? this.request(r) : undefined;
  }
  /** Lookup by the unguessable id; callers that act for a tenant must compare the tenant. */
  requestById(id: string): RequestRow | undefined {
    const r = this.q("SELECT * FROM payment_requests WHERE id=?").get(id);
    return r ? this.request(r) : undefined;
  }
  /** Moves a request out of awaiting_approval exactly once. */
  takeRequest(id: string, status: string, send?: string) {
    return (
      Number(
        this.q(
          "UPDATE payment_requests SET status=?,send=COALESCE(?,send) WHERE id=? AND status='awaiting_approval' AND expires_at>?",
        ).run(status, send || null, id, this.now()).changes,
      ) > 0
    );
  }
  setRequest(id: string, status: string, send?: string) {
    this.q("UPDATE payment_requests SET status=?,send=COALESCE(?,send) WHERE id=?").run(
      status,
      send || null,
      id,
    );
  }

  // ---------- wallet link challenges ----------
  createChallenge(c: { tenant: string; address: Address; approver: boolean; message: string; expiresAt: number }) {
    const id = "lc_" + randomId(18);
    this.q("INSERT INTO link_challenges VALUES(?,?,?,?,?,?,NULL)").run(
      id,
      c.tenant,
      c.address,
      c.approver ? 1 : 0,
      c.message,
      c.expiresAt,
    );
    return id;
  }
  challenge(id: string) {
    const r = this.q("SELECT * FROM link_challenges WHERE id=?").get(id) as any;
    return r
      ? {
          id: r.id as string,
          tenant: r.tenant as string,
          address: r.address as Address,
          approver: Number(r.approver) === 1,
          message: r.message as string,
          expiresAt: Number(r.expires_at),
          used: r.used_at !== null,
        }
      : undefined;
  }
  useChallenge(id: string) {
    return (
      Number(
        this.q(
          "UPDATE link_challenges SET used_at=? WHERE id=? AND used_at IS NULL AND expires_at>?",
        ).run(this.now(), id, this.now()).changes,
      ) > 0
    );
  }

  // ---------- merchant ----------
  setMerchant(tenant: string, m: { sealedKey: string; asset: AssetId; successUrl: string; cancelUrl: string }) {
    this.ensureTenant(tenant);
    this.q(
      "INSERT INTO merchants VALUES(?,?,?,?,?,?) ON CONFLICT(tenant) DO UPDATE SET sealed_key=excluded.sealed_key,asset=excluded.asset,success_url=excluded.success_url,cancel_url=excluded.cancel_url,updated_at=excluded.updated_at",
    ).run(tenant, m.sealedKey, m.asset, m.successUrl, m.cancelUrl, this.now());
  }
  removeMerchant(tenant: string) {
    this.q("DELETE FROM merchants WHERE tenant=?").run(tenant);
  }
  merchant(tenant: string) {
    const r = this.q("SELECT * FROM merchants WHERE tenant=?").get(tenant) as any;
    return r
      ? {
          sealedKey: r.sealed_key as string,
          asset: r.asset as AssetId,
          successUrl: r.success_url as string,
          cancelUrl: r.cancel_url as string,
        }
      : undefined;
  }
  merchantLink(tenant: string, reference: string) {
    const r = this.q(
      "SELECT * FROM merchant_links WHERE tenant=? AND reference=?",
    ).get(tenant, reference) as any;
    return r
      ? {
          asset: r.asset as string,
          amount: BigInt(r.amount),
          checkoutUrl: r.checkout_url as string,
          intentId: r.intent_id as string | null,
        }
      : undefined;
  }
  saveMerchantLink(tenant: string, l: { reference: string; asset: string; amount: bigint; checkoutUrl: string; intentId?: string }) {
    this.q("INSERT OR IGNORE INTO merchant_links VALUES(?,?,?,?,?,?,?)").run(
      tenant,
      l.reference,
      l.asset,
      l.amount,
      l.checkoutUrl,
      l.intentId || null,
      this.now(),
    );
  }

  // ---------- audit ----------
  audit(e: { tenant: string; actor: string; action: string; decision: string; policyVersion?: string; requestId?: string }) {
    this.q(
      "INSERT INTO audit(at,tenant,actor,action,decision,policy_version,request_id) VALUES(?,?,?,?,?,?,?)",
    ).run(
      this.now(),
      e.tenant,
      e.actor,
      e.action,
      e.decision,
      e.policyVersion || null,
      e.requestId || null,
    );
  }
  activity(tenant: string, limit = 100) {
    return (
      this.q(
        "SELECT at,actor,action,decision,policy_version,request_id FROM audit WHERE tenant=? ORDER BY id DESC LIMIT ?",
      ).all(tenant, limit) as any[]
    ).map((r) => ({ ...r, at: new Date(Number(r.at)).toISOString() }));
  }
}

function sameTerms(
  a: { asset: string; signer: string; recipient: string; amount: bigint },
  b: { asset: string; signer: string; recipient: string; amount: bigint },
) {
  if (
    a.asset !== b.asset ||
    a.signer.toLowerCase() !== b.signer.toLowerCase() ||
    a.recipient.toLowerCase() !== b.recipient.toLowerCase() ||
    a.amount !== b.amount
  )
    deny(
      "IDEMPOTENCY_CONFLICT",
      "This key already identifies different payment terms.",
    );
}
