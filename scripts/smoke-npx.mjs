#!/usr/bin/env node
// Starts the stdio server the way a desktop client would from a pinned GitHub
// commit (npm is not published), in an empty folder with an empty npm cache.
// Usage: node scripts/smoke-npx.mjs <full commit sha>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const sha = process.argv[2];
if (!/^[0-9a-f]{40}$/.test(sha || "")) throw Error("pass a full 40-character commit sha");
const dir = mkdtempSync(join(tmpdir(), "dallo-npx-"));
const spec = "github:Xx1132/dallopay-mcp#" + sha;
const win = process.platform === "win32";
const started = Date.now();
const c = new Client({ name: "npx-smoke", version: "1" });
try {
  await c.connect(
    new StdioClientTransport({
      command: win ? "cmd.exe" : "npx",
      args: win ? ["/d", "/c", "npx", "-y", spec] : ["-y", spec],
      cwd: dir,
      env: { ...process.env, npm_config_cache: join(dir, "cache"), LEDGER_PATH: join(dir, "ledger.sqlite") },
    }),
  );
  const names = (await c.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["create_payment_link", "get_balance", "get_payment_receipt", "get_supported_chains_and_tokens", "send_payment"]);
  const r = await c.callTool({ name: "get_supported_chains_and_tokens", arguments: {} });
  assert.equal(JSON.parse(r.content[0].text).length, 2);
  // The account owner's tool from the same commit, as the README runs it.
  const npx = ["npx", "-y", "-p", spec, "dallopay-mcp-account", "--help"];
  const help = spawnSync(win ? "cmd.exe" : "npx", win ? ["/d", "/c", ...npx] : npx.slice(1), {
    cwd: dir,
    env: { ...process.env, npm_config_cache: join(dir, "cache") },
    encoding: "utf8",
    timeout: 240000,
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /agent-revoke/);
  console.log(JSON.stringify({ ok: true, spec, tools: names.length, account_cli: true, seconds: Math.round((Date.now() - started) / 1000) }));
} finally {
  await c.close().catch(() => {});
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
}
