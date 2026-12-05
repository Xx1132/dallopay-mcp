import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, copyFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { randomUUID, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { keccak256, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig, units } from "../dist/config.js";
import { Ledger, QUARANTINE_TENANT } from "../dist/ledger.js";
import { Payments } from "../dist/engine.js";
import { Sealer, redact } from "../dist/secrets.js";

const run = promisify(execFile);
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dallo-ledger-"));
  // Hooks run first-in, first-out: tests close their ledgers before this runs.
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {}
  });
  return dir;
};
function stub() {
  const seen = { signed: 0, sent: [] };
  return {
    seen,
    chain: {
      verify: async () => {},
      simulate: async () => {},
      pendingNonce: async () => 0,
      sign: async (_a, _to, _amount, nonce) => {
        seen.signed++;
        const raw = toHex("tx:" + nonce + ":" + randomUUID());
        return { nonce, raw, hash: keccak256(raw) };
      },
      broadcast: async (raw) => {
        seen.sent.push(raw);
        return keccak256(raw);
      },
    },
  };
}
const V1 = `CREATE TABLE sends (
  id TEXT PRIMARY KEY, terms TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, raw TEXT,
  nonce INTEGER NOT NULL, signer TEXT NOT NULL, chain INTEGER NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>0), status TEXT NOT NULL, settled_day TEXT,
  UNIQUE(chain,signer,nonce));
CREATE INDEX sends_usage ON sends(status,settled_day)`;

test("v1 ledger migrates to tenants with a restorable backup; foreign rows are quarantined", async (t) => {
  const dir = tmp(t);
  const path = join(dir, "ledger.sqlite");
  const key = generatePrivateKey();
  const op = privateKeyToAccount(key).address;
  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const to = privateKeyToAccount(generatePrivateKey()).address;
  const raw = toHex("signed-v1-bytes");
  const v1 = new DatabaseSync(path);
  v1.exec(V1);
  const ins = v1.prepare("INSERT INTO sends VALUES(?,?,?,?,?,?,?,?,?,?)");
  const terms = (s, amt) => JSON.stringify(["base:usdc", s, to, amt]);
  const today = new Date().toISOString().slice(0, 10);
  ins.run("key-finalized-0000000001", terms(op, "1000000"), keccak256(toHex("a")), null, 0, op, 8453, 1000000, "finalized", today);
  ins.run("key-reserved-00000000002", terms(op, "2000000"), keccak256(raw), raw, 1, op, 8453, 2000000, "reserved", null);
  ins.run("key-stranger-00000000003", terms(stranger, "3000000"), keccak256(toHex("c")), toHex("c"), 0, stranger, 8453, 3000000, "submitted", null);
  v1.close();

  const ledger = new Ledger(path, { operator: op });
  assert.ok(ledger.backup && existsSync(ledger.backup));
  const rows = ledger.db.prepare("SELECT idem,tenant,status,raw FROM payment_sends ORDER BY idem").all();
  assert.deepEqual(
    rows.map((r) => [r.idem, r.tenant, r.status]),
    [
      ["key-finalized-0000000001", "operator", "finalized"],
      ["key-reserved-00000000002", "operator", "signed"],
      ["key-stranger-00000000003", QUARANTINE_TENANT, "submitted"],
    ],
  );
  assert.equal(rows[1].raw, raw, "signed bytes move to the new journal");
  assert.equal(ledger.db.prepare("SELECT COUNT(*) n FROM sends_v1 WHERE raw IS NOT NULL").get().n, 0);
  // The backup is a full v0.1 journal: restoring it gives the old file back.
  const b = new DatabaseSync(ledger.backup);
  assert.equal(b.prepare("SELECT COUNT(*) n FROM sends").get().n, 3);
  assert.equal(b.prepare("SELECT raw FROM sends WHERE id='key-reserved-00000000002'").get().raw, raw);
  b.close();

  // The operator's retry of the v1 key re-delivers the same bytes, never a new signature.
  const config = loadConfig({ PRIVATE_KEY: key, ENABLE_LIVE_SEND: "true", MAX_TX_AMOUNT_USD: "5", DAILY_LIMIT_USD: "20", ALLOWED_RECIPIENTS: to, LEDGER_PATH: path });
  const s = stub();
  const pay = new Payments(config, ledger, () => s.chain);
  const r = await pay.send({ asset: "base:usdc", recipient: to, amount: "2", dry_run: false, idempotency_key: "key-reserved-00000000002" });
  assert.equal(r.status, "submitted");
  assert.equal(r.transaction_hash, keccak256(raw));
  assert.deepEqual(s.seen.sent, [raw]);
  assert.equal(s.seen.signed, 0);
  await assert.rejects(pay.send({ asset: "base:usdc", recipient: to, amount: "3", dry_run: false, idempotency_key: "key-reserved-00000000002" }), { code: "IDEMPOTENCY_CONFLICT" });
  // Quarantined rows count toward nobody's budget: 1 finalized + 2 open of 20.
  const used = ledger.usage("wallet", "operator");
  assert.equal(used.spent + used.reserved, 3_000_000n);
  ledger.close();

  // Opening again does not migrate or back up twice.
  const again = new Ledger(path, { operator: op });
  assert.equal(again.backup, undefined);
  assert.equal(again.db.prepare("SELECT COUNT(*) n FROM payment_sends").get().n, 3);
  again.close();
  assert.equal(readdirSync(dir).filter((f) => f.includes("v1-backup")).length, 1);

  // Rollback drill: restore the backup over the live file, then upgrade again.
  const restored = join(dir, "restored.sqlite");
  copyFileSync(readdirSync(dir).map((f) => join(dir, f)).find((f) => f.includes("v1-backup")), restored);
  const back = new Ledger(restored, { operator: op });
  assert.equal(back.db.prepare("SELECT COUNT(*) n FROM payment_sends WHERE tenant='operator'").get().n, 2);
  back.close();
});

