import { ACCOUNT_SCOPE, MCP_SCOPES, OPERATOR_TENANT, operatorPrincipal, } from "./principal.js";
import { AGENT_PREFIX, sameSecret, sha256, randomId, log } from "./secrets.js";
/**
 * RFC 7662 introspection at the configured authorization server only. The
 * endpoint is fixed by configuration; nothing in a request can change where a
 * token is sent. Not cached: a revoked token fails on the next call.
 */
export function introspector(h) {
    const basic = "Basic " +
        Buffer.from(encodeURIComponent(h.introspectionClient) +
            ":" +
            encodeURIComponent(h.introspectionSecret)).toString("base64");
    return async (token) => {
        const r = await fetch(h.introspection, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(5000),
            headers: {
                Authorization: basic,
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json",
            },
            body: new URLSearchParams({ token, token_type_hint: "access_token" }),
        });
        if (!r.ok)
            throw Error("introspection HTTP " + r.status);
        const j = await r.json();
        if (j?.active !== true)
            return undefined;
        if (typeof j.sub !== "string" || !j.sub)
            return undefined;
        if (typeof j.exp !== "number")
            return undefined;
        return {
            iss: String(j.iss || ""),
            sub: j.sub,
            clientId: typeof j.client_id === "string" ? j.client_id : undefined,
            scopes: typeof j.scope === "string" ? j.scope.split(" ").filter(Boolean) : [],
            exp: j.exp,
            aud: Array.isArray(j.aud) ? j.aud.map(String) : j.aud ? [String(j.aud)] : [],
        };
    };
}
const canonical = (u) => u.replace(/\/$/, "");
export const userTenant = (iss, sub) => "u:" + sha256(iss + "\n" + sub).slice(0, 40);
/**
 * Turns a bearer credential into a principal for one protected resource.
 * - "dpa_…" agent credentials are looked up locally and never sent elsewhere.
 * - The legacy v0.1 key maps to the operator account only, and only where enabled.
 * - Everything else is introspected and must be issued by the configured issuer for this exact resource.
 */
export async function authenticate(req, o) {
    const h = req.get("authorization") || "";
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{8,2048})$/i.exec(h);
    if (!m)
        return { ok: false, status: 401, error: h ? "invalid_request" : undefined };
    const token = m[1];
    const requestId = randomId(9);
    if (token.startsWith(AGENT_PREFIX)) {
        if (o.account)
            return { ok: false, status: 401, error: "invalid_token" };
        const a = o.ledger.agentByToken(sha256(token));
        if (!a || a.revoked_at !== null || a.expires_at <= o.ledger.now())
            return { ok: false, status: 401, error: "invalid_token" };
        return {
            ok: true,
            principal: {
                kind: "agent",
                tenant: a.tenant,
                subject: a.id,
                agentId: a.id,
                scopes: new Set(a.scopes.filter((s) => MCP_SCOPES.includes(s))),
                delegated: a.delegated,
                wallets: new Set(a.wallets),
                agentPerTx: a.per_tx,
                agentDaily: a.daily,
                agentPaused: a.paused,
                requestId,
            },
        };
    }
    if (o.legacyKey && sameSecret(token, o.legacyKey)) {
        if (o.account)
            return { ok: false, status: 401, error: "invalid_token" };
        return { ok: true, principal: operatorPrincipal(requestId) };
    }
    if (!o.verify || !o.issuer)
        return { ok: false, status: 401, error: "invalid_token" };
    let info;
    try {
        info = await o.verify(token);
    }
    catch {
        log("introspection_unavailable", { requestId });
        return { ok: false, status: 503 };
    }
    // Same issuer, unexpired, and issued for this resource: an ID token or a
    // token for another API carries a different audience and is refused.
    if (!info ||
        canonical(info.iss) !== canonical(o.issuer) ||
        info.exp * 1000 <= Date.now() ||
        !info.aud.some((a) => canonical(a) === canonical(o.resource)))
        return { ok: false, status: 401, error: "invalid_token" };
    const allowed = o.account ? [ACCOUNT_SCOPE] : MCP_SCOPES;
    const scopes = info.scopes.filter((s) => allowed.includes(s));
    if (!scopes.length)
        return {
            ok: false,
            status: 403,
            error: "insufficient_scope",
            scope: o.account ? ACCOUNT_SCOPE : "balance:read payments:simulate",
        };
    const tenant = userTenant(canonical(info.iss), info.sub);
    if (tenant === OPERATOR_TENANT)
        return { ok: false, status: 401 };
    o.ledger.ensureTenant(tenant);
    return {
        ok: true,
        principal: {
            kind: "user",
            tenant,
            subject: "user:" + sha256(info.sub).slice(0, 12),
            clientId: info.clientId,
            scopes: new Set(scopes),
            delegated: false,
            requestId,
        },
    };
}
export function challenge(res, r, metadataUrl, defaultScope = "balance:read payments:simulate") {
    if (r.status === 503) {
        res.status(503).json({ error: "temporarily_unavailable" });
        return;
    }
    const parts = ["Bearer"];
    const fields = [];
    if (r.error)
        fields.push(`error="${r.error}"`);
    if (metadataUrl)
        fields.push(`resource_metadata="${metadataUrl}"`);
    fields.push(`scope="${r.scope || defaultScope}"`);
    res
        .set("WWW-Authenticate", parts[0] + " " + fields.join(", "))
        .status(r.status)
        .json({ error: r.error || "unauthorized" });
}
/** Fixed-window counters and per-account concurrency for one process (one Railway replica). */
export class Limiter {
    perMinute;
    concurrent;
    hits = new Map();
    busy = new Map();
    constructor(perMinute, concurrent = 4) {
        this.perMinute = perMinute;
        this.concurrent = concurrent;
    }
    allow(key) {
        const w = Math.floor(Date.now() / 60000);
        const e = this.hits.get(key);
        if (!e || e.w !== w) {
            if (this.hits.size > 10000)
                this.hits.clear();
            this.hits.set(key, { w, n: 1 });
            return true;
        }
        return ++e.n <= this.perMinute;
    }
    enter(key) {
        const n = this.busy.get(key) || 0;
        if (n >= this.concurrent)
            return false;
        this.busy.set(key, n + 1);
        return true;
    }
    leave(key) {
        const n = (this.busy.get(key) || 1) - 1;
        if (n <= 0)
            this.busy.delete(key);
        else
            this.busy.set(key, n);
    }
}
