// Extracted from dallopay-agentic-markets/src/market.mjs, rejection() and usage().
import { assets, deny } from "./config.js";
export function checkTransfer(policy, asset, to, amount, agentPerTx) {
    if (!policy.assets.has(asset))
        deny("ASSET_DENIED", "This wallet's policy does not allow the asset.");
    if (!assets[asset].testnet && !policy.allowMainnet)
        deny("MAINNET_DENIED", "This wallet's policy allows testnet assets only.");
    if (!policy.recipients.has(to.toLowerCase()))
        deny("RECIPIENT_DENIED", "Recipient is outside the allowlist.");
    if (amount > policy.perTx)
        deny("MAX_TX_AMOUNT_USD", "Per-transaction USD limit exceeded.");
    if (agentPerTx !== undefined && amount > agentPerTx)
        deny("AGENT_MAX_TX_AMOUNT_USD", "This agent's per-transaction limit is exceeded.");
}
export function checkDaily(limit, spent, reserved, amount, code = "DAILY_LIMIT_USD") {
    if (spent + reserved + amount > limit)
        deny(code, "Daily USD limit exceeded including open reservations.");
}
