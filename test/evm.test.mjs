import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import solc from "solc";
import { Attribution } from "ox/erc8021";
import {
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseTransaction,
  toHex,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig, assets } from "../dist/config.js";
import { Payments } from "../dist/engine.js";
import { Ledger } from "../dist/ledger.js";
import { httpApp } from "../dist/http-app.js";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function close(server) {
  await new Promise((r) => server.close(r));
}
const names = [
  "create_payment_link",
  "get_balance",
  "get_payment_receipt",
  "get_supported_chains_and_tokens",
  "send_payment",
];
const builderCode = "bc_khfhbxfb";
const fixture = `pragma solidity ^0.8.20;
contract USD {
 mapping(address => uint) public balanceOf;
 event Transfer(address indexed from,address indexed to,uint value);
 function transfer(address to,uint value) external returns(bool) {
  require(balanceOf[msg.sender]>=value); balanceOf[msg.sender]-=value; balanceOf[to]+=value;
  emit Transfer(msg.sender,to,value);return true;
 }
}`;
function runtimeBytecode() {
  const output = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: "Solidity",
        sources: { "Test.sol": { content: fixture } },
        settings: {
          evmVersion: "shanghai",
          outputSelection: { "*": { "*": ["evm.deployedBytecode.object"] } },
        },
      }),
    ),
  );
  return "0x" + output.contracts["Test.sol"].USD.evm.deployedBytecode.object;
}
const testNetwork = (asset, { chainId, contract, rpc: rpcVariable }) => test(
  `MCP end-to-end on a local EVM for ${asset} (chain ${chainId})`,
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "dallo-evm-"));
    const placeholder = createServer();
    const port = await listen(placeholder);
    await close(placeholder);
    const url = "http://127.0.0.1:" + port;
    const arch = process.arch === "x64" ? "amd64" : process.arch;
    const bin = import.meta.resolve(
      "@foundry-rs/anvil-" +
        process.platform +
        "-" +
        arch +
        "/bin/anvil" +
        (process.platform === "win32" ? ".exe" : ""),
    );
    const node = spawn(
      fileURLToPath(bin),
      [
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--chain-id",
        String(chainId),
        "--accounts",
        "0",
        "--slots-in-an-epoch",
        "1",
        "--quiet",
      ],
      { stdio: "ignore" },
    );
    t.after(async () => {
      if (node.exitCode === null && !node.signalCode) {
        const done = once(node, "exit");
        node.kill();
        await done;
      }
      rmSync(dir, { recursive: true, force: true });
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
    for (let i = 0; i < 100; i++) {
      try {
        await rpc("eth_chainId");
        break;
      } catch (err) {
        if (i === 99) throw err;
        await delay(30);
      }
    }
    const privateKey = generatePrivateKey(),
      sender = privateKeyToAccount(privateKey).address,
      recipient = privateKeyToAccount(generatePrivateKey()).address;
    await rpc("anvil_setCode", [contract, runtimeBytecode()]);
    await rpc("anvil_setBalance", [sender, toHex(10n ** 19n)]);
    const slot = keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "uint256" }],
        [sender, 0n],
      ),
    );
    await rpc("anvil_setStorageAt", [
      contract,
      slot,
      toHex(10_000_000n, { size: 32 }),
    ]);
    const key = randomBytes(32).toString("hex"),
      merchantKey = randomUUID(),
      reference = randomUUID();
    let payload, merchantHeaders, merchantOrigin;
    const merchant = createServer(async (req, res) => {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      payload = JSON.parse(Buffer.concat(chunks));
      merchantHeaders = req.headers;
      assert.equal(req.url, "/v1/payment-intents");
      assert.equal(req.method, "POST");
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          checkoutUrl: merchantOrigin + "/checkout/test-order",
        }),
      );
    });
    merchantOrigin = "http://127.0.0.1:" + (await listen(merchant));
    const env = {
      LEDGER_PATH: join(dir, "payments.sqlite"),
      [rpcVariable]: url,
      MERCHANT_ASSET: asset,
      NEXT_PUBLIC_BASE_BUILDER_CODE: builderCode,
      PRIVATE_KEY: privateKey,
      ALLOWED_RECIPIENTS: recipient,
      ENABLE_LIVE_SEND: "true",
      MAX_TX_AMOUNT_USD: "4",
      DAILY_LIMIT_USD: "5",
      DALLOPAY_API_KEY: merchantKey,
      DALLOPAY_ORIGIN: merchantOrigin,
      CHECKOUT_SUCCESS_URL: merchantOrigin + "/ok",
      CHECKOUT_CANCEL_URL: merchantOrigin + "/cancel",
    };
    const pay = new Payments(loadConfig(env), new Ledger(env.LEDGER_PATH));
    const http = httpApp(pay, key).listen(0, "127.0.0.1");
    await once(http, "listening");
    const endpoint = new URL(
      "http://127.0.0.1:" + http.address().port + "/mcp",
    );
    const client = () =>
      new Client({ name: "dallopay-integration", version: "0.1.0" });
    const local = client(),
      remote = client();
    try {
      await local.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [fileURLToPath(new URL("../dist/stdio.js", import.meta.url))],
          env,
        }),
      );
      await remote.connect(
        new StreamableHTTPClientTransport(endpoint, {
          requestInit: { headers: { Authorization: "Bearer " + key } },
        }),
      );
      async function call(c, name, args = {}) {
        const r = await c.callTool({ name, arguments: args });
        assert.ok(!r.isError, r.content[0].text);
        return JSON.parse(r.content[0].text);
      }
      await t.test(
        "both transports negotiate initialize and discover identical tools",
        async () => {
          for (const c of [local, remote])
            assert.deepEqual(
              (await c.listTools()).tools.map((x) => x.name).sort(),
              names,
            );
          const catalog = await call(remote, "get_supported_chains_and_tokens");
          assert.equal(
            catalog.find((x) => x.asset === asset).rpc_configured,
            true,
          );
        },
      );
      await t.test(
        "HTTP rejects missing and incorrect keys and untrusted origins",
        async () => {
          for (const method of ["POST", "GET", "DELETE"]) {
            assert.equal((await fetch(endpoint, { method })).status, 401);
            assert.equal(
              (
                await fetch(endpoint, {
                  method,
                  headers: { Authorization: "Bearer " + randomUUID() },
                })
              ).status,
              401,
            );
          }
          assert.equal(
            (
              await fetch(endpoint, {
                method: "POST",
                headers: {
                  Authorization: "Bearer " + key,
                  Origin: "https://other.invalid",
                },
              })
            ).status,
            403,
          );
        },
      );
      await t.test(
        "merchant payment intent uses bearer, raw units and idempotency reference",
        async () => {
          const r = await call(local, "create_payment_link", {
            asset,
            amount: "2.50",
            external_reference: reference,
          });
          assert.equal(r.checkout_url, merchantOrigin + "/checkout/test-order");
          assert.equal(merchantHeaders.authorization, "Bearer " + merchantKey);
          assert.equal(merchantHeaders["idempotency-key"], reference);
          assert.deepEqual(payload, {
            assetId: asset,
            amount: "2500000",
            externalReference: reference,
            successUrl: env.CHECKOUT_SUCCESS_URL,
            cancelUrl: env.CHECKOUT_CANCEL_URL,
          });
        },
      );
      const args = { asset, recipient, amount: "3.125001" };
      const transferData = encodeFunctionData({
        abi: erc20Abi,
        functionName: "transfer",
        args: [recipient, 3_125_001n],
      });
      const expectedInput =
        transferData + Attribution.toDataSuffix({ codes: [builderCode] }).slice(2);
      await t.test(
        "default dry_run executes eth_call, preserves nonce and balance",
        async (t) => {
          const before = await rpc("eth_getTransactionCount", [
            sender,
            "latest",
          ]);
          const fetchSpy = t.mock.method(globalThis, "fetch");
          assert.equal(
            (await call(remote, "send_payment", args)).status,
            "simulated",
          );
          const simulatedInputs = fetchSpy.mock.calls
            .filter(({ arguments: [target] }) => String(target) === new URL(url).href)
            .map(({ arguments: [, init] }) => JSON.parse(init.body))
            .filter(({ method }) => method === "eth_call")
            .map(({ params }) => params[0].data);
          assert.deepEqual(simulatedInputs, [expectedInput]);
          assert.equal(
            await rpc("eth_getTransactionCount", [sender, "latest"]),
            before,
          );
          assert.equal(
            (await call(remote, "get_balance", { asset })).amount,
            "10",
          );
        },
      );
      await t.test(
        "signed transfer, same-key retry across transports, receipt and daily budget",
        async () => {
          const full = {
            ...args,
            dry_run: false,
            idempotency_key: randomUUID(),
          };
          const sent = await call(remote, "send_payment", full);
          assert.equal(sent.status, "submitted");
          assert.deepEqual(await call(local, "send_payment", full), sent);
          const tx = await rpc("eth_getTransactionByHash", [sent.transaction_hash]);
          assert.equal(Number(tx.chainId), chainId);
          assert.equal(tx.to.toLowerCase(), contract.toLowerCase());
          assert.equal(tx.input, expectedInput);
          assert.equal(tx.input.slice(-32), "8021".repeat(8));
          assert.deepEqual(Attribution.fromData(tx.input).codes, [builderCode]);
          const terms = JSON.stringify([asset, sender, recipient, "3125001"]);
          const saved = pay.ledger.find(full.idempotency_key, terms);
          assert.equal(parseTransaction(saved.raw).data, tx.input);
          assert.equal(keccak256(saved.raw), sent.transaction_hash);
          assert.equal(
            (await call(local, "get_balance", { asset, address: recipient }))
              .amount,
            "3.125001",
          );
          assert.equal(
            await rpc("eth_getTransactionCount", [sender, "latest"]),
            "0x1",
          );
          await rpc("anvil_mine", ["0x50"]);
          const r = await call(local, "get_payment_receipt", {
            asset,
            transaction_hash: sent.transaction_hash,
          });
          assert.equal(r.status, "transfer_detected");
          assert.equal(r.finalized, true);
          assert.equal(r.matches_sent_payment, true);
          assert.equal(r.transfers[0].to, recipient);
          assert.equal(r.transfers[0].amount, args.amount);
          const rejected = await remote.callTool({
            name: "send_payment",
            arguments: { ...args, amount: "2" },
          });
          assert.equal(
            JSON.parse(rejected.content[0].text).code,
            "DAILY_LIMIT_USD",
          );
          const missing = await call(remote, "get_payment_receipt", {
            asset,
            transaction_hash: "0x" + randomBytes(32).toString("hex"),
          });
          assert.equal(missing.status, "not_found");
        },
      );
    } finally {
      await local.close();
      await remote.close();
      await close(http);
      await close(merchant);
      pay.ledger.close();
    }
  },
);
for (const [asset, network] of Object.entries(assets)) testNetwork(asset, network);