test("without a configured operator every v1 row is quarantined", (t) => {
  const path = join(tmp(t), "l.sqlite");
  const v1 = new DatabaseSync(path);
  v1.exec(V1);
  const op = privateKeyToAccount(generatePrivateKey()).address;
  v1.prepare("INSERT INTO sends VALUES(?,?,?,?,?,?,?,?,?,?)").run("k-0000000000000001", JSON.stringify(["base:usdc", op, op, "1"]), "0x01", null, 0, op, 8453, 1, "finalized", "2026-01-01");
  v1.close();
  const l = new Ledger(path);
  assert.equal(l.db.prepare("SELECT tenant FROM payment_sends").get().tenant, QUARANTINE_TENANT);
  l.close();
});

test("UTC midnight: finalized spend resets, open reservations carry over", async (t) => {
  const dir = tmp(t);
  const key = generatePrivateKey();
  const to = privateKeyToAccount(generatePrivateKey()).address;
  let at = Date.parse("2026-12-05T23:59:00Z");
  const ledger = new Ledger(join(dir, "l.sqlite"), { now: () => at });
  const config = loadConfig({ PRIVATE_KEY: key, ENABLE_LIVE_SEND: "true", MAX_TX_AMOUNT_USD: "5", DAILY_LIMIT_USD: "7", ALLOWED_RECIPIENTS: to, LEDGER_PATH: join(dir, "l.sqlite") });
  const pay = new Payments(config, ledger, () => stub().chain);
  const p = { asset: "base:usdc", recipient: to, dry_run: false };
  const a = await pay.send({ ...p, amount: "4", idempotency_key: randomUUID() });
  ledger.settle(a.transaction_hash, true, "2026-12-05");
  const open = await pay.send({ ...p, amount: "3", idempotency_key: randomUUID() });
  assert.equal(open.status, "submitted");
  await assert.rejects(pay.send({ ...p, amount: "0.000001", idempotency_key: randomUUID() }), { code: "DAILY_LIMIT_USD" });
  at = Date.parse("2026-12-06T00:00:30Z");
  // Yesterday's 4 is released; today's 3 is still open and held.
  await pay.send({ ...p, amount: "4", idempotency_key: randomUUID() });
  await assert.rejects(pay.send({ ...p, amount: "0.000001", idempotency_key: randomUUID() }), { code: "DAILY_LIMIT_USD" });
  ledger.close();
});

test("separate processes on one ledger keep one daily budget and unique nonces", { timeout: 60000 }, async (t) => {
  const dir = tmp(t);
  const path = join(dir, "shared.sqlite");
  const key = generatePrivateKey();
  const to = privateKeyToAccount(generatePrivateKey()).address;
  new Ledger(path).close();
  const script = fileURLToPath(new URL("./support/sender.mjs", import.meta.url));
  const outs = await Promise.all([1, 2, 3].map(() => run(process.execPath, [script, path, key, to, "4"])));
  const statuses = outs.flatMap((o) => JSON.parse(o.stdout.trim()));
  assert.equal(statuses.filter((s) => s === "submitted").length, 5, statuses.join());
  assert.equal(statuses.filter((s) => s === "DAILY_LIMIT_USD").length, 7, statuses.join());
  const l = new Ledger(path);
  const nonces = l.db.prepare("SELECT nonce FROM payment_sends ORDER BY nonce").all().map((r) => Number(r.nonce));
  l.close();
  assert.deepEqual(nonces, [0, 1, 2, 3, 4]);
});

