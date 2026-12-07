import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { getAddress, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { scaleUsd } from "./money.js";
import { baseDataSuffix } from "./attribution.js";

export class PaymentError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function deny(code: string, message: string): never {
  throw new PaymentError(code, message);
}
export function units(value: string): bigint {
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(value))
    return deny(
      "INVALID_AMOUNT",
      "Use a positive decimal string with at most six fractional digits.",
    );
  const amount = BigInt(scaleUsd(value, 6));
  if (!amount) deny("INVALID_AMOUNT", "Amount must be positive.");
  return amount;
}
export function address(value: string): Address {
  try {
    const a = getAddress(value);
    if (
      a !== zeroAddress &&
      /^0x[0-9a-fA-F]{40}$/.test(value) &&
      (value === a ||
        value === value.toLowerCase() ||
        value.slice(2) === value.slice(2).toUpperCase())
    )
      return a;
  } catch {}
  return deny(
    "INVALID_ADDRESS",
    "Expected a nonzero EVM address with a valid checksum or uniform case.",
  );
}
export function safeUrl(value: string): URL {
  const u = new URL(value);
  if (
    u.username ||
    u.password ||
    u.hash ||
    (u.protocol !== "https:" &&
      !(
        u.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
      ))
  ) {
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
} as const;
export type AssetId = keyof typeof assets;
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const account = env.PRIVATE_KEY
    ? privateKeyToAccount(env.PRIVATE_KEY as Hex)
    : undefined;
  const wallet = env.WALLET_ADDRESS
    ? address(env.WALLET_ADDRESS)
    : account?.address;
  if (account && wallet !== account.address)
    deny("CONFIG", "Signer and configured wallet differ.");
  const allow = new Set(
    (env.ALLOWED_RECIPIENTS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map(address),
  );
  if (env.ENABLE_LIVE_SEND && !["true", "false"].includes(env.ENABLE_LIVE_SEND))
    deny("CONFIG", "Invalid ENABLE_LIVE_SEND.");
  const live = env.ENABLE_LIVE_SEND === "true";
  const max = env.MAX_TX_AMOUNT_USD ? units(env.MAX_TX_AMOUNT_USD) : 0n;
  const daily = env.DAILY_LIMIT_USD ? units(env.DAILY_LIMIT_USD) : 0n;
  if (live && (!account || !max || !daily || !allow.size))
    deny(
      "CONFIG",
      "Live sends require a signer, both limits and an allowlist.",
    );
  const rpc = new Map<AssetId, string>();
  for (const id of Object.keys(assets) as AssetId[]) {
    const url = env[assets[id].rpc];
    if (url) rpc.set(id, safeUrl(url).href);
  }
  const dbPath =
    env.LEDGER_PATH || join(homedir(), ".dallopay-mcp", "ledger.sqlite");
  if (!isAbsolute(dbPath)) deny("CONFIG", "LEDGER_PATH must be absolute.");
  const origin = safeUrl(env.DALLOPAY_ORIGIN || "https://dallopay.com").origin;
  const merchantAsset = env.MERCHANT_ASSET || "base-sepolia-tusdt";
  if (!Object.hasOwn(assets, merchantAsset))
    deny("CONFIG", "Invalid MERCHANT_ASSET.");
  return {
    account,
    dataSuffix: baseDataSuffix(env),
    wallet,
    allow,
    live,
    max,
    daily,
    rpc,
    dbPath,
    origin,
    merchantAsset,
    merchantKey: env.DALLOPAY_API_KEY,
    successUrl:
      env.CHECKOUT_SUCCESS_URL && safeUrl(env.CHECKOUT_SUCCESS_URL).href,
    cancelUrl: env.CHECKOUT_CANCEL_URL && safeUrl(env.CHECKOUT_CANCEL_URL).href,
  };
}
export type Config = ReturnType<typeof loadConfig>;
export function loadEnvironment() {
  if (process.env.DALLOPAY_ENV_FILE)
    process.loadEnvFile(process.env.DALLOPAY_ENV_FILE);
}
