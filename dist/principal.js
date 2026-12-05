import { deny } from "./config.js";
/** Scopes a token for the /mcp resource may carry. */
export const MCP_SCOPES = [
    "balance:read",
    "payments:simulate",
    "payments:send",
    "invoices:create",
];
/** The /account resource: wallets, agents, limits and merchant keys. Never usable on /mcp. */
export const ACCOUNT_SCOPE = "account:manage";
export const OPERATOR_TENANT = "operator";
export function operatorPrincipal(requestId = "local") {
    return {
        kind: "operator",
        tenant: OPERATOR_TENANT,
        subject: "operator",
        scopes: new Set(MCP_SCOPES),
        delegated: true,
        requestId,
    };
}
export function requireScope(p, scope) {
    if (!p.scopes.has(scope))
        deny("INSUFFICIENT_SCOPE", "This connection lacks the " + scope + " permission.", {
            required: scope,
        });
}
/** Scope needed by a tool call, or undefined when any authenticated caller may call it. */
export function toolScope(name, args) {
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
