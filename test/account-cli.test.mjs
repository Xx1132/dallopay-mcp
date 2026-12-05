// The account owner's CLI as a separate process: browser sign-in with PKCE
// against the test authorization server, then the /account commands an owner
// needs to connect an agent without asking the operator for anything.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig, loadHostedConfig } from "../dist/config.js";
import { Ledger } from "../dist/ledger.js";
import { Payments } from "../dist/engine.js";
import { hostedApp } from "../dist/http-app.js";
import { Sealer } from "../dist/secrets.js";
import { devAuthorizationServer } from "./support/dev-as.mjs";
import { freePort } from "./support/chain.mjs";

const CLI = join(import.meta.dirname, "..", "dist", "account-cli.js");
const close = (s) => {
  s.closeAllConnections?.();
  return new Promise((r) => s.close(r));
};

/** Runs the CLI; `browser(url)` plays the owner's browser when it asks for sign-in. */
function run(args, env = {}, browser) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "",
      err = "",
      asked = false;
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => {
      err += d;
      const m = /^(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)$/m.exec(err);
      if (m && !asked && browser) {
        asked = true;
        browser(m[1]).catch(() => {});
      }
    });
    child.on("close", (code) => {
      let json;
      try {
        json = JSON.parse(out);
      } catch {}
      resolve({ code, out, err, json });
    });
  });
}

