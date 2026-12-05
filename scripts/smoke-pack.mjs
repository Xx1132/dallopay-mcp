#!/usr/bin/env node
// Packs the package, installs the tarball into an empty folder and drives the
// installed entry points as separate processes: stdio, single-operator HTTP
// and hosted HTTP against a local test authorization server.
// Usage: node scripts/smoke-pack.mjs   (run from the repository root)
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { devAuthorizationServer } from "../test/support/dev-as.mjs";
import { freePort } from "../test/support/chain.mjs";

const root = resolve(".");
// Run npm through node itself: no shell, so paths with spaces or quotes stay intact on Windows.
const npmCli = [process.env.npm_execpath, join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")].find((f) => f && f.endsWith(".js") && existsSync(f));
if (!npmCli) throw Error("npm-cli.js not found next to node");
const sh = (args, cwd) => execFileSync(process.execPath, [npmCli, ...args], { cwd, encoding: "utf8" });
const work = mkdtempSync(join(tmpdir(), "dallo-pack-"));
const report = [];
const step = (name, detail = "") => {
  report.push({ name, detail });
  console.log("ok  " + name + (detail ? "  " + detail : ""));
};
const children = [];
try {
  const packed = JSON.parse(sh(["pack", "--json", "--pack-destination", work], root));
  const files = packed[0].files.map((f) => f.path);
  assert.ok(files.includes("dist/stdio.js") && files.includes("dist/http.js"));
  for (const f of files) assert.ok(!/^(test|src|scripts)\/|\.env$|\.sqlite/.test(f), "unexpected file in package: " + f);
  step("npm pack", packed[0].filename + " " + files.length + " files, " + packed[0].size + " bytes");
  const app = join(work, "app");
  mkdirSync(app);
  sh(["init", "-y"], app);
  sh(["install", "--no-audit", "--no-fund", join(work, packed[0].filename)], app);
  const pkg = join(app, "node_modules", "dallopay-mcp", "dist");
  assert.ok(readdirSync(pkg).includes("stdio.js"));
  step("clean install", app);
  const ledger = (n) => join(work, n + ".sqlite");

  // 1. stdio as a separate process.
  const stdio = new Client({ name: "smoke", version: "1" });
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [join(pkg, "stdio.js")], env: { LEDGER_PATH: ledger("stdio"), PATH: process.env.PATH } }));
  const st = (await stdio.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(st, ["create_payment_link", "get_balance", "get_payment_receipt", "get_supported_chains_and_tokens", "send_payment"]);
  const cat = await stdio.callTool({ name: "get_supported_chains_and_tokens", arguments: {} });
  assert.equal(JSON.parse(cat.content[0].text).length, 2);
  const noWallet = await stdio.callTool({ name: "send_payment", arguments: { asset: "base-sepolia-tusdt", recipient: "0x000000000000000000000000000000000000dEaD", amount: "1" } });
  assert.equal(JSON.parse(noWallet.content[0].text).code, "NO_WALLET");
  await stdio.close();
  step("stdio process", "5 tools, catalog call, refusal without a wallet");

  const start = async (env, port) => {
    const p = spawn(process.execPath, [join(pkg, "http.js")], { env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), RECONCILE_SECONDS: "0", ...env }, stdio: ["ignore", "ignore", "pipe"] });
    children.push(p);
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    for (let i = 0; ; i++) {
      try {
        if ((await fetch("http://127.0.0.1:" + port + "/healthz")).ok) return { p, err: () => err };
      } catch {}
      if (i > 100 || p.exitCode !== null) throw Error("server did not start: " + err);
      await delay(50);
    }
  };

  // 2. Single-operator HTTP (v0.1 mode) as a separate process.
  const key = randomBytes(32).toString("hex");
  const p1 = await freePort();
  await start({ MCP_API_KEY: key, LEDGER_PATH: ledger("single") }, p1);
  const single = new Client({ name: "smoke", version: "1" });
  await single.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + p1 + "/mcp"), { requestInit: { headers: { Authorization: "Bearer " + key } } }));
  assert.equal((await single.listTools()).tools.length, 5);
  await single.close();
  assert.equal((await fetch("http://127.0.0.1:" + p1 + "/mcp", { method: "POST" })).status, 401);
  step("single-operator HTTP process", "bearer accepted, missing bearer 401");

  // 3. Hosted HTTP as a separate process with a local test authorization server.
  const asPort = await freePort();
  const p2 = await freePort();
  const issuer = "http://127.0.0.1:" + asPort;
  const origin = "http://127.0.0.1:" + p2;
  const rs = { id: "smoke-rs", secret: randomBytes(16).toString("hex") };
  const dev = devAuthorizationServer({ issuer, resources: [origin + "/mcp", origin + "/account"], clients: {}, introspectionClient: rs });
  const asServer = dev.app.listen(asPort, "127.0.0.1");
  await once(asServer, "listening");
  const hosted = await start(
    {
      PUBLIC_URL: origin,
      AUTH_ISSUER: issuer,
      AUTH_INTROSPECTION_URL: issuer + "/introspect",
      AUTH_INTROSPECTION_CLIENT_ID: rs.id,
      AUTH_INTROSPECTION_CLIENT_SECRET: rs.secret,
      SECRETS_KEY: randomBytes(32).toString("hex"),
      LEDGER_PATH: ledger("hosted"),
    },
    p2,
  );
  const prm = await (await fetch(origin + "/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(prm.resource, origin + "/mcp");
  assert.deepEqual(prm.authorization_servers, [issuer]);
  const r401 = await fetch(origin + "/mcp", { method: "POST" });
  assert.equal(r401.status, 401);
  assert.match(r401.headers.get("www-authenticate"), /resource_metadata=/);
  const token = dev.issue("smoke-user", "balance:read payments:simulate", origin + "/mcp");
  const user = new Client({ name: "smoke", version: "1" });
  await user.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp"), { requestInit: { headers: { Authorization: "Bearer " + token } } }));
  const names = (await user.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["get_account", "get_balance", "get_payment_receipt", "get_payment_request", "get_supported_chains_and_tokens", "send_payment"]);
  const acct = JSON.parse((await user.callTool({ name: "get_account", arguments: {} })).content[0].text);
  assert.deepEqual(acct.permissions, ["balance:read", "payments:simulate"]);
  assert.deepEqual(acct.wallets, []);
  const cat2 = JSON.parse((await user.callTool({ name: "get_supported_chains_and_tokens", arguments: {} })).content[0].text);
  assert.ok(cat2.every((a) => a.live_send_enabled === false && a.merchant_checkout_enabled === false));
  await user.close();
  dev.revoke(token);
  assert.equal((await fetch(origin + "/mcp", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: "{}" })).status, 401);
  assert.ok(!hosted.err().includes(token) && !hosted.err().includes(rs.secret), "secrets in server stderr");
  asServer.close();
  step("hosted HTTP process", "PRM, 401 challenge, OAuth token, account view, revocation");
  console.log(JSON.stringify({ ok: true, steps: report.length }));
} finally {
  for (const c of children) c.kill();
  await delay(300);
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
}
