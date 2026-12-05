import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { getAddress, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { scaleUsd } from "./money.js";
export class PaymentError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(message);
        this.code = code;
        this.details = details;
    }
}
export function deny(code, message, details) {
    throw new PaymentError(code, message, details);
}
export function units(value) {
    if (!/^\d{1,12}(\.\d{1,6})?$/.test(value))
        return deny("INVALID_AMOUNT", "Use a positive decimal string with at most six fractional digits.");
    const amount = BigInt(scaleUsd(value, 6));
    if (!amount)
        deny("INVALID_AMOUNT", "Amount must be positive.");
    return amount;
}
export function address(value) {
    try {
        const a = getAddress(value);
        if (a !== zeroAddress &&
            /^0x[0-9a-fA-F]{40}$/.test(value) &&
            (value === a ||
                value === value.toLowerCase() ||
                value.slice(2) === value.slice(2).toUpperCase()))
            return a;
    }
    catch { }
    return deny("INVALID_ADDRESS", "Expected a nonzero EVM address with a valid checksum or uniform case.");
}
const loopback = ["localhost", "127.0.0.1", "[::1]"];
export function safeUrl(value) {
    let u;
    try {
        u = new URL(value);
    }
    catch {
        return deny("CONFIG", "An HTTPS URL or loopback HTTP URL is required.");
    }
    if (u.username ||
        u.password ||
        u.hash ||
        (u.protocol !== "https:" &&
            !(u.protocol === "http:" && loopback.includes(u.hostname)))) {
        deny("CONFIG", "An HTTPS URL or loopback HTTP URL is required.");
    }
    return u;
}
export const assets = {
    "base:usdc": {
        chain: "Base",
        chainId: 8453,
        token: "USDC",
        contract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        rpc: "BASE_RPC_URL",
        testnet: false,
    },
    "base-sepolia-tusdt": {
        chain: "Base Sepolia",
        chainId: 84532,
        token: "tUSDT",
        contract: "0xeabe91b8f305f4ebf01565d0c09350eaecb6df8a",
        rpc: "BASE_SEPOLIA_RPC_URL",
        testnet: true,
    },
};
export const assetIds = Object.keys(assets);
export function isAsset(value) {
    return typeof value === "string" && Object.hasOwn(assets, value);
}
function flag(env, name) {
    const v = env[name];
    if (v === undefined || v === "")
        return false;
    if (!["true", "false"].includes(v))
        deny("CONFIG", "Invalid " + name + ".");
    return v === "true";
}
function list(v) {
    return (v || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
}
export function loadConfig(env = process.env) {
    const account = env.PRIVATE_KEY
        ? privateKeyToAccount(env.PRIVATE_KEY)
        : undefined;
    const wallet = env.WALLET_ADDRESS
        ? address(env.WALLET_ADDRESS)
        : account?.address;
    if (account && wallet !== account.address)
        deny("CONFIG", "Signer and configured wallet differ.");
    const allow = new Set(list(env.ALLOWED_RECIPIENTS).map(address));
    const live = flag(env, "ENABLE_LIVE_SEND");
    const max = env.MAX_TX_AMOUNT_USD ? units(env.MAX_TX_AMOUNT_USD) : 0n;
    const daily = env.DAILY_LIMIT_USD ? units(env.DAILY_LIMIT_USD) : 0n;
    // The operator wallet needs its own limits whenever it can sign. A hosted
    // server may enable live sends for account wallets without any operator key.
    if (live &&
        (account ? !max || !daily || !allow.size : !env.PUBLIC_URL))
        deny("CONFIG", "Live sends require a signer, both limits and an allowlist.");
    const rpc = new Map();
    for (const id of assetIds) {
        const url = env[assets[id].rpc];
        if (url)
            rpc.set(id, safeUrl(url).href);
    }
    const dbPath = env.LEDGER_PATH || join(homedir(), ".dallopay-mcp", "ledger.sqlite");
    if (!isAbsolute(dbPath))
        deny("CONFIG", "LEDGER_PATH must be absolute.");
    const origin = safeUrl(env.DALLOPAY_ORIGIN || "https://dallopay.com").origin;
    const merchantAsset = env.MERCHANT_ASSET || "base-sepolia-tusdt";
    if (!isAsset(merchantAsset))
        deny("CONFIG", "Invalid MERCHANT_ASSET.");
    return {
        account,
        wallet,
        allow,
        live,
        /** Global stop for every live send and approval, all tenants. */
        sendsPaused: flag(env, "SENDS_PAUSED"),
        max,
        daily,
        rpc,
        dbPath,
        origin,
        merchantAsset: merchantAsset,
        merchantKey: env.DALLOPAY_API_KEY,
        successUrl: env.CHECKOUT_SUCCESS_URL && safeUrl(env.CHECKOUT_SUCCESS_URL).href,
        cancelUrl: env.CHECKOUT_CANCEL_URL && safeUrl(env.CHECKOUT_CANCEL_URL).href,
    };
}
/**
 * Settings for the multi-user hosted service. Without PUBLIC_URL the HTTP
 * server can only run the single-operator mode of v0.1.
 */
export function loadHostedConfig(env = process.env) {
    if (!env.PUBLIC_URL)
        return undefined;
    const pub = safeUrl(env.PUBLIC_URL);
    if (pub.pathname !== "/" || pub.search)
        deny("CONFIG", "PUBLIC_URL must be an origin without a path.");
    for (const name of [
        "AUTH_ISSUER",
        "AUTH_INTROSPECTION_URL",
        "AUTH_INTROSPECTION_CLIENT_ID",
        "AUTH_INTROSPECTION_CLIENT_SECRET",
    ])
        if (!env[name])
            deny("CONFIG", name + " is required with PUBLIC_URL.");
    const secretsKey = env.SECRETS_KEY || undefined;
    if (secretsKey && !/^[0-9a-f]{64}$/i.test(secretsKey))
        deny("CONFIG", "SECRETS_KEY must be 64 hex characters.");
    const legacyKey = env.LEGACY_MCP_API_KEY || undefined;
    if (legacyKey && (/\s/.test(legacyKey) || legacyKey.length < 32))
        deny("CONFIG", "LEGACY_MCP_API_KEY must be 32+ non-whitespace characters.");
    const origin = pub.origin;
    const hosts = list(env.ALLOWED_HOSTS);
    const minutes = Number(env.APPROVAL_MINUTES || "15");
    const seconds = Number(env.RECONCILE_SECONDS || "60");
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60)
        deny("CONFIG", "APPROVAL_MINUTES must be 1-60.");
    if (!Number.isInteger(seconds) || seconds < 0)
        deny("CONFIG", "RECONCILE_SECONDS must be a non-negative integer.");
    return {
        origin,
        resource: origin + "/mcp",
        accountResource: origin + "/account",
        issuer: safeUrl(env.AUTH_ISSUER).href.replace(/\/$/, ""),
        introspection: safeUrl(env.AUTH_INTROSPECTION_URL).href,
        introspectionClient: env.AUTH_INTROSPECTION_CLIENT_ID,
        introspectionSecret: env.AUTH_INTROSPECTION_CLIENT_SECRET,
        /** Host headers the server answers for. Defaults to PUBLIC_URL's host. */
        allowedHosts: hosts.length ? hosts : [pub.host],
        allowedOrigins: [origin, ...list(env.MCP_ALLOWED_ORIGINS)],
        secretsKey,
        managedWallets: flag(env, "MANAGED_WALLETS"),
        legacyKey,
        /** Transition only: also accept the legacy key on /mcp (operator data only). */
        legacyOnMcp: flag(env, "LEGACY_KEY_ON_MCP"),
        approvalMinutes: minutes,
        reconcileSeconds: seconds,
        trustProxy: flag(env, "TRUST_PROXY"),
    };
}
export function loadEnvironment() {
    if (process.env.DALLOPAY_ENV_FILE)
        process.loadEnvFile(process.env.DALLOPAY_ENV_FILE);
}
