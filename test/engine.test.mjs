import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Attribution } from "ox/erc8021";
import { keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../dist/config.js";
import { Payments } from "../dist/engine.js";
import { Ledger } from "../dist/ledger.js";
import { httpApp } from "../dist/http-app.js";

test("builder code defaults to DalloPay and supports an explicit environment override", () => {
  for (const [env, expected] of [
    [{}, "bc_khfhbxfb"],
    [{ NEXT_PUBLIC_BASE_BUILDER_CODE: "" }, "bc_khfhbxfb"],
    [{ NEXT_PUBLIC_BASE_BUILDER_CODE: "bc_test8021" }, "bc_test8021"],
  ]) {
    const suffix = loadConfig(env).dataSuffix;
    assert.equal(suffix.slice(-32), "8021".repeat(8));
    assert.deepEqual(Attribution.fromData(suffix).codes, [expected]);
  }
});

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "dallo-policy-"));
  const to = privateKeyToAccount(generatePrivateKey()).address;
  const env = {
    PRIVATE_KEY: generatePrivateKey(),
    ENABLE_LIVE_SEND: "true",
    MAX_TX_AMOUNT_USD: "5",
    DAILY_LIMIT_USD: "7",
    ALLOWED_RECIPIENTS: to,
    LEDGER_PATH: join(dir, "ledger"),
  };
  const config = loadConfig(env);
  let nonce = 0;
  const seen = [];
  const backend = {
    verify: async () => {},
    simulate: async () => {},
    sign: async () => {
      const n = nonce++,
        raw = "0x" + n.toString(16).padStart(4, "0");
      return { raw, hash: keccak256(raw), nonce: n };
    },
    broadcast: async (raw) => {
      seen.push(raw);
      return keccak256(raw);
    },
  };
  const ledger = new Ledger(config.dbPath);
  t.after(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const pay = new Payments(config, ledger, () => backend);
  const p = {
    asset: "base:usdc",
    amount: "4",
    recipient: to,
    dry_run: false,
    idempotency_key: randomUUID(),
  };
  return { p, pay, env, config, seen, backend };
}
test("policy rejects per-tx, unlisted recipients, excess precision and absent live keys before signing", async (t) => {
  const { p, pay, seen } = setup(t);
  for (const [patch, code] of [
    [{ amount: "5.000001" }, "MAX_TX_AMOUNT_USD"],
    [{ amount: "0.0000001" }, "INVALID_AMOUNT"],
    [{ amount: "0" }, "INVALID_AMOUNT"],
    [
      { recipient: privateKeyToAccount(generatePrivateKey()).address },
      "RECIPIENT_DENIED",
    ],
    [{ idempotency_key: undefined }, "KEY_REQUIRED"],
  ])
    await assert.rejects(pay.send({ ...p, ...patch }), { code });
  assert.equal(seen.length, 0);
});
test("exact limit passes; dry runs consume nothing and daily overage also blocks simulation", async (t) => {
  const { p, pay, seen } = setup(t);
  await pay.send({ ...p, amount: "5", dry_run: true });
  await pay.send({ ...p, amount: "5" });
  await pay.send({ ...p, amount: "2", idempotency_key: randomUUID() });
  await assert.rejects(pay.send({ ...p, amount: "0.000001", dry_run: true }), {
    code: "DAILY_LIMIT_USD",
  });
  assert.equal(seen.length, 2);
});
test("competing writers on the same SQLite ledger cannot overspend", async (t) => {
  const { p, pay, config, backend, seen } = setup(t);
  const ledger2 = new Ledger(config.dbPath);
  try {
    const other = new Payments(config, ledger2, () => backend);
    const rs = await Promise.allSettled([
      pay.send(p),
      other.send({ ...p, idempotency_key: randomUUID() }),
    ]);
    assert.equal(rs.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(
      rs.find((r) => r.status === "rejected").reason.code,
      "DAILY_LIMIT_USD",
    );
    assert.equal(seen.length, 1);
  } finally {
    ledger2.close();
  }
});
test("unknown broadcast, restart and retry preserve the signed hash and reserve funds", async (t) => {
  const { p, pay, config, backend } = setup(t);
  let first;
  backend.broadcast = async (raw) => {
    first = raw;
    throw Error("lost reply");
  };
  const unknown = await pay.send(p);
  assert.equal(unknown.status, "broadcast_unknown");
  const db2 = new Ledger(config.dbPath);
  try {
    backend.sign = async () => assert.fail("must reuse signed bytes");
    backend.broadcast = async (raw) => {
      assert.equal(raw, first);
      return keccak256(raw);
    };
    const other = new Payments(config, db2, () => backend);
    await assert.rejects(other.send({ ...p, idempotency_key: randomUUID() }), {
      code: "DAILY_LIMIT_USD",
    });
    const retry = await other.send(p);
    assert.equal(retry.transaction_hash, unknown.transaction_hash);
    assert.equal(retry.status, "submitted");
    await assert.rejects(other.send({ ...p, amount: "2" }), {
      code: "IDEMPOTENCY_CONFLICT",
    });
  } finally {
    db2.close();
  }
});
test("disabled signing and missing remote credential fail closed", async (t) => {
  const { p, pay, env } = setup(t);
  pay.config.live = false;
  await assert.rejects(pay.send(p), { code: "LIVE_DISABLED" });
  assert.throws(() => loadConfig({ ...env, ALLOWED_RECIPIENTS: "" }), {
    code: "CONFIG",
  });
  assert.throws(() => httpApp(pay, undefined), /MCP_API_KEY/);
});
test("new UTC days retain unresolved reservations and release finalized prior-day spends or reverts", async (t) => {
  const { p, pay } = setup(t);
  const r = await pay.send(p);
  await assert.rejects(pay.send({ ...p, idempotency_key: randomUUID() }), {
    code: "DAILY_LIMIT_USD",
  });
  pay.ledger.settle(r.transaction_hash, true, "2000-01-01");
  const next = await pay.send({ ...p, idempotency_key: randomUUID() });
  pay.ledger.settle(
    next.transaction_hash,
    false,
    new Date().toISOString().slice(0, 10),
  );
  assert.equal((await pay.send({ ...p, dry_run: true })).status, "simulated");
});
test("wrong chain and failed simulation cannot enter signing or submission", async (t) => {
  const { p, pay, backend, seen } = setup(t);
  backend.verify = async () => {
    throw Error("wrong chain");
  };
  await assert.rejects(pay.send(p), /wrong chain/);
  backend.verify = async () => {};
  backend.simulate = async () => {
    throw Error("token rejected transfer");
  };
  await assert.rejects(pay.send(p), /rejected transfer/);
  assert.equal(seen.length, 0);
});
