import { deny } from "./config.js";
const REQUEST_ID = /^[a-f0-9]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CODE = /^[a-z][a-z0-9_]{1,63}$|^[A-Z][A-Z0-9_]{1,63}$/;
const text = (v, max = 200) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
function b64json(value) {
    if (!value || value.length > 8192)
        return null;
    try {
        return JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    }
    catch {
        return null;
    }
}
async function call(origin, requestId, proof) {
    if (!REQUEST_ID.test(requestId))
        deny("INVALID_REQUEST_ID", "A DalloPay payment request id is 32 hex characters.");
    try {
        return await fetch(new URL("/api/x402/pay/" + requestId, origin), {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(20000),
            headers: proof
                ? { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(proof), "utf8").toString("base64") }
                : {},
        });
    }
    catch {
        return deny("DALLOPAY_UNAVAILABLE", "DalloPay did not answer. Retry the same call.");
    }
}
// The shape of DalloPay's answer (integrations/discovery.mjs x402Answer): the standard x402 v2 `accepts[0]`, and
// DalloPay's own facts under `extensions.dallopay` (symbol, decimals, link, and with proofs on the invoice hash).
function termsOf(body, requestId) {
    const a = Array.isArray(body?.accepts) ? body.accepts[0] : null;
    const ext = body?.extensions?.dallopay ?? {};
    const resource = text(body?.resource?.url, 300);
    if (!a ||
        a.scheme !== "exact" ||
        !resource?.endsWith("/api/x402/pay/" + requestId) ||
        !/^[1-9][0-9]{0,40}$/.test(String(a.amount)) ||
        !HEX64.test(String(ext.invoiceHash)) ||
        !text(a.network, 80) ||
        !text(a.asset, 100) ||
        !text(a.payTo, 128))
        return null;
    return {
        request_id: requestId,
        network: a.network,
        asset: a.asset,
        amount_units: String(a.amount),
        pay_to: a.payTo,
        invoice_hash: ext.invoiceHash,
        symbol: text(ext.symbol, 20) ?? "",
        decimals: Number.isSafeInteger(ext.decimals) ? ext.decimals : 0,
        max_timeout_seconds: Number.isSafeInteger(a.maxTimeoutSeconds) ? a.maxTimeoutSeconds : 0,
        settlement: text(ext.settlement, 40) ?? "",
        page: text(ext.link, 300),
    };
}
// A refusal is either a bare code ("amount_mismatch") or DalloPay's API error ({code, reason}): the reason is the more precise.
const codeOf = (body) => {
    const e = body?.error;
    const c = typeof e === "string" ? e : typeof e?.reason === "string" ? e.reason : e?.code;
    return typeof c === "string" && CODE.test(c) ? c : undefined;
};
/** The terms an agent must pay, from DalloPay's 402 answer. No side effects. */
export async function x402Terms(origin, requestId) {
    const r = await call(origin, requestId);
    let body = null;
    try {
        body = await r.json();
    }
    catch { }
    if (r.status === 402) {
        const terms = termsOf(body, requestId) ?? termsOf(b64json(r.headers.get("payment-required")), requestId);
        if (!terms)
            return deny("DALLOPAY_BAD_TERMS", "DalloPay's 402 answer did not carry usable terms (proofs may be off for this link).");
        return { status: "payment_required", terms };
    }
    const upstream = codeOf(body);
    return deny("PAYMENT_NOT_AVAILABLE", "DalloPay answered HTTP " + r.status + (upstream ? " (" + upstream + ")" : "") + ": this request cannot be paid now.");
}
/**
 * Report an on-chain payment the agent's own wallet already sent. DalloPay reads the transaction from the network
 * and answers with its verdict. Side effect: DalloPay records the reported payment attempt (no money moves).
 */
export async function x402Prove(origin, requestId, proof) {
    if (!HEX64.test(proof.invoice_hash))
        deny("INVALID_INVOICE_HASH", "Pass the invoice_hash from get_x402_payment_terms.");
    const r = await call(origin, requestId, {
        x402Version: 2,
        scheme: "exact",
        network: proof.network,
        payload: { transaction: proof.transaction, invoiceHash: proof.invoice_hash, ...(proof.pay_to ? { payTo: proof.pay_to } : {}) },
    });
    let body = null;
    try {
        body = await r.json();
    }
    catch { }
    const verdict = body?.verdict;
    const checks = Array.isArray(verdict?.checks)
        ? verdict.checks
            .filter((c) => typeof c?.code === "string" && CODE.test(c.code))
            .map((c) => ({ code: c.code, pass: c.pass === true ? true : c.pass === false ? false : null }))
        : [];
    const settlement = b64json(r.headers.get("payment-response"));
    const audit = settlement?.audit && Number.isSafeInteger(settlement.audit.seq) && HEX64.test(String(settlement.audit.hash))
        ? { seq: settlement.audit.seq, hash: settlement.audit.hash }
        : null;
    if (r.status === 200 && settlement?.success === true)
        return { status: "paid", transaction: text(settlement.transaction, 128), network: text(settlement.network, 80), invoice_hash: text(settlement.invoiceHash, 64), audit, checks };
    if (r.status === 202)
        return { status: "confirming", retry_after_seconds: Number(r.headers.get("retry-after")) || 5, checks };
    return { status: "rejected", http_status: r.status, code: codeOf(body), checks };
}