test("account owner CLI", { timeout: 60000 }, async (t) => {
  const cleanup = [];
  t.after(async () => {
    for (const f of cleanup.reverse()) await Promise.resolve().then(f).catch(() => {});
  });
  const dir = mkdtempSync(join(tmpdir(), "dallo-cli-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const [asPort, mcpPort, cbPort] = [await freePort(), await freePort(), await freePort()];
  const issuer = "http://127.0.0.1:" + asPort;
  const origin = "http://127.0.0.1:" + mcpPort;
  const redirect = "http://127.0.0.1:" + cbPort + "/callback";
  const rs = { id: "rs", secret: randomBytes(16).toString("hex") };
  const dev = devAuthorizationServer({
    issuer,
    resources: [origin + "/mcp", origin + "/account"],
    clients: { "account-cli": { redirect_uris: [redirect] } },
    introspectionClient: rs,
  });
  const asServer = dev.app.listen(asPort, "127.0.0.1");
  cleanup.push(() => close(asServer));
  const env = {
    LEDGER_PATH: join(dir, "ledger.sqlite"),
    PUBLIC_URL: origin,
    AUTH_ISSUER: issuer,
    AUTH_INTROSPECTION_URL: issuer + "/introspect",
    AUTH_INTROSPECTION_CLIENT_ID: rs.id,
    AUTH_INTROSPECTION_CLIENT_SECRET: rs.secret,
    SECRETS_KEY: randomBytes(32).toString("hex"),
  };
  const ledger = new Ledger(env.LEDGER_PATH);
  cleanup.push(() => ledger.close());
  const pay = new Payments(loadConfig(env), ledger, undefined, { origin, sealer: new Sealer(env.SECRETS_KEY), approvalMinutes: 15, managedWallets: false });
  const server = hostedApp(pay, loadHostedConfig(env)).listen(mcpPort, "127.0.0.1");
  cleanup.push(() => close(server));
  const base = ["--server", origin, "--client-id", "account-cli", "--port", String(cbPort), "--no-browser"];
  // The owner's browser: sign in as carol, then follow the redirect to the CLI's loopback.
  const asCarol = async (url) => {
    const back = await fetch(url + "&login=carol", { redirect: "manual" });
    await fetch(back.headers.get("location"));
  };

  await t.test("browser sign-in: PKCE S256, account resource, state, then the account", async () => {
    const r = await run([...base, "show"], {}, asCarol);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json.connection, "owner");
    assert.deepEqual(r.json.wallets, []);
    const a = dev.log.authorize.at(-1);
    assert.equal(a.code_challenge_method, "S256");
    assert.equal(a.resource, origin + "/account");
    assert.equal(a.scope, "account:manage");
    assert.match(a.state, /^[A-Za-z0-9_-]{20,}$/);
    assert.equal(dev.log.token.at(-1).resource, origin + "/account");
    assert.doesNotMatch(r.out + r.err, /access_token|refresh_token/);
  });

  await t.test("a reply with another state is refused", async () => {
    const r = await run([...base, "show"], {}, async (url) => {
      const back = await fetch(url + "&login=carol", { redirect: "manual" });
      const loc = new URL(back.headers.get("location"));
      loc.searchParams.set("state", "forged-state-value-000000");
      await fetch(loc);
    });
    assert.equal(r.code, 1);
    assert.match(r.err, /did not match/);
  });

  await t.test("owner commands: wallet, policy, agent, revoke, stop sends", async () => {
    const owner = { DALLOPAY_ACCOUNT_TOKEN: dev.issue("carol", "account:manage", origin + "/account") };
    const addr = privateKeyToAccount(generatePrivateKey()).address;
    const to = privateKeyToAccount(generatePrivateKey()).address;
    const w = await run([...base, "watch-wallet", addr, "--label", "savings"], owner);
    assert.equal(w.code, 0, w.err);
    assert.equal(w.json.kind, "watch");
    const pol = await run([...base, "policy", w.json.wallet_id, "--per-tx", "1", "--daily", "2", "--asset", "base-sepolia-tusdt", "--recipient", to], owner);
    assert.equal(pol.code, 0, pol.err);
    assert.match(pol.json.policy_version, /:v\d+$/);
    const ag = await run([...base, "agent-create", "--name", "reader", "--permission", "balance:read", "--permission", "payments:simulate", "--wallet", w.json.wallet_id, "--days", "3"], owner);
    assert.equal(ag.code, 0, ag.err);
    assert.match(ag.json.credential, /^dpa_/);
    assert.deepEqual(ag.json.summary.wallets, [addr]);
    assert.match(ag.err, /shown once/);
    const list = (cred) =>
      fetch(origin + "/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + cred, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }).then((r) => r.status);
    assert.equal(await list(ag.json.credential), 200);
    const rv = await run([...base, "agent-revoke", ag.json.agent_id], owner);
    assert.deepEqual(rv.json, { revoked: true });
    assert.equal(await list(ag.json.credential), 401, "revoked on the next call");
    assert.deepEqual((await run([...base, "sends-pause"], owner)).json, { sends_paused: true });
    const shown = await run([...base, "show"], owner);
    assert.equal(shown.json.sends_paused, true);
    assert.equal(shown.json.agents[0].revoked, true);
    // An /mcp token is not an owner token.
    const wrong = await run([...base, "show"], { DALLOPAY_ACCOUNT_TOKEN: dev.issue("carol", "balance:read", origin + "/mcp") });
    assert.equal(wrong.code, 1);
  });

  await t.test("secrets never come from arguments; plain http only for loopback", async () => {
    const owner = { DALLOPAY_ACCOUNT_TOKEN: dev.issue("carol", "account:manage", origin + "/account") };
    const flag = await run([...base, "merchant-set", "--api-key", "pp_sk_sandbox_0123456789abcdef"], owner);
    assert.notEqual(flag.code, 0);
    const missing = await run([...base, "merchant-set", "--asset", "base-sepolia-tusdt", "--success-url", "https://shop.example/ok", "--cancel-url", "https://shop.example/no"], owner);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /DALLOPAY_MERCHANT_API_KEY/);
    const set = await run(
      [...base, "merchant-set", "--asset", "base-sepolia-tusdt", "--success-url", "https://shop.example/ok", "--cancel-url", "https://shop.example/no"],
      { ...owner, DALLOPAY_MERCHANT_API_KEY: "pp_sk_sandbox_0123456789abcdef" },
    );
    assert.equal(set.code, 0, set.err);
    assert.equal(set.json.merchant.key, "stored (not shown)");
    assert.doesNotMatch(set.out + set.err, /pp_sk_sandbox_0123456789abcdef/);
    const remote = await run(["--server", "http://mcp.example.com", "--client-id", "x", "show"], owner);
    assert.equal(remote.code, 2);
    assert.match(remote.err, /https/);
  });
});
