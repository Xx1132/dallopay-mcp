import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { assets, PaymentError } from "./config.js";
import type { Payments } from "./engine.js";
import type { Hex } from "viem";

const asset = z.enum(
  Object.keys(assets) as [keyof typeof assets, ...(keyof typeof assets)[]],
);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const amount = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,6})?$/)
  .describe('Decimal token units, e.g. "1.25".');
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{15,63}$/);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

// The shared registration/error envelope is adapted from dallopay-concordium-agent/src/mcp.js.
async function reply(run: () => unknown) {
  try {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(await run()) }],
    };
  } catch (e) {
    const error =
      e instanceof PaymentError
        ? { code: e.code, message: e.message }
        : {
            code: "SERVICE_ERROR",
            message:
              "Service, RPC simulation or local ledger failed. Check server configuration, wallet funds and network availability.",
          };
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(error) }],
    };
  }
}
export function makeServer(pay: Payments) {
  const server = new McpServer({ name: "dallopay-mcp", version: "0.1.0" });
  server.registerTool(
    "get_supported_chains_and_tokens",
    {
      description:
        "List supported assets and the capabilities configured on this server.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => reply(() => pay.list()),
  );
  server.registerTool(
    "get_balance",
    {
      description:
        "Read ERC-20 balance for a supplied wallet or the configured signer.",
      inputSchema: { asset, address: address.optional() },
      annotations: { readOnlyHint: true },
    },
    (p) => reply(() => pay.balance(p.asset, p.address)),
  );
  server.registerTool(
    "create_payment_link",
    {
      description:
        "Create a DalloPay merchant checkout. Reuse the external reference on retries.",
      inputSchema: { asset, amount, external_reference: key },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    (p) => reply(() => pay.link(p.asset, p.amount, p.external_reference)),
  );
  server.registerTool(
    "send_payment",
    {
      description:
        "Simulate by default. Explicit dry_run=false signs and sends from the configured wallet. Live calls require a stable idempotency key. Poll the receipt for finality.",
      inputSchema: {
        asset,
        recipient: address,
        amount,
        dry_run: z.boolean().default(true),
        idempotency_key: key.optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    (p) => reply(() => pay.send(p)),
  );
  server.registerTool(
    "get_payment_receipt",
    {
      description:
        "Read transaction status, matched token Transfer events and chain finality. Updates finalized local reservations.",
      inputSchema: { asset, transaction_hash: hash },
    },
    (p) =>
      reply(() =>
        pay.receipt(p.asset, p.transaction_hash.toLowerCase() as Hex),
      ),
  );
  return server;
}
