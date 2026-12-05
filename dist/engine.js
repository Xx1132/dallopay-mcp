import { recoverTypedDataAddress, } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { assets, assetIds, address, deny, units, PaymentError, } from "./config.js";
import { connectChain, transferData } from "./chain.js";
import { checkTransfer } from "./policy.js";
import { createLink } from "./merchant.js";
import { formatRaw } from "./money.js";
import { sha256 } from "./secrets.js";
import { OPERATOR_TENANT, operatorPrincipal, requireScope, } from "./principal.js";
const SIGNING = {
    operator: "server_operator_key",
    managed: "server_managed_key",
    external: "your_wallet",
    watch: "none",
};
/** Display tag for a tenant; never the identity provider's subject itself. */
export const accountTag = (tenant) => tenant === OPERATOR_TENANT ? "operator" : "acct_" + sha256(tenant).slice(0, 16);
export function approvalTypedData(req, service) {
    return {
        domain: { name: "DalloPay MCP", version: "1" },
        types: {
            PaymentApproval: [
                { name: "request", type: "string" },
                { name: "account", type: "string" },
                { name: "service", type: "string" },
                { name: "chainId", type: "uint256" },
                { name: "token", type: "address" },
                { name: "from", type: "address" },
                { name: "to", type: "address" },
                { name: "amount", type: "uint256" },
                { name: "expires", type: "uint256" },
            ],
        },
        primaryType: "PaymentApproval",
        message: {
            request: req.id,
            account: accountTag(req.tenant),
            service,
            chainId: BigInt(req.chain),
            token: req.token,
            from: req.sender,
            to: req.recipient,
            amount: req.amount,
            expires: BigInt(Math.floor(req.expires_at / 1000)),
        },
    };
}
export class Payments {
    config;
    ledger;
    connect;
    options;
    constructor(config, ledger, connect = connectChain, options = {}) {
        this.config = config;
        this.ledger = ledger;
        this.connect = connect;
        this.options = options;
    }
    // ---------- wallets and policy ----------
    operatorWallet() {
        const c = this.config;
        if (!c.wallet)
            return undefined;
        const recipients = [...c.allow].map((a) => a.toLowerCase()).sort();
        return {
            id: "operator",
            tenant: OPERATOR_TENANT,
            address: c.wallet,
            kind: "operator",
            label: "Operator wallet (environment)",
            approver: false,
            policy: {
                version: "env:" +
                    sha256(JSON.stringify([c.max.toString(), c.daily.toString(), recipients])).slice(0, 12),
                perTx: c.max,
                daily: c.daily,
                recipients: new Set(recipients),
                assets: new Set(assetIds),
                allowMainnet: true,
            },
        };
    }
    view(w) {
        return {
            id: w.id,
            tenant: w.tenant,
            address: w.address,
            kind: w.kind,
            label: w.label,
            approver: w.approver,
            sealedKey: w.sealed_key,
            policy: {
                version: w.id + ":v" + w.policy_version,
                perTx: w.per_tx,
                daily: w.daily,
                recipients: new Set(w.recipients.map((a) => a.toLowerCase())),
                assets: new Set(w.assets),
                allowMainnet: w.allow_mainnet,
            },
        };
    }
    wallets(p) {
        const all = p.tenant === OPERATOR_TENANT
            ? [this.operatorWallet()].filter((w) => !!w)
            : this.ledger.wallets(p.tenant).map((w) => this.view(w));
        return p.wallets ? all.filter((w) => p.wallets.has(w.id)) : all;
    }
    pick(p, id) {
        const ws = this.wallets(p);
        if (id) {
            const w = ws.find((x) => x.id === id);
            if (!w)
                deny("WALLET_NOT_FOUND", "No such wallet on this connection.");
            return w;
        }
        const w = ws.find((x) => x.kind !== "watch" && !x.approver) ||
            ws.find((x) => x.kind !== "watch") ||
            ws[0];
        if (!w)
            return deny("NO_WALLET", p.tenant === OPERATOR_TENANT
                ? "Configure a wallet to simulate or send."
                : "Connect a wallet to the account first.");
        return w;
    }
    signer(w) {
        if (w.kind === "operator") {
            if (!this.config.account)
                deny("NO_SIGNER", "No signing wallet configured.");
            return this.config.account;
        }
        if (w.kind !== "managed" || !w.sealedKey || !this.options.sealer)
            return deny("WALLET_NOT_SIGNABLE", "The server holds no key for this wallet.");
        const key = this.options.sealer.open(w.sealedKey, "managed:" + w.tenant + ":" + w.id);
        const account = privateKeyToAccount(key);
        if (account.address !== w.address)
            deny("SECRET_UNAVAILABLE", "Stored key does not match the wallet.");
        return account;
    }
    gates(p) {
        if (!this.config.live)
            deny("LIVE_DISABLED", "Live sending is disabled.");
        if (this.config.sendsPaused)
            deny("SENDS_PAUSED", "Live sending is paused on this server.");
        if (this.ledger.tenantPaused(p.tenant))
            deny("SENDS_PAUSED", "Live sending is paused for this account.");
        if (p.agentPaused)
            deny("AGENT_PAUSED", "This agent's sending is paused.");
    }
    // ---------- read tools ----------
    list(p = operatorPrincipal()) {
        const wallets = this.wallets(p);
        const merchant = p.tenant === OPERATOR_TENANT
            ? this.config.merchantKey && this.config.successUrl && this.config.cancelUrl
                ? this.config.merchantAsset
                : undefined
            : this.ledger.merchant(p.tenant)?.asset;
        return assetIds.map((asset) => {
            const a = assets[asset];
            const rpc = this.config.rpc.has(asset);
            const senders = wallets.filter((w) => w.kind !== "watch" &&
                w.policy.assets.has(asset) &&
                (a.testnet || w.policy.allowMainnet) &&
                (w.kind !== "managed" || a.testnet));
            return {
                asset,
                chain: a.chain,
                chain_id: a.chainId,
                token: a.token,
                contract: a.contract,
                decimals: 6,
                testnet: a.testnet,
                rpc_configured: rpc,
                live_send_enabled: rpc &&
                    this.config.live &&
                    !this.config.sendsPaused &&
                    p.scopes.has("payments:send") &&
                    senders.length > 0,
                merchant_checkout_enabled: asset === merchant && p.scopes.has("invoices:create"),
            };
        });
    }
    account(p) {
        return {
            account: accountTag(p.tenant),
            connection: p.kind,
            agent_id: p.agentId,
            permissions: [...p.scopes].sort(),
            sends_paused: this.config.sendsPaused || this.ledger.tenantPaused(p.tenant) || !!p.agentPaused,
            agent_limits: p.kind === "agent"
                ? {
                    per_tx: formatRaw(p.agentPerTx ?? 0n, 6),
                    daily: formatRaw(p.agentDaily ?? 0n, 6),
                    delegated_sends: p.delegated,
                }
                : undefined,
            wallets: this.wallets(p).map((w) => this.describe(w, p)),
        };
    }
    describe(w, p) {
        const used = this.ledger.usage("wallet", w.id);
        return {
            wallet_id: w.id,
            address: w.address,
            kind: w.kind,
            label: w.label,
            signing: SIGNING[w.kind],
            approver: w.approver,
            live_send: w.kind === "watch"
                ? "not_available"
                : p.kind === "operator" || (p.delegated && w.kind === "managed")
                    ? "delegated_within_limits"
                    : "per_payment_approval",
            policy: {
                version: w.policy.version,
                per_tx: formatRaw(w.policy.perTx, 6),
                daily: formatRaw(w.policy.daily, 6),
                daily_used_or_held: formatRaw(used.spent + used.reserved, 6),
                recipients: [...w.policy.recipients],
                assets: [...w.policy.assets],
                mainnet: w.policy.allowMainnet,
            },
        };
    }
    async balance(asset, owner, p = operatorPrincipal(), walletId) {
        requireScope(p, "balance:read");
        const wallet = owner ? address(owner) : this.pick(p, walletId).address;
        const chain = this.connect(this.config, asset);
        await chain.verify();
        const amount = await chain.balance(wallet);
        return {
            asset,
            address: wallet,
            amount: formatRaw(amount, 6),
            raw_amount: amount.toString(),
        };
    }
    // ---------- merchant ----------
    async link(asset, amount, reference, p = operatorPrincipal()) {
        requireScope(p, "invoices:create");
        const units6 = units(amount);
        let cred;
        if (p.tenant === OPERATOR_TENANT) {
            const c = this.config;
            if (c.merchantKey && c.successUrl && c.cancelUrl)
                cred = {
                    key: c.merchantKey,
                    origin: c.origin,
                    asset: c.merchantAsset,
                    successUrl: c.successUrl,
                    cancelUrl: c.cancelUrl,
                };
        }
        else {
            const m = this.ledger.merchant(p.tenant);
            if (m && this.options.sealer)
                cred = {
                    key: this.options.sealer.open(m.sealedKey, "merchant:" + p.tenant),
                    origin: this.config.origin,
                    asset: m.asset,
                    successUrl: m.successUrl,
                    cancelUrl: m.cancelUrl,
                };
        }
        if (!cred)
            deny("MERCHANT_NOT_CONFIGURED", "This account has no merchant credential. Ask the account owner to add one.");
        if (asset !== cred.asset)
            deny("MERCHANT_ASSET_MISMATCH", "Use the asset enabled for this merchant credential.");
        // Tenant-scoped idempotency: the same reference in another account is unrelated.
        const prior = this.ledger.merchantLink(p.tenant, reference);
        if (prior) {
            if (prior.asset !== asset || prior.amount !== units6)
                deny("IDEMPOTENCY_CONFLICT", "This reference already identifies a different link.");
            return {
                checkout_url: prior.checkoutUrl,
                external_reference: reference,
                asset,
                testnet: assets[asset].testnet,
                amount_units: units6.toString(),
            };
        }
        const link = await createLink(cred, asset, units6, reference);
        this.ledger.saveMerchantLink(p.tenant, {
            reference,
            asset,
            amount: units6,
            checkoutUrl: link.checkout_url,
            intentId: link.intent_id,
        });
        this.ledger.audit({
            tenant: p.tenant,
            actor: p.agentId || p.kind,
            action: "create_payment_link",
            decision: "created",
            requestId: p.requestId,
        });
        const { intent_id: _private, ...shown } = link;
        return shown;
    }
    // ---------- sends ----------
    async send(input, p = operatorPrincipal()) {
        const { asset, dry_run = true, idempotency_key: key } = input;
        requireScope(p, dry_run ? "payments:simulate" : "payments:send");
        const recipient = address(input.recipient);
        const amount = units(input.amount);
        const wallet = this.pick(p, input.wallet_id);
        checkTransfer(wallet.policy, asset, recipient, amount, p.agentPerTx);
        const agent = p.agentId && p.agentDaily !== undefined
            ? { id: p.agentId, daily: p.agentDaily }
            : undefined;
        if (!dry_run) {
            if (!key)
                deny("KEY_REQUIRED", "Supply a unique, stable idempotency key for a live payment.");
            const prior = this.ledger.findSend(p.tenant, key);
            if (prior) {
                same(prior, asset, wallet.address, recipient, amount);
                return this.resume(prior, wallet, p);
            }
            const request = this.ledger.requestByIdem(p.tenant, key);
            if (request) {
                same({ asset: request.asset, signer: request.sender, recipient: request.recipient, amount: request.amount }, asset, wallet.address, recipient, amount);
                return this.requestView(request);
            }
            this.gates(p);
            if (wallet.kind === "watch")
                deny("WALLET_NOT_SIGNABLE", "This wallet is read-only. Connect it with a signature or use another wallet.");
            if (wallet.kind === "managed" && !assets[asset].testnet)
                deny("MANAGED_MAINNET_DISABLED", "Server-managed wallets are limited to testnet assets.");
        }
        this.ledger.checkBudget(wallet.id, wallet.policy.daily, amount, agent);
        const chain = this.connect(this.config, asset);
        await chain.verify();
        await chain.simulate(wallet.address, recipient, amount);
        const approval = p.kind === "user" ||
            wallet.kind === "external" ||
            (p.kind === "agent" && !p.delegated);
        if (dry_run) {
            let fee = null, why;
            try {
                fee = await chain.estimateFee(wallet.address, recipient, amount);
            }
            catch {
                why = "The RPC could not estimate gas for this transfer right now.";
            }
            // What this connection may still send today: the wallet's daily limit,
            // and for an agent also its own sub-limit, whichever is lower.
            const used = this.ledger.usage("wallet", wallet.id);
            let left = wallet.policy.daily - used.spent - used.reserved;
            if (agent) {
                const mine = this.ledger.usage("agent", agent.id);
                const own = agent.daily - mine.spent - mine.reserved;
                if (own < left)
                    left = own;
            }
            return {
                asset,
                sender: wallet.address,
                recipient,
                amount: formatRaw(amount, 6),
                dry_run: true,
                status: "simulated",
                network: assets[asset].chain,
                chain_id: assets[asset].chainId,
                testnet: assets[asset].testnet,
                token: assets[asset].token,
                token_contract: assets[asset].contract,
                amount_units: amount.toString(),
                sender_wallet: { wallet_id: wallet.id, kind: wallet.kind, label: wallet.label },
                network_fee: fee,
                network_fee_unavailable: why,
                approval_required: approval,
                policy_version: wallet.policy.version,
                daily_remaining: formatRaw(left > 0n ? left : 0n, 6),
            };
        }
        if (approval)
            return this.requestApproval(p, wallet, asset, recipient, amount, key);
        return this.execute({
            tenant: p.tenant,
            agent: p.agentId ?? null,
            agentDaily: p.agentDaily,
            idem: key,
            asset,
            wallet,
            recipient,
            amount,
            chain,
        });
    }
    result(row, status = row.status) {
        return {
            asset: row.asset,
            sender: row.signer,
            recipient: row.recipient,
            amount: formatRaw(row.amount, 6),
            dry_run: false,
            status: status === "signed" ? "broadcast_unknown" : status,
            transaction_hash: row.hash,
            idempotency_key: row.idem,
        };
    }
    async execute(c) {
        const account = this.signer(c.wallet);
        const pending = await c.chain.pendingNonce(c.wallet.address);
        const row = this.ledger.reserve({
            tenant: c.tenant,
            agent: c.agent,
            idem: c.idem,
            asset: c.asset,
            wallet: c.wallet.id,
            signer: c.wallet.address,
            recipient: c.recipient,
            amount: c.amount,
            chain: assets[c.asset].chainId,
            pendingNonce: pending,
            policyVersion: c.wallet.policy.version,
            walletDaily: c.wallet.policy.daily,
            agentDaily: c.agentDaily,
            request: c.request,
        });
        this.ledger.audit({
            tenant: c.tenant,
            actor: c.agent || (c.tenant === OPERATOR_TENANT ? "operator" : "approval"),
            action: "send_payment",
            decision: "reserved",
            policyVersion: c.wallet.policy.version,
            requestId: c.request,
        });
        return this.drive(row, c.chain, account);
    }
    /** Retry path. Never signs a second transaction at a new nonce for the same key. */
    async resume(row, wallet, p) {
        if (row.status === "reserved" && !row.hash) {
            this.gates(p);
            return this.drive(row, this.connect(this.config, row.asset), this.signer(wallet));
        }
        if (row.status === "signed" && row.raw)
            return this.drive(row, this.connect(this.config, row.asset));
        return this.result(row);
    }
    async drive(row, chain, account) {
        if (row.status === "reserved" && !row.hash) {
            if (!account)
                return this.result(row);
            let signed;
            try {
                signed = await chain.sign(account, row.recipient, row.amount, row.nonce);
            }
            catch (e) {
                // An in-process key failed before producing bytes; nothing can be broadcast.
                this.ledger.discard(row.id);
                throw e;
            }
            this.ledger.signed(row.id, signed.hash.toLowerCase(), signed.raw);
            row = this.ledger.sendById(row.id);
        }
        if (row.status !== "signed" || !row.raw)
            return this.result(row);
        // A restart or lost response may repeat delivery of exactly the same signed bytes.
        try {
            if ((await chain.broadcast(row.raw)).toLowerCase() !== row.hash)
                return this.result(row, "broadcast_unknown");
        }
        catch {
            return this.result(row, "broadcast_unknown");
        }
        this.ledger.submitted(row.id);
        return this.result(row, "submitted");
    }
    // ---------- approvals ----------
    requestView(r) {
        const send = r.send ? this.ledger.sendById(r.send) : undefined;
        const expired = r.status === "awaiting_approval" && r.expires_at <= this.ledger.now();
        return {
            asset: r.asset,
            sender: r.sender,
            recipient: r.recipient,
            amount: formatRaw(r.amount, 6),
            dry_run: false,
            status: expired ? "expired" : r.status,
            request_id: r.id,
            approval_url: r.status === "awaiting_approval" && !expired && this.options.origin
                ? this.options.origin + "/approvals/" + r.id
                : undefined,
            expires_at: new Date(r.expires_at).toISOString(),
            transaction_hash: send?.hash ?? undefined,
            payment_status: send ? this.result(send).status : undefined,
            idempotency_key: r.idem,
        };
    }
    requestApproval(p, wallet, asset, recipient, amount, key) {
        if (!this.options.origin)
            deny("APPROVAL_UNAVAILABLE", "This server has no approval screen configured.");
        if (wallet.kind === "managed" && !this.approvers(p.tenant).length)
            deny("APPROVER_REQUIRED", "Link an approver wallet to the account before requesting payments.");
        const req = this.ledger.createRequest({
            tenant: p.tenant,
            agent: p.agentId ?? null,
            idem: key,
            asset,
            wallet: wallet.id,
            sender: wallet.address,
            recipient,
            amount,
            chain: assets[asset].chainId,
            token: assets[asset].contract,
            expires_at: this.ledger.now() + (this.options.approvalMinutes ?? 15) * 60000,
        });
        this.ledger.audit({
            tenant: p.tenant,
            actor: p.agentId || p.kind,
            action: "send_payment",
            decision: "approval_requested",
            policyVersion: wallet.policy.version,
            requestId: req.id,
        });
        return this.requestView(req);
    }
    approvers(tenant) {
        return this.ledger.wallets(tenant).filter((w) => w.approver && w.kind === "external");
    }
    getRequest(p, id) {
        requireScope(p, "payments:simulate");
        const r = this.ledger.requestById(id);
        // Another account's id looks exactly like a missing one.
        if (!r || r.tenant !== p.tenant)
            return deny("NOT_FOUND", "No such payment request.");
        return this.requestView(r);
    }
    /** What the approval screen shows and asks the wallet to sign or send. Identified by the unguessable id. */
    approvalScreen(id) {
        const r = this.ledger.requestById(id);
        if (!r)
            return deny("NOT_FOUND", "No such payment request.");
        const w = this.ledger.walletById(r.tenant, r.wallet);
        const view = this.requestView(r);
        return {
            request: view,
            network: assets[r.asset].chain,
            token: assets[r.asset].token,
            chain_id: r.chain,
            token_contract: r.token,
            wallet_kind: w?.kind ?? "revoked",
            approve_with: w?.kind === "external" ? "sender_wallet_transaction" : "approver_wallet_signature",
            typed_data: w?.kind === "managed" ? jsonSafe(approvalTypedData(r, this.options.origin)) : undefined,
            transaction: w?.kind === "external"
                ? {
                    from: r.sender,
                    to: r.token,
                    data: transferData(r.recipient, r.amount),
                    value: "0x0",
                    chainId: "0x" + r.chain.toString(16),
                }
                : undefined,
        };
    }
    async approvalContext(id) {
        const r = this.ledger.requestById(id);
        if (!r)
            return deny("NOT_FOUND", "No such payment request.");
        if (r.status !== "awaiting_approval")
            return { r, done: true };
        if (r.expires_at <= this.ledger.now()) {
            this.ledger.setRequest(r.id, "expired");
            deny("APPROVAL_EXPIRED", "This request expired. Ask the agent to create a new one.");
        }
        const row = this.ledger.walletById(r.tenant, r.wallet);
        if (!row)
            return deny("WALLET_REVOKED", "The sending wallet was disconnected.");
        const wallet = this.view(row);
        const agent = r.agent ? this.ledger.agentById(r.tenant, r.agent) : undefined;
        if (r.agent && (!agent || agent.revoked_at !== null || agent.expires_at <= this.ledger.now()))
            deny("AGENT_REVOKED", "The agent that asked for this payment is no longer authorized.");
        // The policy in force now applies, not the one at request time.
        checkTransfer(wallet.policy, r.asset, r.recipient, r.amount, agent?.per_tx);
        return { r, wallet, agent, done: false };
    }
    /** Approval of a server-signed payment by the account's approver wallet (EIP-712). */
    async approve(id, signature) {
        const ctx = await this.approvalContext(id);
        if (ctx.done)
            return this.requestView(ctx.r);
        const { r, wallet, agent } = ctx;
        if (wallet.kind !== "managed")
            deny("WRONG_APPROVAL", "This payment is sent by the wallet itself, not approved by signature.");
        let signer;
        try {
            signer = await recoverTypedDataAddress({
                ...approvalTypedData(r, this.options.origin),
                signature,
            });
        }
        catch {
            return deny("APPROVAL_SIGNATURE_INVALID", "The signature does not match these exact terms.");
        }
        if (!this.approvers(r.tenant).some((a) => a.address.toLowerCase() === signer.toLowerCase()))
            deny("APPROVAL_SIGNATURE_INVALID", "The signature does not come from an approver wallet of this account.");
        this.gates({ tenant: r.tenant, agentPaused: agent?.paused });
        this.ledger.checkBudget(wallet.id, wallet.policy.daily, r.amount, agent ? { id: agent.id, daily: agent.daily } : undefined);
        const chain = this.connect(this.config, r.asset);
        await chain.verify();
        await chain.simulate(wallet.address, r.recipient, r.amount);
        if (!this.ledger.takeRequest(r.id, "approved"))
            return this.requestView(this.ledger.requestById(r.id));
        this.ledger.audit({ tenant: r.tenant, actor: "approver:" + signer.slice(0, 10), action: "approve", decision: "approved", policyVersion: wallet.policy.version, requestId: r.id });
        try {
            const sent = await this.execute({
                tenant: r.tenant,
                agent: r.agent,
                agentDaily: agent?.daily,
                idem: r.idem,
                asset: r.asset,
                wallet,
                recipient: r.recipient,
                amount: r.amount,
                chain,
                request: r.id,
            });
            const row = this.ledger.findSend(r.tenant, r.idem);
            this.ledger.setRequest(r.id, "approved", row?.id);
            return { ...this.requestView(this.ledger.requestById(r.id)), payment_status: sent.status };
        }
        catch (e) {
            if (!this.ledger.findSend(r.tenant, r.idem))
                this.ledger.setRequest(r.id, "failed");
            throw e;
        }
    }
    /**
     * The sender's own wallet submitted the transaction. The server cannot stop an
     * external wallet; it records the payment only when the visible transaction is
     * exactly the approved transfer.
     */
    async submittedExternally(id, hash) {
        const ctx = await this.approvalContext(id);
        if (ctx.done)
            return this.requestView(ctx.r);
        const { r, wallet } = ctx;
        if (wallet.kind !== "external")
            deny("WRONG_APPROVAL", "This payment needs an approver signature.");
        const chain = this.connect(this.config, r.asset);
        await chain.verify();
        const t = await chain.transaction(hash);
        if (!t)
            deny("TX_NOT_VISIBLE", "The transaction is not visible yet. Try again in a few seconds.");
        if (t.from.toLowerCase() !== r.sender.toLowerCase() ||
            (t.to || "").toLowerCase() !== r.token.toLowerCase() ||
            t.input.toLowerCase() !== transferData(r.recipient, r.amount).toLowerCase())
            deny("TX_MISMATCH", "The transaction is not the approved transfer.");
        if (!this.ledger.takeRequest(r.id, "submitted"))
            return this.requestView(this.ledger.requestById(r.id));
        const row = this.ledger.reserve({
            tenant: r.tenant,
            agent: r.agent,
            idem: r.idem,
            asset: r.asset,
            wallet: wallet.id,
            signer: r.sender,
            recipient: r.recipient,
            amount: r.amount,
            chain: r.chain,
            pendingNonce: null,
            policyVersion: wallet.policy.version,
            // Already sent by the wallet: record it even when it exceeds the remaining budget.
            walletDaily: 2n ** 62n,
            request: r.id,
            externalHash: hash.toLowerCase(),
        });
        this.ledger.setRequest(r.id, "submitted", row.id);
        this.ledger.audit({ tenant: r.tenant, actor: "wallet:" + r.sender.slice(0, 10), action: "external_submit", decision: "recorded", policyVersion: wallet.policy.version, requestId: r.id });
        return this.requestView(this.ledger.requestById(r.id));
    }
    // ---------- receipts and reconciliation ----------
    async receipt(asset, hash, p = operatorPrincipal()) {
        requireScope(p, "balance:read");
        const chain = this.connect(this.config, asset);
        await chain.verify();
        const row = this.ledger.sendByHash(hash, assets[asset].chainId);
        const own = row && row.tenant === p.tenant ? row : undefined;
        const result = await chain.receipt(hash, own ? { sender: own.signer, recipient: own.recipient, amount: own.amount } : undefined);
        if (own)
            this.apply(own, hash, result);
        const shown = { asset, transaction_hash: hash, ...result };
        // Ledger facts are private to the paying account; others see only public chain data.
        if (!own)
            delete shown.matches_sent_payment;
        else {
            const fresh = this.ledger.sendById(own.id);
            shown.payment = {
                status: this.result(fresh).status,
                idempotency_key: fresh.idem,
                request_id: fresh.request ?? undefined,
            };
        }
        return shown;
    }
    apply(row, hash, result) {
        if (!("finalized" in result) || !result.finalized || !result.block_time)
            return false;
        const day = result.block_time.slice(0, 10);
        if (result.status === "reverted")
            this.ledger.resolve(row.id, "reverted", day, hash);
        else if (result.matches_sent_payment)
            this.ledger.resolve(row.id, "finalized", day, hash);
        else
            this.ledger.resolve(row.id, "mismatch", day, hash);
        return true;
    }
    /**
     * Settles open payments without any client: final receipts close them, signed
     * bytes that no node knows are re-delivered unchanged, and a nonce consumed by
     * an unknown transaction is held for review. Time alone never releases budget.
     */
    async reconcile() {
        const report = { checked: 0, settled: 0, rebroadcast: 0, review: 0, errors: 0 };
        for (const row of this.ledger.openSends()) {
            report.checked++;
            try {
                if (!(row.asset in assets) || !this.config.rpc.has(row.asset))
                    continue;
                const chain = this.connect(this.config, row.asset);
                await chain.verify();
                const expected = { sender: row.signer, recipient: row.recipient, amount: row.amount };
                let seen = false, done = false;
                for (const h of new Set([...(row.hash ? [row.hash] : []), ...this.ledger.attempts(row.id)])) {
                    const r = await chain.receipt(h, expected);
                    if (r.status === "not_found")
                        continue;
                    seen = true;
                    if (this.apply(row, h, r)) {
                        done = true;
                        report.settled++;
                        break;
                    }
                }
                if (done || seen)
                    continue;
                if (row.status === "signed" && row.raw) {
                    try {
                        await chain.broadcast(row.raw);
                        this.ledger.submitted(row.id);
                        report.rebroadcast++;
                        continue;
                    }
                    catch { }
                }
                if (row.nonce !== null && (await chain.finalizedNonce(row.signer)) > row.nonce) {
                    this.ledger.resolve(row.id, "needs_review", null);
                    this.ledger.audit({ tenant: row.tenant, actor: "reconciler", action: "reconcile", decision: "needs_review", policyVersion: row.policy_version });
                    report.review++;
                }
            }
            catch {
                report.errors++;
            }
        }
        return report;
    }
}
function same(a, asset, sender, recipient, amount) {
    if (a.asset !== asset ||
        a.signer.toLowerCase() !== sender.toLowerCase() ||
        a.recipient.toLowerCase() !== recipient.toLowerCase() ||
        a.amount !== amount)
        deny("IDEMPOTENCY_CONFLICT", "This key already identifies different payment terms.");
}
function jsonSafe(v) {
    return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
}
export { PaymentError };
