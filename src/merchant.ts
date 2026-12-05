import { assets, deny, type AssetId } from "./config.js";

export type MerchantCredential = {
  /** The merchant's own DalloPay secret key. Never an MCP access token. */
  key: string;
  origin: string;
  asset: AssetId;
  successUrl: string;
  cancelUrl: string;
};

// Contract used by the DalloPay merchant integration sample, POST /v1/payment-intents.
export async function createLink(
  cred: MerchantCredential,
  asset: AssetId,
  amount: bigint,
  reference: string,
) {
  let response: Response;
  try {
    response = await fetch(new URL("/v1/payment-intents", cred.origin), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        Authorization: "Bearer " + cred.key,
        "Content-Type": "application/json",
        // DalloPay scopes this key per merchant credential; each account uses its own credential.
        "Idempotency-Key": reference,
      },
      body: JSON.stringify({
        assetId: asset,
        amount: amount.toString(),
        externalReference: reference,
        successUrl: cred.successUrl,
        cancelUrl: cred.cancelUrl,
      }),
    });
  } catch {
    return deny(
      "MERCHANT_UNAVAILABLE",
      "DalloPay did not answer. Retry with the same reference.",
    );
  }
  if (!response.ok) {
    // The upstream body is data. Only a bare error code is passed on.
    let code: string | undefined;
    try {
      const body = await response.json();
      const c = body?.error?.code;
      if (typeof c === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(c)) code = c;
    } catch {}
    return deny(
      "MERCHANT_REJECTED",
      "DalloPay returned HTTP " +
        response.status +
        ". Retry uncertain outcomes with the same reference.",
      { http_status: response.status, upstream_code: code },
    );
  }
  let body: any;
  try {
    body = await response.json();
  } catch {
    return deny("INVALID_CHECKOUT", "DalloPay returned an unreadable response.");
  }
  let url: URL;
  try {
    url = new URL(body.checkoutUrl);
  } catch {
    return deny("INVALID_CHECKOUT", "DalloPay returned no checkout URL.");
  }
  if (url.origin !== cred.origin || url.username || url.password)
    deny("INVALID_CHECKOUT", "Unexpected checkout origin.");
  return {
    checkout_url: url.href,
    external_reference: reference,
    asset,
    testnet: assets[asset].testnet,
    amount_units: amount.toString(),
    intent_id:
      typeof body.paymentIntentId === "string" ? body.paymentIntentId : undefined,
  };
}
