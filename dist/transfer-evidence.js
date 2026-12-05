import { encodeEventTopics, erc20Abi, toHex } from "viem";
export function hasTransfer(logs, token, from, to, amount) {
    const topics = encodeEventTopics({
        abi: erc20Abi,
        eventName: "Transfer",
        args: { from, to },
    });
    const value = toHex(amount, { size: 32 });
    return logs.some((log) => log.address.toLowerCase() === token.toLowerCase() &&
        log.data.toLowerCase() === value &&
        log.topics.length === topics.length &&
        topics.every((topic, i) => topic === log.topics[i].toLowerCase()));
}
