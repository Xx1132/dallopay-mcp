// Extracted from dallopay-agentic-markets/src/market.mjs, rejection() and usage().
import { deny, type Config } from "./config.js";
import type { Address } from "viem";

export function checkTransfer(config: Config, to: Address, amount: bigint) {
  if (!config.allow.has(to))
    deny("RECIPIENT_DENIED", "Recipient is outside the allowlist.");
  if (amount > config.max)
    deny("MAX_TX_AMOUNT_USD", "Per-transaction USD limit exceeded.");
}
export function checkDaily(
  limit: bigint,
  spent: bigint,
  reserved: bigint,
  amount: bigint,
) {
  if (spent + reserved + amount > limit)
    deny(
      "DAILY_LIMIT_USD",
      "Daily USD limit exceeded including open reservations.",
    );
}