test("an agent's daily limit applies inside the wallet's; managed keys open only for their account", async (t) => {
  const dir = tmp(t);
  const sealer = new Sealer(randomBytes(32).toString("hex"));
  const ledger = new Ledger(join(dir, "l.sqlite"));
  const config = loadConfig({ ENABLE_LIVE_SEND: "true", PUBLIC_URL: "https://mcp.example", LEDGER_PATH: join(dir, "l.sqlite") });
  const key = generatePrivateKey();
  const addr = privateKeyToAccount(key).address;
  const to = privateKeyToAccount(generatePrivateKey()).address;
  const w = ledger.addWallet({ id: "w_1", tenant: "u:a", address: addr, kind: "managed", label: "m", sealedKey: sealer.seal(key, "managed:u:a:w_1") });
  ledger.setPolicy("u:a", w.id, { perTx: units("5"), daily: units("10"), recipients: [to], assets: ["base-sepolia-tusdt"], allowMainnet: false });
  const pay = new Payments(config, ledger, () => stub().chain, { sealer, origin: "https://mcp.example" });
  const agent = (id, daily) => ({ kind: "agent", tenant: "u:a", subject: id, agentId: id, scopes: new Set(["payments:send", "payments:simulate"]), delegated: true, wallets: new Set(["w_1"]), agentPerTx: units("5"), agentDaily: units(daily), requestId: "r" });
  const p = { asset: "base-sepolia-tusdt", recipient: to, dry_run: false };
  await pay.send({ ...p, amount: "2", idempotency_key: randomUUID() }, agent("ag_1", "3"));
  await assert.rejects(pay.send({ ...p, amount: "2", idempotency_key: randomUUID() }, agent("ag_1", "3")), { code: "AGENT_DAILY_LIMIT_USD" });
  await pay.send({ ...p, amount: "5", idempotency_key: randomUUID() }, agent("ag_2", "8"));
  await assert.rejects(pay.send({ ...p, amount: "4", idempotency_key: randomUUID() }, agent("ag_2", "8")), { code: "DAILY_LIMIT_USD" });
  // Mainnet stays closed to managed keys whatever the call says.
  await assert.rejects(pay.send({ ...p, asset: "base:usdc", amount: "1", idempotency_key: randomUUID() }, agent("ag_2", "8")), { code: "ASSET_DENIED" });
  // The same sealed key copied to another account does not open.
  ledger.addWallet({ id: "w_1b", tenant: "u:b", address: addr, kind: "managed", label: "copy", sealedKey: ledger.walletById("u:a", "w_1").sealed_key });
  ledger.setPolicy("u:b", "w_1b", { perTx: units("5"), daily: units("10"), recipients: [to], assets: ["base-sepolia-tusdt"], allowMainnet: false });
  const b = { ...agent("ag_b", "8"), tenant: "u:b", wallets: new Set(["w_1b"]) };
  await assert.rejects(pay.send({ ...p, amount: "1", idempotency_key: randomUUID() }, b), { code: "SECRET_UNAVAILABLE" });
  ledger.close();
});

test("amounts: six decimals, 12 integer digits, exact sums beyond 2^53", (t) => {
  assert.equal(units("999999999999.999999"), 999999999999999999n);
  for (const bad of ["1000000000000", "1.0000001", "-1", "1e3", "0x10", " 1", "0.000000"])
    assert.throws(() => units(bad), { code: "INVALID_AMOUNT" }, bad);
  const l = new Ledger(join(tmp(t), "l.sqlite"));
  const to = privateKeyToAccount(generatePrivateKey()).address;
  for (const n of [0, 1])
    l.reserve({ tenant: "u:x", agent: null, idem: "big-" + n + "-000000000000", asset: "base:usdc", wallet: "w", signer: to, recipient: to, amount: 999999999999999999n, chain: 8453, pendingNonce: 0, policyVersion: "v", walletDaily: 2n ** 62n });
  assert.equal(l.usage("wallet", "w").reserved, 1999999999999999998n);
  l.close();
});

test("log redaction masks tokens, keys, signed bytes and URL paths", () => {
  const key = generatePrivateKey();
  const text = redact(`Bearer abc.def-ghi dpa_${"x".repeat(40)} pp_sk_sandbox_abc123 ${key} https://base.example/v2/SECRETKEY?x=1`);
  for (const s of ["abc.def-ghi", "dpa_xxxx", "pp_sk_sandbox_abc123", key.slice(2), "SECRETKEY"]) assert.ok(!text.includes(s), s);
});
