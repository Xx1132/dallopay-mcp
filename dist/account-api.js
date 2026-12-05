import express from "express";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { address, assets, deny, isAsset, PaymentError, safeUrl, units } from "./config.js";
import { accountTag } from "./engine.js";
import { MCP_SCOPES } from "./principal.js";
import { newAgentToken, randomId, sha256 } from "./secrets.js";
import { formatRaw } from "./money.js";
import { approvalPage, linkPage, PAGE_CSP, WALLET_CSS, WALLET_JS } from "./pages.js";
const DAY = 86400000;
function body(req) {
    return (req.body && typeof req.body === "object" ? req.body : {});
}
function send(res, run) {
    Promise.resolve()
        .then(run)
        .then((v) => res.json(v))
        .catch((e) => {
        if (e instanceof PaymentError)
            res
                .status(e.code === "NOT_FOUND" ? 404 : e.code === "SERVICE_ERROR" ? 502 : 400)
                .json({ code: e.code, message: e.message, ...(e.details || {}) });
        else
            res.status(502).json({ code: "SERVICE_ERROR", message: "Request failed." });
    });
}
const str = (v, re, code) => {
    if (typeof v !== "string" || !re.test(v))
        deny(code, "Invalid " + code.toLowerCase().replace(/_/g, " ") + ".");
    return v;
};
/**
 * Owner-only management on the /account resource. A token for /mcp (what an
 * agent holds) is refused here, so no agent can raise its own limits, add a
 * recipient, mint credentials or read the merchant key.
 */
