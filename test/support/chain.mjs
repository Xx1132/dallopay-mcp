// Local Anvil chain with a minimal ERC-20 at the tUSDT address (Base Sepolia, 84532).
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import solc from "solc";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import { assets } from "../../dist/config.js";

export const ASSET = "base-sepolia-tusdt";
export const TOKEN = assets[ASSET].contract;
const fixture = `pragma solidity ^0.8.20;
contract USD {
 mapping(address => uint) public balanceOf;
 event Transfer(address indexed from,address indexed to,uint value);
 function transfer(address to,uint value) external returns(bool) {
  require(balanceOf[msg.sender]>=value); balanceOf[msg.sender]-=value; balanceOf[to]+=value;
  emit Transfer(msg.sender,to,value);return true;
 }
}`;
let code;
function runtimeBytecode() {
  if (code) return code;
  const out = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: "Solidity",
        sources: { "T.sol": { content: fixture } },
        settings: { evmVersion: "shanghai", outputSelection: { "*": { "*": ["evm.deployedBytecode.object"] } } },
      }),
    ),
  );
  return (code = "0x" + out.contracts["T.sol"].USD.evm.deployedBytecode.object);
}
export async function freePort() {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}
export async function listen(server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
export async function startChain(t) {
  const port = await freePort();
  const url = "http://127.0.0.1:" + port;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const bin = import.meta.resolve(
    "@foundry-rs/anvil-" + process.platform + "-" + arch + "/bin/anvil" + (process.platform === "win32" ? ".exe" : ""),
  );
  const node = spawn(
    fileURLToPath(bin),
    ["--host", "127.0.0.1", "--port", String(port), "--chain-id", "84532", "--accounts", "0", "--slots-in-an-epoch", "1", "--quiet"],
    { stdio: "ignore" },
  );
  t.after(async () => {
    if (node.exitCode === null && !node.signalCode) {
      const done = once(node, "exit");
      node.kill();
      await done;
    }
  });
  async function rpc(method, params = []) {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = await r.json();
    if (body.error) throw Error(body.error.message);
    return body.result;
  }
  for (let i = 0; ; i++) {
    try {
      await rpc("eth_chainId");
      break;
    } catch (err) {
      if (i === 150) throw err;
      await delay(30);
    }
  }
  await rpc("anvil_setCode", [TOKEN, runtimeBytecode()]);
  return {
    url,
    rpc,
    async fund(addr, tokens = 0n, eth = 10n ** 19n) {
      await rpc("anvil_setBalance", [addr, toHex(eth)]);
      const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [addr, 0n]));
      await rpc("anvil_setStorageAt", [TOKEN, slot, toHex(tokens, { size: 32 })]);
    },
    nonce: (addr) => rpc("eth_getTransactionCount", [addr, "latest"]).then(Number),
    mine: (n = 0x50) => rpc("anvil_mine", ["0x" + n.toString(16)]),
  };
}
