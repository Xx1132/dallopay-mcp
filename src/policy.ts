// Extracted from dallopay-agentic-markets/src/market.mjs, rejection() and usage().
import { assets, deny, type AssetId } from "./config.js";
import type { Address } from "viem";

/** Limits for one sending wallet. Amounts are 6-decimal token units; 1 unit counts as 1 nominal USD. */
export type WalletPolicy = {
  version: string;
  perTx: bigint;
  daily: bigint;
  /** Lowercase addresses. */
  recipients: ReadonlySet<string>;
  assets: ReadonlySet<AssetId>;
  allowMainnet: boolean;
};

export function checkTransfer(
  policy: WalletPolicy,
  asset: AssetId,
  to: Address,
  amount: bigint,
  agentPerTx?: bigint,
) {
  if (!policy.assets.has(asset))
    deny("ASSET_DENIED", "This wallet's policy does not allow the asset.");
  if (!assets[asset].testnet && !policy.allowMainnet)
    deny("MAINNET_DENIED", "This wallet's policy allows testnet assets only.");
  if (!policy.recipients.has(to.toLowerCase()))
    deny("RECIPIENT_DENIED", "Recipient is outside the allowlist.");
  if (amount > policy.perTx)
    deny("MAX_TX_AMOUNT_USD", "Per-transaction USD limit exceeded.");
  if (agentPerTx !== undefined && amount > agentPerTx)
    deny(
      "AGENT_MAX_TX_AMOUNT_USD",
      "This agent's per-transaction limit is exceeded.",
    );
}
export function checkDaily(
  limit: bigint,
  spent: bigint,
  reserved: bigint,
  amount: bigint,
  code = "DAILY_LIMIT_USD",
) {
  if (spent + reserved + amount > limit)
    deny(code, "Daily USD limit exceeded including open reservations.");
}
