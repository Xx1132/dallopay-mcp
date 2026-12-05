// Extracted from dallopay-agentic-markets/src/market.mjs, rejection() and usage().
import { deny } from "./config.js";
export function checkTransfer(config, to, amount) {
    if (!config.allow.has(to))
        deny("RECIPIENT_DENIED", "Recipient is outside the allowlist.");
    if (amount > config.max)
        deny("MAX_TX_AMOUNT_USD", "Per-transaction USD limit exceeded.");
}
export function checkDaily(limit, spent, reserved, amount) {
    if (spent + reserved + amount > limit)
        deny("DAILY_LIMIT_USD", "Daily USD limit exceeded including open reservations.");
}
