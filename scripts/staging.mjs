#!/usr/bin/env node
// Isolated local staging: a local EVM (Anvil, chain 84532), the test
// authorization server and the hosted MCP server, with one demo account.
// Nothing here talks to a public network, a real wallet or a real key.
// Usage: npm run staging   (Ctrl+C stops everything)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig, loadHostedConfig, units } from "../dist/config.js";
import { Ledger } from "../dist/ledger.js";
import { Payments } from "../dist/engine.js";
import { hostedApp } from "../dist/http-app.js";
import { Sealer, sha256, newAgentToken } from "../dist/secrets.js";
import { userTenant } from "../dist/auth.js";
import { devAuthorizationServer } from "../test/support/dev-as.mjs";
import { startChain, freePort, ASSET } from "../test/support/chain.mjs";

const cleanups = [];
const chain = await startChain({ after: (f) => cleanups.push(f) });
const dir = mkdtempSync(join(tmpdir(), "dallo-staging-"));
const [asPort, mcpPort] = [Number(process.env.AS_PORT) || (await freePort()), Number(process.env.MCP_PORT) || (await freePort())];
const issuer = "http://127.0.0.1:" + asPort;
const origin = "http://127.0.0.1:" + mcpPort;
const rs = { id: "staging-rs", secret: randomBytes(16).toString("hex") };
const dev = devAuthorizationServer({
  issuer,
  resources: [origin + "/mcp", origin + "/account"],
  clients: { "staging-client": { redirect_uris: ["http://127.0.0.1:33418/callback", "http://localhost:6274/oauth/callback"] } },
  introspectionClient: rs,
  accessTtl: 3600,
});
const env = {
  LEDGER_PATH: join(dir, "ledger.sqlite"),
  BASE_SEPOLIA_RPC_URL: chain.url,
  ENABLE_LIVE_SEND: "true",
  PUBLIC_URL: origin,
  AUTH_ISSUER: issuer,
  AUTH_INTROSPECTION_URL: issuer + "/introspect",
  AUTH_INTROSPECTION_CLIENT_ID: rs.id,
  AUTH_INTROSPECTION_CLIENT_SECRET: rs.secret,
  SECRETS_KEY: randomBytes(32).toString("hex"),
  MANAGED_WALLETS: "true",
};
const config = loadConfig(env);
const hosted = loadHostedConfig(env);
const sealer = new Sealer(env.SECRETS_KEY);
const ledger = new Ledger(env.LEDGER_PATH);
const pay = new Payments(config, ledger, undefined, { origin, sealer, approvalMinutes: 15, managedWallets: true });

// Demo account "alice": a funded server-managed testnet wallet and one delegated agent.
const tenant = userTenant(issuer, "alice");
const key = generatePrivateKey();
const address = privateKeyToAccount(key).address;
const recipient = privateKeyToAccount(generatePrivateKey()).address;
ledger.addWallet({ id: "w_demo", tenant, address, kind: "managed", label: "demo managed", sealedKey: sealer.seal(key, "managed:" + tenant + ":w_demo") });
ledger.setPolicy(tenant, "w_demo", { perTx: units("2"), daily: units("5"), recipients: [recipient], assets: [ASSET], allowMainnet: false });
await chain.fund(address, 100_000_000n);
const agent = newAgentToken();
ledger.createAgent({ tenant, name: "staging agent", tokenHash: sha256(agent), scopes: ["balance:read", "payments:simulate", "payments:send"], wallets: ["w_demo"], perTx: units("1"), daily: units("3"), delegated: true, expiresAt: Date.now() + 86400000 });

const asServer = dev.app.listen(asPort, "127.0.0.1");
const server = hostedApp(pay, hosted).listen(mcpPort, "127.0.0.1");
const userToken = dev.issue("alice", "balance:read payments:simulate payments:send invoices:create", origin + "/mcp", 3600);
const ownerToken = dev.issue("alice", "account:manage", origin + "/account", 3600);
console.log(`
DalloPay MCP local staging (testnet chain 84532 on Anvil, data in ${dir})
  MCP endpoint      ${origin}/mcp
  Account API       ${origin}/account
  Auth server       ${issuer}  (test only: /authorize?...&login=<name> signs in)
  Demo wallet       ${address} (100 tUSDT, may send to ${recipient})
  Agent credential  ${agent}
  User token (1 h)  ${userToken}
  Owner token (1 h) ${ownerToken}
Try: curl -s -X POST ${origin}/mcp -H "Authorization: Bearer <agent credential>" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"tools/list\\"}"
These credentials exist only in this process and this temporary folder.`);
const stop = async () => {
  server.closeAllConnections?.();
  server.close();
  asServer.close();
  ledger.close();
  for (const f of cleanups) await f();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
