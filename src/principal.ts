import { deny } from "./config.js";

/** Scopes a token for the /mcp resource may carry. */
export const MCP_SCOPES = [
  "balance:read",
  "payments:simulate",
  "payments:send",
  "invoices:create",
] as const;
export type Scope = (typeof MCP_SCOPES)[number];
/** The /account resource: wallets, agents, limits and merchant keys. Never usable on /mcp. */
export const ACCOUNT_SCOPE = "account:manage";

export type Principal = {
  /** operator: the v0.1 single owner (local stdio or legacy key). user: OAuth. agent: issued credential. */
  kind: "operator" | "user" | "agent";
  tenant: string;
  /** Opaque, display-safe identifier of the human or agent. */
  subject: string;
  clientId?: string;
  agentId?: string;
  scopes: ReadonlySet<string>;
  /** Agent credential that may send from managed wallets without a per-payment approval. */
  delegated: boolean;
  /** Wallet ids an agent credential is limited to. Undefined: every tenant wallet. */
  wallets?: ReadonlySet<string>;
  agentPerTx?: bigint;
  agentDaily?: bigint;
  agentPaused?: boolean;
  requestId: string;
};

export const OPERATOR_TENANT = "operator";
export function operatorPrincipal(requestId = "local"): Principal {
  return {
    kind: "operator",
    tenant: OPERATOR_TENANT,
    subject: "operator",
    scopes: new Set(MCP_SCOPES),
    delegated: true,
    requestId,
  };
}
export function requireScope(p: Principal, scope: Scope) {
  if (!p.scopes.has(scope))
    deny("INSUFFICIENT_SCOPE", "This connection lacks the " + scope + " permission.", {
      required: scope,
    });
}
/** Scope needed by a tool call, or undefined when any authenticated caller may call it. */
export function toolScope(
  name: string,
  args: Record<string, unknown> | undefined,
): Scope | undefined {
  switch (name) {
    case "get_balance":
    case "get_payment_receipt":
      return "balance:read";
    case "create_payment_link":
      return "invoices:create";
    case "send_payment":
      return args?.dry_run === false ? "payments:send" : "payments:simulate";
    case "get_payment_request":
      return "payments:simulate";
    default:
      return undefined;
  }
}
