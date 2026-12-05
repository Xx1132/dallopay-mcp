import { assets, address, deny, units, } from "./config.js";
import { connectChain } from "./chain.js";
import { checkTransfer } from "./policy.js";
import { createLink } from "./merchant.js";
import { formatRaw } from "./money.js";
export class Payments {
    config;
    ledger;
    connect;
    constructor(config, ledger, connect = connectChain) {
        this.config = config;
        this.ledger = ledger;
        this.connect = connect;
    }
    list() {
        return Object.entries(assets).map(([key, a]) => {
            const asset = key;
            const rpc = this.config.rpc.has(asset);
            return {
                asset,
                chain: a.chain,
                chain_id: a.chainId,
                token: a.token,
                contract: a.contract,
                decimals: 6,
                testnet: a.testnet,
                rpc_configured: rpc,
                live_send_enabled: rpc && this.config.live,
                merchant_checkout_enabled: asset === this.config.merchantAsset &&
                    Boolean(this.config.merchantKey &&
                        this.config.successUrl &&
                        this.config.cancelUrl),
            };
        });
    }
    async balance(asset, owner) {
        const wallet = owner ? address(owner) : this.config.wallet;
        if (!wallet)
            return deny("NO_WALLET", "Specify an address or configure a wallet.");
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
    link(asset, amount, reference) {
        return createLink(this.config, asset, units(amount), reference);
    }
    async send(input) {
        const { asset, dry_run = true, idempotency_key: id } = input;
        const recipient = address(input.recipient);
        const amount = units(input.amount);
        checkTransfer(this.config, recipient, amount);
        const sender = this.config.wallet;
        if (!sender)
            return deny("NO_WALLET", "Configure a wallet to simulate or send.");
        if (!dry_run && !this.config.live)
            deny("LIVE_DISABLED", "Live sending is disabled.");
        if (!dry_run && !id)
            deny("KEY_REQUIRED", "Supply a unique, stable idempotency key for a live payment.");
        const terms = JSON.stringify([asset, sender, recipient, amount.toString()]);
        const previous = !dry_run && id ? this.ledger.find(id, terms) : undefined;
        const result = (entry, status = entry.status) => ({
            asset,
            sender,
            recipient,
            amount: formatRaw(amount, 6),
            dry_run: false,
            status,
            transaction_hash: entry.hash,
            idempotency_key: id,
        });
        if (previous && previous.status !== "reserved")
            return result(previous);
        this.ledger.check(amount, this.config.daily, previous ? id : undefined);
        const chain = this.connect(this.config, asset);
        await chain.verify();
        let entry = previous;
        if (!entry) {
            await chain.simulate(sender, recipient, amount);
            if (dry_run)
                return {
                    asset,
                    sender,
                    recipient,
                    amount: formatRaw(amount, 6),
                    dry_run: true,
                    status: "simulated",
                };
            const prepared = await chain.sign(recipient, amount);
            entry = this.ledger.reserve({
                ...prepared,
                id: id,
                terms,
                signer: sender,
                chain: assets[asset].chainId,
                amount,
            }, this.config.daily);
        }
        if (entry.status !== "reserved" || !entry.raw)
            return result(entry);
        // A restart or lost response may repeat delivery of exactly the same signed bytes.
        // Never sign a second transaction for a reserved payment.
        try {
            if ((await chain.broadcast(entry.raw)) !== entry.hash)
                return result(entry, "broadcast_unknown");
        }
        catch {
            return result(entry, "broadcast_unknown");
        }
        this.ledger.submitted(entry.hash);
        return result(entry, "submitted");
    }
    async receipt(asset, hash) {
        const chain = this.connect(this.config, asset);
        await chain.verify();
        const expected = this.ledger.expected(hash, assets[asset].chainId);
        const result = await chain.receipt(hash, expected);
        if (expected && "block_time" in result && result.finalized && result.block_time)
            this.ledger.settle(hash, result.status !== "reverted", result.block_time.slice(0, 10));
        return { asset, transaction_hash: hash, ...result };
    }
}
