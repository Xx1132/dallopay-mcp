#!/usr/bin/env node
/**
 * Account owner's tool for a hosted DalloPay MCP server. It signs in with the
 * authorization server in the owner's browser (authorization code + PKCE S256,
 * resource = <server>/account, scope account:manage) and calls the /account
 * API: link wallets, set limits, issue and revoke agent credentials, stop
 * sends, store the merchant key. The access token stays in this process.
 *
 *   dallopay-mcp-account --server https://mcp.example.com --client-id <id> show
 *
 * Secrets never go on the command line (shell history): the merchant API key
 * is read from DALLOPAY_MERCHANT_API_KEY.
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
const HELP = `dallopay-mcp-account [options] <command> [arguments]

Options
  --server <origin>      Hosted server origin (or DALLOPAY_SERVER)
  --client-id <id>       OAuth client id registered for this tool (or DALLOPAY_CLIENT_ID)
  --port <n>             Loopback port for the sign-in redirect (default 33418)
  --no-browser           Print the sign-in URL instead of opening a browser
DALLOPAY_ACCOUNT_TOKEN, when set, is used instead of signing in.

Commands
  show                                   Account, wallets, policies, agents, merchant
  activity                               Recent audit records of this account
  link-wallet <address> [--label L] [--approver]
                                         Prove a wallet you control (opens a signing page)
  watch-wallet <address> [--label L]     Read-only wallet
  managed-wallet [--label L]             Server-held testnet wallet (if the server allows)
  remove-wallet <wallet_id>
  policy <wallet_id> --per-tx N --daily N --asset A [--asset A] [--recipient 0x..] [--mainnet]
  agent-create --name N --permission P [--permission P] [--wallet ID] [--per-tx N --daily N]
               [--delegated] [--days 1-90]
  agent-revoke <agent_id> | agent-pause <agent_id> | agent-resume <agent_id>
  sends-pause | sends-resume             Stop or allow every live send of this account
  merchant-set --asset A --success-url U --cancel-url U   (key from DALLOPAY_MERCHANT_API_KEY)
  merchant-remove`;
function fail(message) {
    process.stderr.write(message + "\n");
    process.exit(2);
}
function openBrowser(url) {
    // No shell: the URL's & and ? must not be interpreted.
    const [cmd, args] = process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : process.platform === "darwin"
            ? ["open", [url]]
            : ["xdg-open", [url]];
    try {
        spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => { }).unref();
    }
    catch { }
}
/** Waits for one redirect to http://127.0.0.1:<port>/callback and returns its code. */
function callback(port, state) {
    let done, failed;
    const result = new Promise((a, b) => ((done = a), (failed = b)));
    const server = createServer((req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname !== "/callback") {
            res.writeHead(404).end();
            return;
        }
        const ok = u.searchParams.get("state") === state;
        const code = u.searchParams.get("code");
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end(ok && code ? "Signed in. You can close this tab." : "Sign-in failed. Return to the terminal.");
        if (!ok)
            failed(new Error("The sign-in reply did not match this request (state)."));
        else if (!code)
            failed(new Error("Sign-in refused: " + (u.searchParams.get("error") || "no code")));
        else
            done(code);
    });
    const timer = setTimeout(() => failed(new Error("Sign-in timed out after 5 minutes.")), 300000);
    const ready = new Promise((a, b) => {
        server.once("error", b);
        server.listen(port, "127.0.0.1", () => a());
    });
    const finish = () => {
        clearTimeout(timer);
        server.closeAllConnections?.();
        server.close();
    };
    return { ready, result: result.finally(finish) };
}
async function signIn(server, clientId, port, browser) {
    const redirect = "http://127.0.0.1:" + port + "/callback";
    const state = randomBytes(16).toString("base64url");
    let tokens, verifier = "", authUrl;
    const provider = {
        get redirectUrl() {
            return redirect;
        },
        get clientMetadata() {
            return {
                client_name: "DalloPay MCP account tool",
                redirect_uris: [redirect],
                grant_types: ["authorization_code", "refresh_token"],
                response_types: ["code"],
                token_endpoint_auth_method: "none",
            };
        },
        state: () => state,
        clientInformation: () => ({ client_id: clientId }),
        tokens: () => tokens,
        saveTokens: (t) => {
            tokens = t;
        },
        redirectToAuthorization: (u) => {
            authUrl = u;
        },
        saveCodeVerifier: (v) => {
            verifier = v;
        },
        codeVerifier: () => verifier,
    };
    const serverUrl = server + "/account";
    const cb = callback(port, state);
    await cb.ready;
    const first = await auth(provider, { serverUrl, scope: "account:manage" });
    if (first === "AUTHORIZED" && tokens)
        return tokens.access_token;
    if (!authUrl)
        fail("The server did not start a sign-in.");
    process.stderr.write("Sign in to continue:\n" + authUrl.href + "\n");
    if (browser)
        openBrowser(authUrl.href);
    const code = await cb.result;
    await auth(provider, { serverUrl, authorizationCode: code });
    if (!tokens)
        fail("Sign-in did not return a token.");
    return tokens.access_token;
}
const listOf = (v) => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
async function main(argv = process.argv.slice(2), env = process.env) {
    const { values: o, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            server: { type: "string" },
            "client-id": { type: "string" },
            port: { type: "string" },
            "no-browser": { type: "boolean" },
            help: { type: "boolean", short: "h" },
            label: { type: "string" },
            approver: { type: "boolean" },
            "per-tx": { type: "string" },
            daily: { type: "string" },
            asset: { type: "string", multiple: true },
            recipient: { type: "string", multiple: true },
            mainnet: { type: "boolean" },
            name: { type: "string" },
            permission: { type: "string", multiple: true },
            wallet: { type: "string", multiple: true },
            delegated: { type: "boolean" },
            days: { type: "string" },
            "success-url": { type: "string" },
            "cancel-url": { type: "string" },
        },
    });
    const [command, arg] = positionals;
    if (o.help || !command) {
        process.stdout.write(HELP + "\n");
        return;
    }
    const server = (o.server || env.DALLOPAY_SERVER || "").replace(/\/+$/, "");
    let origin;
    try {
        origin = new URL(server);
    }
    catch {
        return fail("Set --server to the hosted server's origin, e.g. https://mcp.example.com");
    }
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
    if (origin.protocol !== "https:" && !(origin.protocol === "http:" && local))
        fail("The server must use https (http only for a local test server).");
    const need = (v, what) => v || fail("Missing " + what + ".");
    const id = (v) => encodeURIComponent(need(v, "an id"));
    const plan = (() => {
        switch (command) {
            case "show":
                return { method: "GET", path: "/" };
            case "activity":
                return { method: "GET", path: "/activity" };
            case "link-wallet":
                return { method: "POST", path: "/wallets/link", body: { address: need(arg, "the wallet address"), label: o.label, approver: !!o.approver } };
            case "watch-wallet":
                return { method: "POST", path: "/wallets/watch", body: { address: need(arg, "the wallet address"), label: o.label } };
            case "managed-wallet":
                return { method: "POST", path: "/wallets/managed", body: { label: o.label } };
            case "remove-wallet":
                return { method: "DELETE", path: "/wallets/" + id(arg) };
            case "policy":
                return {
                    method: "PUT",
                    path: "/wallets/" + id(arg) + "/policy",
                    body: { per_tx: need(o["per-tx"], "--per-tx"), daily: need(o.daily, "--daily"), assets: listOf(o.asset), recipients: listOf(o.recipient), mainnet: !!o.mainnet },
                };
            case "agent-create":
                return {
                    method: "POST",
                    path: "/agents",
                    body: {
                        name: need(o.name, "--name"),
                        permissions: listOf(o.permission),
                        wallet_ids: listOf(o.wallet),
                        per_tx: o["per-tx"],
                        daily: o.daily,
                        delegated_sends: !!o.delegated,
                        expires_in_days: o.days === undefined ? undefined : Number(o.days),
                    },
                };
            case "agent-revoke":
                return { method: "POST", path: "/agents/" + id(arg) + "/revoke" };
            case "agent-pause":
                return { method: "POST", path: "/agents/" + id(arg) + "/pause", body: { paused: true } };
            case "agent-resume":
                return { method: "POST", path: "/agents/" + id(arg) + "/pause", body: { paused: false } };
            case "sends-pause":
                return { method: "PUT", path: "/sends", body: { paused: true } };
            case "sends-resume":
                return { method: "PUT", path: "/sends", body: { paused: false } };
            case "merchant-set":
                return {
                    method: "PUT",
                    path: "/merchant",
                    body: {
                        api_key: need(env.DALLOPAY_MERCHANT_API_KEY, "DALLOPAY_MERCHANT_API_KEY in the environment"),
                        asset: need(o.asset?.[0], "--asset"),
                        success_url: need(o["success-url"], "--success-url"),
                        cancel_url: need(o["cancel-url"], "--cancel-url"),
                    },
                };
            case "merchant-remove":
                return { method: "DELETE", path: "/merchant" };
            default:
                return fail("Unknown command " + command + ". Run with --help.");
        }
    })();
    const token = env.DALLOPAY_ACCOUNT_TOKEN ||
        (await signIn(origin.origin, need(o["client-id"] || env.DALLOPAY_CLIENT_ID, "--client-id (the OAuth client registered for this tool)"), Number(o.port || 33418), !o["no-browser"]));
    const res = await fetch(origin.origin + "/account" + (plan.path === "/" ? "" : plan.path), {
        method: plan.method,
        headers: { Authorization: "Bearer " + token, ...(plan.body ? { "Content-Type": "application/json" } : {}) },
        body: plan.body ? JSON.stringify(plan.body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(30000),
    });
    const out = await res.json().catch(() => ({ code: "BAD_RESPONSE", status: res.status }));
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    if (command === "agent-create" && res.ok)
        process.stderr.write("The credential above is shown once. Store it in the agent's secret store; revoke with agent-revoke.\n");
    if (command === "link-wallet" && res.ok)
        process.stderr.write("Open link_url in the browser that holds this wallet and sign the message.\n");
    if (!res.ok)
        process.exitCode = 1;
}
main().catch((e) => {
    process.stderr.write((e instanceof Error ? e.message : String(e)) + "\n");
    process.exit(1);
});
