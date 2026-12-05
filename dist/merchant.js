import { assets, deny } from "./config.js";
// Contract used by the DalloPay merchant integration sample, POST /v1/payment-intents.
export async function createLink(config, asset, amount, reference) {
    if (!config.merchantKey || !config.successUrl || !config.cancelUrl)
        deny("MERCHANT_NOT_CONFIGURED", "Configure merchant credentials and checkout return URLs.");
    if (asset !== config.merchantAsset)
        deny("MERCHANT_ASSET_MISMATCH", "Use the asset enabled for this merchant credential.");
    const response = await fetch(new URL("/v1/payment-intents", config.origin), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: {
            Authorization: "Bearer " + config.merchantKey,
            "Content-Type": "application/json",
            "Idempotency-Key": reference,
        },
        body: JSON.stringify({
            assetId: asset,
            amount: amount.toString(),
            externalReference: reference,
            successUrl: config.successUrl,
            cancelUrl: config.cancelUrl,
        }),
    });
    if (!response.ok)
        deny("MERCHANT_REJECTED", "DalloPay returned HTTP " +
            response.status +
            ". Retry uncertain outcomes with the same reference.");
    const body = await response.json();
    const url = new URL(body.checkoutUrl);
    if (url.origin !== config.origin || url.username || url.password)
        deny("INVALID_CHECKOUT", "Unexpected checkout origin.");
    return {
        checkout_url: url.href,
        external_reference: reference,
        asset,
        testnet: assets[asset].testnet,
        amount_units: amount.toString(),
    };
}
