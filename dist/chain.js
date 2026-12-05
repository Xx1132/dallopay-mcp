import { createPublicClient, createWalletClient, defineChain, http, erc20Abi, encodeFunctionData, decodeEventLog, formatEther, keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError, } from "viem";
import { assets, deny } from "./config.js";
import { hasTransfer } from "./transfer-evidence.js";
import { formatRaw } from "./money.js";
// Token-address and Transfer evidence checks from the Celo corridor's transferEvidence.ts.
export function transfers(logs, contract) {
    return logs.flatMap((log) => {
        if (log.address.toLowerCase() !== contract.toLowerCase() ||
            log.topics.length !== 3 ||
            !/^0x[0-9a-f]{64}$/i.test(log.data))
            return [];
        try {
            const { args } = decodeEventLog({
                abi: erc20Abi,
                eventName: "Transfer",
                topics: log.topics,
                data: log.data,
            });
            return [
                {
                    from: args.from,
                    to: args.to,
                    amount: formatRaw(args.value, 6),
                    raw_amount: args.value.toString(),
                },
            ];
        }
        catch {
            return [];
        }
    });
}
export const transferData = (to, amount) => encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [to, amount],
});
export function connectChain(config, id) {
    const asset = assets[id];
    const url = config.rpc.get(id);
    if (!url)
        return deny("RPC_NOT_CONFIGURED", "No RPC is configured for this asset.");
    const chain = defineChain({
        id: asset.chainId,
        name: asset.chain,
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [url] } },
    });
    const transport = http(url, { timeout: 10000, retryCount: 0 });
    const client = createPublicClient({ chain, transport });
    return {
        async verify() {
            if ((await client.getChainId()) !== asset.chainId)
                deny("WRONG_CHAIN", "RPC chain ID does not match the selected asset.");
        },
        async balance(owner) {
            return client.readContract({
                address: asset.contract,
                abi: erc20Abi,
                functionName: "balanceOf",
                args: [owner],
            });
        },
        async simulate(from, to, amount) {
            const { result } = await client.simulateContract({
                account: from,
                address: asset.contract,
                abi: erc20Abi,
                functionName: "transfer",
                args: [to, amount],
            });
            if (result !== true)
                deny("SIMULATION_REJECTED", "Token transfer simulation returned false.");
        },
        /** Upper-bound network fee in native ETH; the token amount is unaffected. */
        async estimateFee(from, to, amount) {
            const [gas, fees] = await Promise.all([
                client.estimateContractGas({
                    account: from,
                    address: asset.contract,
                    abi: erc20Abi,
                    functionName: "transfer",
                    args: [to, amount],
                }),
                client.estimateFeesPerGas(),
            ]);
            const perGas = fees.maxFeePerGas ?? fees.gasPrice ?? 0n;
            return {
                gas: gas.toString(),
                max_fee_per_gas_wei: perGas.toString(),
                max_fee_eth: formatEther(gas * perGas),
            };
        },
        async pendingNonce(owner) {
            return client.getTransactionCount({ address: owner, blockTag: "pending" });
        },
        async finalizedNonce(owner) {
            return client.getTransactionCount({
                address: owner,
                blockTag: "finalized",
            });
        },
        /** Signs an ERC-20 transfer at a nonce the ledger already reserved. */
        async sign(account, to, amount, nonce) {
            const wallet = createWalletClient({ chain, transport, account });
            const request = await wallet.prepareTransactionRequest({
                to: asset.contract,
                data: transferData(to, amount),
                value: 0n,
                nonce,
            });
            if (request.nonce !== nonce)
                deny("NONCE_MISMATCH", "Nonce changed.");
            const raw = await wallet.signTransaction(request);
            return { nonce, raw, hash: keccak256(raw) };
        },
        async broadcast(raw) {
            return client.sendRawTransaction({ serializedTransaction: raw });
        },
        /** A visible transaction (pending or mined), or undefined. */
        async transaction(hash) {
            try {
                const t = await client.getTransaction({ hash });
                return { from: t.from, to: t.to, input: t.input, nonce: t.nonce };
            }
            catch (e) {
                if (e instanceof TransactionNotFoundError)
                    return undefined;
                throw e;
            }
        },
        async receipt(hash, expected) {
            try {
                const receipt = await client.getTransactionReceipt({ hash });
                const block = await client.getBlock({
                    blockNumber: receipt.blockNumber,
                });
                // The receipt's block was replaced: the transaction is not settled here.
                if (block.hash !== receipt.blockHash)
                    return { status: "pending" };
                const latestFinal = await client.getBlock({ blockTag: "finalized" });
                const finalized = latestFinal.number >= receipt.blockNumber;
                const events = transfers(receipt.logs, asset.contract);
                const matches = expected &&
                    hasTransfer(receipt.logs, asset.contract, expected.sender, expected.recipient, expected.amount);
                const success = receipt.status === "success";
                return {
                    status: success
                        ? events.length
                            ? "transfer_detected"
                            : "no_token_transfer"
                        : "reverted",
                    matches_sent_payment: matches,
                    finalized,
                    block_number: receipt.blockNumber.toString(),
                    block_hash: block.hash,
                    block_time: new Date(Number(block.timestamp) * 1000).toISOString(),
                    transfers: events,
                };
            }
            catch (error) {
                if (!(error instanceof TransactionReceiptNotFoundError))
                    throw error;
                try {
                    await client.getTransaction({ hash });
                    return { status: "pending" };
                }
                catch (e) {
                    if (e instanceof TransactionNotFoundError)
                        return { status: "not_found" };
                    throw e;
                }
            }
        },
    };
}
