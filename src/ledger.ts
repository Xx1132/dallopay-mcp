import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Hex } from "viem";
import { deny } from "./config.js";
import { checkDaily } from "./policy.js";

export type Intent = {
  id: string;
  terms: string;
  hash: Hex;
  raw: Hex;
  nonce: number;
  signer: string;
  chain: number;
  amount: bigint;
};
export type Entry = {
  terms: string;
  hash: Hex;
  raw: Hex | null;
  status: string;
};
const utcDay = () => new Date().toISOString().slice(0, 10);

// Durable transaction identity before broadcast, adapted from Agentic Markets' settlement journal.
export class Ledger {
  private db: DatabaseSync;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (process.platform !== "win32") chmodSync(path, 0o600);
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS sends (
        id TEXT PRIMARY KEY, terms TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, raw TEXT,
        nonce INTEGER NOT NULL, signer TEXT NOT NULL, chain INTEGER NOT NULL,
        amount INTEGER NOT NULL CHECK(amount>0), status TEXT NOT NULL, settled_day TEXT,
        UNIQUE(chain,signer,nonce));
      CREATE INDEX IF NOT EXISTS sends_usage ON sends(status,settled_day)`);
  }
  close() {
    this.db.close();
  }
  find(id: string, terms: string): Entry | undefined {
    const row = this.db
      .prepare("SELECT terms,hash,raw,status FROM sends WHERE id=?")
      .get(id) as Entry | undefined;
    if (row && row.terms !== terms)
      deny(
        "IDEMPOTENCY_CONFLICT",
        "This key already identifies different payment terms.",
      );
    return row;
  }
  expected(hash: Hex, chain: number) {
    const row = this.db
      .prepare("SELECT terms FROM sends WHERE hash=? AND chain=?")
      .get(hash, chain);
    if (!row) return undefined;
    const [, sender, recipient, amount] = JSON.parse(String(row.terms));
    return { sender, recipient, amount: BigInt(amount) };
  }
  check(amount: bigint, limit: bigint, omit = "") {
    const stmt = this.db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status='finalized' THEN amount ELSE 0 END),0) AS spent,
      COALESCE(SUM(CASE WHEN status IN ('reserved','submitted') THEN amount ELSE 0 END),0) AS reserved
      FROM sends WHERE id<>? AND (status IN ('reserved','submitted') OR (status='finalized' AND settled_day=?))`);
    stmt.setReadBigInts(true);
    const row = stmt.get(omit, utcDay()) as { spent: bigint; reserved: bigint };
    checkDaily(limit, row.spent, row.reserved, amount);
  }
  reserve(intent: Intent, daily: bigint): Entry {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let row = this.find(intent.id, intent.terms);
      if (!row) {
        this.check(intent.amount, daily);
        const conflict = this.db
          .prepare("SELECT 1 FROM sends WHERE chain=? AND signer=? AND nonce=?")
          .get(intent.chain, intent.signer, intent.nonce);
        if (conflict)
          deny(
            "NONCE_BUSY",
            "A different request reserved this nonce. Retry after propagation with the same request key.",
          );
        this.db
          .prepare(
            "INSERT INTO sends(id,terms,hash,raw,nonce,signer,chain,amount,status) VALUES(?,?,?,?,?,?,?,?,'reserved')",
          )
          .run(
            intent.id,
            intent.terms,
            intent.hash,
            intent.raw,
            intent.nonce,
            intent.signer,
            intent.chain,
            intent.amount,
          );
        row = this.find(intent.id, intent.terms)!;
      }
      this.db.exec("COMMIT");
      return row;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  submitted(hash: Hex) {
    this.db
      .prepare(
        "UPDATE sends SET status='submitted' WHERE hash=? AND status='reserved'",
      )
      .run(hash);
  }
  settle(hash: Hex, success: boolean, day: string) {
    this.db
      .prepare(
        "UPDATE sends SET status=?,settled_day=?,raw=NULL WHERE hash=? AND status IN ('reserved','submitted')",
      )
      .run(success ? "finalized" : "reverted", day, hash);
  }
}
