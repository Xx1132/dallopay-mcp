# DalloPay MCP

An MCP server that creates DalloPay merchant checkout links, sends stablecoins within policy, and reads balances and receipts. Version 0.2.0. [한국어](README.md)

> **Status (2026-12-05)**
> - Not published to the npm registry yet. The commands below install a pinned GitHub commit (verified on Windows: `7ff1b53377f17f39de121b8536df45a57d22d697`).
> - `https://dallopay-mcp-production.up.railway.app/mcp` still runs v0.1 (one operator, one shared key). Multi-account mode is implemented here; switching the production server is a separate release after DalloPay's authorization server is connected. Until then, paths 2 and 3 run end to end with `npm run staging` on your PC (local test chain).
> - Server-managed wallets are testnet only. Mainnet sends happen only when your own wallet signs.

## Choose how to connect

| | [1. Run on my PC](#1-run-on-my-pc) | [2. Connect my account to a hosted server](#2-connect-my-account-to-a-hosted-server) | [3. Connect an unattended agent to my store](#3-connect-an-unattended-agent-to-my-store) |
|---|---|---|---|
| For | One wallet, used from Claude or Cursor on your PC | Individuals and merchants signing in to a shared server | Agents with no person present (bots, backends) |
| Transport | stdio (`npx`) | Streamable HTTP + browser sign-in (OAuth) | Streamable HTTP + agent credential (`dpa_…`) |
| Keys | An env file on your PC | Your wallet app; the server never receives them | Testnet: sealed per account on the server / mainnet: not available |
| Send approval | Limits and allowlist in the env file | Your wallet signs each payment | Delegated within limits the owner set |
| Disconnect | Remove the entry | Remove the connector, `sends-pause` | `agent-revoke` → 401 on the next call |

**Connecting an app to an MCP server vs. attaching an MCP client to an LLM API.** In paths 1 and 2 an app (Claude Desktop, Cursor) connects and a person sees the sign-in and approval screens. In path 3 the OpenAI Responses API or your backend calls the server with no person present, so it only uses an agent credential with permissions, limits and an expiry the owner chose. A model's answer, a tool argument (such as `isApproved`) or a client's confirm dialog is never a payment approval.

## 1. Run on my PC

Requires Node.js 24.12 or later. An empty env file is enough to list the tools and make the first call.

Windows — Claude Desktop (`%APPDATA%\Claude\claude_desktop_config.json`) and Cursor (`%USERPROFILE%\.cursor\mcp.json` or the project's `.cursor\mcp.json`):

```json
{
  "mcpServers": {
    "dallopay": {
      "command": "cmd.exe",
      "args": ["/d", "/c", "npx", "-y", "github:Xx1132/dallopay-mcp#7ff1b53377f17f39de121b8536df45a57d22d697"],
      "env": { "DALLOPAY_ENV_FILE": "C:\\DalloPay\\dallopay.env" }
    }
  }
}
```

macOS and Linux: `"command": "npx"`, `"args": ["-y", "github:Xx1132/dallopay-mcp#7ff1b53377f17f39de121b8536df45a57d22d697"]`. The first start downloads the package (42–48 s with an empty npm cache on the Windows PC used for this release).

Copy [.env.example](.env.example). Balance reads need only an RPC URL; previews add `WALLET_ADDRESS`, limits and `ALLOWED_RECIPIENTS`; live sends add `PRIVATE_KEY` and `ENABLE_LIVE_SEND=true`. Keep keys in that file, never in chat or tool arguments.

First call — ask for "the chains and tokens DalloPay supports" (`get_supported_chains_and_tokens`). Real response with an empty env file:

```json
[{"asset":"base:usdc","chain":"Base","chain_id":8453,"token":"USDC","contract":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","decimals":6,"testnet":false,"rpc_configured":false,"live_send_enabled":false,"merchant_checkout_enabled":false},
 {"asset":"base-sepolia-tusdt","chain":"Base Sepolia","chain_id":84532,"token":"tUSDT","contract":"0xeabe91b8f305f4ebf01565d0c09350eaecb6df8a","decimals":6,"testnet":true,"rpc_configured":false,"live_send_enabled":false,"merchant_checkout_enabled":false}]
```

Disconnect: remove the `dallopay` entry and restart the app. To stop sends only, set `SENDS_PAUSED=true` (or `ENABLE_LIVE_SEND=false`); to withdraw the key, delete `PRIVATE_KEY`.

## 2. Connect my account to a hosted server

Nobody hands out an operator key. Each person signs in in the browser; the token is issued for that server's `/mcp` only (OAuth 2.1, PKCE S256, RFC 8707 `resource`). The server resolves the account on every request, so other accounts' wallets, payment requests, limits and merchant data are neither visible nor changeable.

- Claude Desktop / claude.ai: Settings › Connectors › Add custom connector › `https://<server>/mcp`.
- Cursor: `{"mcpServers":{"dallopay":{"url":"https://<server>/mcp"}}}`.
- Windsurf (now documented as Devin Desktop): `{"mcpServers":{"dallopay":{"url":"https://<server>/mcp"}}}`.
- SDKs: TypeScript `new StreamableHTTPClientTransport(new URL("https://<server>/mcp"), { authProvider })`; Python `streamablehttp_client("https://<server>/mcp", auth=...)`.

Only tools covered by the token's permissions are listed; a call needing more answers `403 insufficient_scope` so the client asks you to sign in again. Start with `get_account` (which account, permissions, wallets; empty at first).

Wallets and limits are managed on the owner-only `/account` API, not through MCP tools, so no agent can raise its own limit or add a recipient. The account CLI signs you in and calls it:

```powershell
$env:DALLOPAY_SERVER = "https://<server>"
$env:DALLOPAY_CLIENT_ID = "<CLI client id from the server operator>"
$cli = "github:Xx1132/dallopay-mcp#7ff1b53377f17f39de121b8536df45a57d22d697"
npx -y -p $cli dallopay-mcp-account link-wallet 0xYourWallet --label "my wallet" --approver
npx -y -p $cli dallopay-mcp-account policy <wallet_id> --per-tx 5 --daily 20 --asset base-sepolia-tusdt --recipient 0xRecipient
```

Open the printed `link_url` in the browser that holds the wallet and sign. Only wallets proven by a signature can send; an address added with `watch-wallet` (including a DalloPay web smart account) is read-only.

`send_payment` defaults to `dry_run: true`: network, token contract, sending and receiving wallet, exact amount and fee estimate (or why it is unavailable), with nothing signed, broadcast or reserved. With `dry_run: false` and an `idempotency_key` you get `awaiting_approval` and an `approval_url`; that trusted page shows recipient, amount, network and expiry, and your wallet sends the payment itself (external wallet) or signs an EIP-712 approval (server-managed testnet wallet). The approval is bound to account, wallet, chain, token, integer amount, recipient, expiry and request id.

Disconnect: remove the connector or revoke the app at the authorization server (401 on the next call). Stop every send at once with `dallopay-mcp-account sends-pause`.

## 3. Connect an unattended agent to my store

```powershell
$env:DALLOPAY_SERVER = "https://<server>"
$env:DALLOPAY_CLIENT_ID = "<CLI client id>"
$cli = "github:Xx1132/dallopay-mcp#7ff1b53377f17f39de121b8536df45a57d22d697"
$env:DALLOPAY_MERCHANT_API_KEY = "<merchant API key from DalloPay Business › Developers>"
npx -y -p $cli dallopay-mcp-account merchant-set --asset base-sepolia-tusdt --success-url https://shop.example/paid --cancel-url https://shop.example/cancel
Remove-Item Env:DALLOPAY_MERCHANT_API_KEY
npx -y -p $cli dallopay-mcp-account agent-create --name "order bot" --permission invoices:create --permission balance:read --days 30
```

The merchant key is read from the environment only and stored sealed per account. The credential (`dpa_…`) is shown once; the server keeps a hash. For testnet sends by the agent itself, create a `managed-wallet`, set its `policy`, and add `--permission payments:send --wallet <id> --per-tx 1 --daily 3 --delegated`.

Agent configuration:

- Cursor / generic HTTP: `{"mcpServers":{"dallopay":{"url":"https://<server>/mcp","headers":{"Authorization":"Bearer ${env:DALLOPAY_AGENT_CREDENTIAL}"}}}}`
- OpenAI Responses API (fill the header in server-side code): `{"type":"mcp","server_label":"dallopay","server_url":"https://<server>/mcp","headers":{"Authorization":"Bearer <DALLOPAY_AGENT_CREDENTIAL>"},"allowed_tools":["create_payment_link","get_payment_receipt"],"require_approval":"never"}`
- Python SDK: `streamablehttp_client(url, headers={"Authorization": "Bearer " + os.environ["DALLOPAY_AGENT_CREDENTIAL"]})`

First call: `create_payment_link {"asset":"base-sepolia-tusdt","amount":"12.5","external_reference":"order-2026-12-05-0001"}` → `{"checkout_url":"https://…","external_reference":"order-2026-12-05-0001","asset":"base-sepolia-tusdt","testnet":true,"amount_units":"12500000"}`. The same reference returns the same link; a different amount with it is `IDEMPOTENCY_CONFLICT`. References are per account.

Disconnect: `dallopay-mcp-account agent-revoke <agent_id>`; the credential's next call is `401` with `WWW-Authenticate: Bearer error="invalid_token"`. `agent-pause` / `agent-resume` pause it.

## Tools, docs, development

Tools and permissions: see the table in [README.md](README.md#툴) and the full reference in [docs/tools.md](docs/tools.md). Design, security review, compatibility and operations are in [docs/](docs/).

```sh
npm ci --ignore-scripts   # on Windows, @foundry-rs/anvil's postinstall fails under cmd.exe
npm run typecheck && npm test
node scripts/smoke-pack.mjs
npm run staging
```
