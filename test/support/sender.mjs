// Child process for the multi-process budget test: its own Ledger handle on a
// shared SQLite file and a stub chain. Prints one JSON line of outcomes.
import { keccak256, toHex } from "viem";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../dist/config.js";
import { Ledger } from "../../dist/ledger.js";
import { Payments } from "../../dist/engine.js";

const [, , dbPath, key, recipient, count] = process.argv;
const config = loadConfig({
  PRIVATE_KEY: key,
  ENABLE_LIVE_SEND: "true",
  MAX_TX_AMOUNT_USD: "1",
  DAILY_LIMIT_USD: "5",
  ALLOWED_RECIPIENTS: recipient,
  LEDGER_PATH: dbPath,
});
const ledger = new Ledger(dbPath);
const chain = {
  verify: async () => {},
  simulate: async () => {},
  pendingNonce: async () => 0,
  sign: async (_a, _to, _amount, nonce) => {
    const raw = toHex("tx:" + nonce + ":" + process.pid + ":" + randomUUID());
    return { nonce, raw, hash: keccak256(raw) };
  },
  broadcast: async (raw) => keccak256(raw),
};
const pay = new Payments(config, ledger, () => chain);
const out = await Promise.allSettled(
  Array.from({ length: Number(count) }, () =>
    pay.send({ asset: "base-sepolia-tusdt", recipient, amount: "1", dry_run: false, idempotency_key: randomUUID() }),
  ),
);
console.log(JSON.stringify(out.map((r) => (r.status === "fulfilled" ? r.value.status : r.reason.code || "ERR"))));
ledger.close();