export function accountRouter(pay, h, sealer, auth) {
    const r = express.Router();
    const L = pay.ledger;
    const p = (req) => req.principal;
    r.use(auth, express.json({ limit: "16kb" }));
    const audit = (pr, action, decision, version) => L.audit({ tenant: pr.tenant, actor: pr.subject, action, decision, policyVersion: version, requestId: pr.requestId });
    r.get("/", (req, res) => send(res, () => {
        const pr = p(req);
        const full = { ...pr, scopes: new Set(MCP_SCOPES) };
        return {
            ...pay.account(full),
            connection: "owner",
            merchant: (() => {
                const m = L.merchant(pr.tenant);
                return m ? { asset: m.asset, success_url: m.successUrl, cancel_url: m.cancelUrl, key: "stored (not shown)" } : null;
            })(),
            agents: L.agents(pr.tenant).map((a) => ({
                agent_id: a.id,
                name: a.name,
                permissions: a.scopes,
                wallet_ids: a.wallets,
                per_tx: formatRaw(a.per_tx, 6),
                daily: formatRaw(a.daily, 6),
                delegated_sends: a.delegated,
                expires_at: new Date(a.expires_at).toISOString(),
                revoked: a.revoked_at !== null,
                paused: a.paused,
            })),
        };
    }));
    r.post("/wallets/watch", (req, res) => send(res, () => {
        const b = body(req);
        const w = L.addWallet({ tenant: p(req).tenant, address: address(String(b.address)), kind: "watch", label: label(b.label) });
        audit(p(req), "wallet_watch", "added");
        return { wallet_id: w.id, address: w.address, kind: w.kind };
    }));
    r.post("/wallets/link", (req, res) => send(res, () => {
        const b = body(req);
        const pr = p(req);
        const addr = address(String(b.address));
        const approver = b.approver === true;
        const expiresAt = L.now() + 10 * 60000;
        const id = L.createChallenge({ tenant: pr.tenant, address: addr, approver, message: "", expiresAt });
        const message = [
            "DalloPay MCP wallet connection",
            "Service: " + h.origin,
            "Account: " + accountTag(pr.tenant),
            "Wallet: " + addr,
            "Role: " + (approver ? "approver" : "sender"),
            "Label: " + label(b.label),
            "Challenge: " + id,
            "Expires: " + new Date(expiresAt).toISOString(),
            "Signing this message does not move funds.",
        ].join("\n");
        L.db.prepare("UPDATE link_challenges SET message=? WHERE id=?").run(message, id);
        audit(pr, "wallet_link", "challenge_created");
        return { challenge_id: id, link_url: h.origin + "/link/" + id, message, expires_at: new Date(expiresAt).toISOString() };
    }));
    r.post("/wallets/managed", (req, res) => send(res, () => {
        if (!h.managedWallets || !sealer)
            deny("MANAGED_WALLETS_DISABLED", "Server-managed wallets are not enabled on this server.");
        const pr = p(req);
        const key = generatePrivateKey();
        const acct = privateKeyToAccount(key);
        const id = "w_" + randomId(9);
        const w = L.addWallet({
            id,
            tenant: pr.tenant,
            address: acct.address,
            kind: "managed",
            label: label(body(req).label),
            sealedKey: sealer.seal(key, "managed:" + pr.tenant + ":" + id),
        });
        audit(pr, "wallet_managed", "created");
        return { wallet_id: w.id, address: w.address, kind: w.kind, testnet_only: true };
    }));
    r.delete("/wallets/:id", (req, res) => send(res, () => {
        if (!L.revokeWallet(p(req).tenant, String(req.params.id)))
            deny("NOT_FOUND", "Wallet not found.");
        audit(p(req), "wallet_remove", "removed");
        return { removed: true };
    }));
    r.put("/wallets/:id/policy", (req, res) => send(res, () => {
        const pr = p(req);
        const b = body(req);
        const w = L.walletById(pr.tenant, String(req.params.id));
        if (!w)
            deny("NOT_FOUND", "Wallet not found.");
        const list = (v) => (Array.isArray(v) ? v : []).slice(0, 50);
        const chosen = list(b.assets).filter(isAsset);
        if (!chosen.length)
            deny("INVALID_POLICY", "Choose at least one asset.");
        const mainnet = b.mainnet === true;
        if (w.kind === "managed" && (mainnet || chosen.some((a) => !assets[a].testnet)))
            deny("MANAGED_MAINNET_DISABLED", "Server-managed wallets are limited to testnet assets.");
        const perTx = units(String(b.per_tx));
        const daily = units(String(b.daily));
        if (perTx > daily)
            deny("INVALID_POLICY", "per_tx cannot exceed daily.");
        const next = L.setPolicy(pr.tenant, w.id, {
            perTx,
            daily,
            recipients: list(b.recipients).map((a) => address(String(a))),
            assets: chosen,
            allowMainnet: mainnet,
        });
        audit(pr, "policy_set", "updated", next.id + ":v" + next.policy_version);
        return { wallet_id: next.id, policy_version: next.id + ":v" + next.policy_version };
    }));
    r.post("/agents", (req, res) => send(res, () => {
        const pr = p(req);
        const b = body(req);
        const scopes = [...new Set((Array.isArray(b.permissions) ? b.permissions : []).map(String))];
        if (!scopes.length || scopes.some((s) => !MCP_SCOPES.includes(s)))
            deny("INVALID_PERMISSIONS", "Use permissions from: " + MCP_SCOPES.join(", "));
        const wallets = [...new Set((Array.isArray(b.wallet_ids) ? b.wallet_ids : []).map(String))];
        for (const id of wallets)
            if (!L.walletById(pr.tenant, id))
                deny("NOT_FOUND", "Wallet " + id + " is not in this account.");
        const days = Number(b.expires_in_days ?? 30);
        if (!Number.isInteger(days) || days < 1 || days > 90)
            deny("INVALID_EXPIRY", "expires_in_days must be 1-90.");
        const delegated = b.delegated_sends === true;
        if (delegated && !scopes.includes("payments:send"))
            deny("INVALID_PERMISSIONS", "delegated_sends needs payments:send.");
        const perTx = b.per_tx === undefined ? 0n : units(String(b.per_tx));
        const daily = b.daily === undefined ? 0n : units(String(b.daily));
        if (scopes.includes("payments:send") && (!perTx || !daily || !wallets.length))
            deny("INVALID_LIMITS", "Sending agents need per_tx, daily and wallet_ids.");
        const token = newAgentToken();
        const a = L.createAgent({
            tenant: pr.tenant,
            name: label(b.name) || "agent",
            tokenHash: sha256(token),
            scopes,
            wallets,
            perTx,
            daily,
            delegated,
            expiresAt: L.now() + days * DAY,
        });
        audit(pr, "agent_create", "created");
        return {
            agent_id: a.id,
            credential: token,
            shown_once: true,
            summary: {
                wallets: wallets.map((id) => L.walletById(pr.tenant, id).address),
                permissions: scopes,
                per_tx: formatRaw(perTx, 6),
                daily: formatRaw(daily, 6),
                delegated_sends: delegated,
                expires_at: new Date(a.expires_at).toISOString(),
            },
        };
    }));
    r.post("/agents/:id/revoke", (req, res) => send(res, () => {
        if (!L.revokeAgent(p(req).tenant, String(req.params.id)))
            deny("NOT_FOUND", "Agent not found.");
        audit(p(req), "agent_revoke", "revoked");
        return { revoked: true };
    }));
    r.post("/agents/:id/pause", (req, res) => send(res, () => {
        const paused = body(req).paused !== false;
        if (!L.pauseAgent(p(req).tenant, String(req.params.id), paused))
            deny("NOT_FOUND", "Agent not found.");
        audit(p(req), "agent_pause", paused ? "paused" : "resumed");
        return { paused };
    }));
    r.put("/sends", (req, res) => send(res, () => {
        const paused = body(req).paused !== false;
        L.setTenantPaused(p(req).tenant, paused);
        audit(p(req), "sends_pause", paused ? "paused" : "resumed");
        return { sends_paused: paused };
    }));
    r.put("/merchant", (req, res) => send(res, () => {
        if (!sealer)
            deny("SECRETS_DISABLED", "This server cannot store merchant keys.");
        const pr = p(req);
        const b = body(req);
        const key = str(b.api_key, /^[A-Za-z0-9_.:-]{16,200}$/, "INVALID_API_KEY");
        if (!isAsset(b.asset))
            deny("INVALID_ASSET", "Unknown asset.");
        const success = safeUrl(String(b.success_url)).href;
        const cancel = safeUrl(String(b.cancel_url)).href;
        L.setMerchant(pr.tenant, { sealedKey: sealer.seal(key, "merchant:" + pr.tenant), asset: b.asset, successUrl: success, cancelUrl: cancel });
        audit(pr, "merchant_set", "stored");
        return { merchant: { asset: b.asset, success_url: success, cancel_url: cancel, key: "stored (not shown)" } };
    }));
    r.delete("/merchant", (req, res) => send(res, () => {
        L.removeMerchant(p(req).tenant);
        audit(p(req), "merchant_remove", "removed");
        return { removed: true };
    }));
    r.get("/activity", (req, res) => send(res, () => ({ activity: L.activity(p(req).tenant) })));
    return r;
}
const label = (v) => (typeof v === "string" ? v.replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 40) : "");
/** Public wallet screens. Authority comes from the wallet signature or transaction, not from the URL. */
export function walletRouter(pay, h) {
    const r = express.Router();
    const L = pay.ledger;
    const sameOrigin = (req, res, next) => {
        const o = req.get("origin");
        if (o !== undefined && o !== h.origin) {
            res.sendStatus(403);
            return;
        }
        next();
    };
    const html = (res, body) => res.set("Content-Security-Policy", PAGE_CSP).type("html").send(body);
    r.get("/assets/wallet.js", (_q, res) => res.type("application/javascript").set("Cache-Control", "no-cache").send(WALLET_JS));
    r.get("/assets/wallet.css", (_q, res) => res.type("text/css").set("Cache-Control", "no-cache").send(WALLET_CSS));
    r.get("/link/:id", (req, res) => {
        const c = L.challenge(String(req.params.id));
        if (!c) {
            res.sendStatus(404);
            return;
        }
        html(res, linkPage({ ...c, used: c.used || c.expiresAt <= L.now() }));
    });
    r.post("/link/:id", sameOrigin, express.json({ limit: "4kb" }), (req, res) => send(res, async () => {
        const c = L.challenge(String(req.params.id));
        if (!c)
            deny("NOT_FOUND", "No such link request.");
        const signature = str(body(req).signature, /^0x[0-9a-fA-F]{130}$/, "INVALID_SIGNATURE");
        const ok = await verifyMessage({ address: c.address, message: c.message, signature }).catch(() => false);
        if (!ok)
            deny("INVALID_SIGNATURE", "The signature is not from this wallet.");
        if (!L.useChallenge(c.id))
            deny("LINK_EXPIRED", "This link request expired or was used.");
        const label = /Label: (.*)/.exec(c.message)?.[1] || "";
        const w = L.addWallet({ tenant: c.tenant, address: c.address, kind: "external", label, approver: c.approver });
        L.audit({ tenant: c.tenant, actor: "wallet:" + c.address.slice(0, 10), action: "wallet_link", decision: "linked" });
        return { wallet_id: w.id, address: w.address, kind: w.kind, approver: w.approver };
    }));
    r.get("/approvals/:id", (req, res) => {
        try {
            html(res, approvalPage(pay.approvalScreen(String(req.params.id))));
        }
        catch {
            res.sendStatus(404);
        }
    });
    r.post("/approvals/:id/approve", sameOrigin, express.json({ limit: "4kb" }), (req, res) => send(res, () => pay.approve(String(req.params.id), str(body(req).signature, /^0x[0-9a-fA-F]{130}$/, "INVALID_SIGNATURE"))));
    r.post("/approvals/:id/submitted", sameOrigin, express.json({ limit: "4kb" }), (req, res) => send(res, () => pay.submittedExternally(String(req.params.id), str(body(req).transaction_hash, /^0x[0-9a-fA-F]{64}$/, "INVALID_HASH").toLowerCase())));
    return r;
}
