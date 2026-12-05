import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { makeServer } from "./server.js";
import type { Payments } from "./engine.js";
import type { HostedConfig } from "./config.js";
import {
  authenticate,
  challenge,
  introspector,
  Limiter,
  type Verifier,
} from "./auth.js";
import { ACCOUNT_SCOPE, MCP_SCOPES, toolScope, type Principal } from "./principal.js";
import { accountRouter, walletRouter } from "./account-api.js";
import { Sealer, log } from "./secrets.js";

type Options = {
  hosted?: HostedConfig;
  verify?: Verifier;
  legacyKey?: string;
  /** Accept the legacy key on /mcp itself (v0.1 behaviour). */
  legacyOnMcp?: boolean;
  allowedOrigins: string[];
  allowedHosts?: string[];
  limits?: { ip: number; account: number; concurrent: number };
};

function base(o: Options) {
  const app = express();
  app.disable("x-powered-by");
  if (o.hosted?.trustProxy) app.set("trust proxy", 1);
  app.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    next();
  });
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });
  // DNS rebinding: answer only for the configured host names.
  if (o.allowedHosts?.length)
    app.use((req, res, next) => {
      if (!o.allowedHosts!.includes(req.get("host") || "")) {
        res.sendStatus(421);
        return;
      }
      next();
    });
  return app;
}
function originCheck(allowed: string[]): express.RequestHandler {
  return (req, res, next) => {
    const origin = req.get("origin");
    if (origin !== undefined && !allowed.includes(origin)) {
      res.sendStatus(403);
      return;
    }
    next();
  };
}
/**
 * For a step-up capable OAuth client, a call that needs a permission the token
 * lacks gets HTTP 403 insufficient_scope instead of a tool error.
 */
function missingScope(p: Principal, body: unknown) {
  if (p.kind !== "user") return undefined;
  for (const m of Array.isArray(body) ? body : [body]) {
    if (m?.method !== "tools/call") continue;
    const s = toolScope(String(m.params?.name), m.params?.arguments);
    if (s && !p.scopes.has(s)) return s;
  }
  return undefined;
}

function mcpHandler(
  pay: Payments,
  resolve: (req: express.Request) => Promise<Principal | undefined>,
  limiter: Limiter,
  metadataUrl?: string,
) {
  return async (req: express.Request, res: express.Response) => {
    const p = await resolve(req);
    if (!p) return; // resolve answered
    const missing = missingScope(p, req.body);
    if (missing) {
      const scope = [...new Set([...p.scopes, missing])].join(" ");
      challenge(res, { ok: false, status: 403, error: "insufficient_scope", scope }, metadataUrl);
      return;
    }
    if (!limiter.allow("t:" + p.tenant) || !limiter.enter(p.tenant)) {
      res.status(429).set("Retry-After", "10").json({ error: "rate_limited" });
      return;
    }
    const server = makeServer(pay, p);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      limiter.leave(p.tenant);
      void server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: "MCP request failed" });
      else res.end();
    }
  };
}
function finish(app: express.Express) {
  app.use(((err, _req, res, _next) => {
    res.status(err?.status === 413 ? 413 : 400).json({ error: "Invalid request" });
  }) as express.ErrorRequestHandler);
  return app;
}

/**
 * v0.1 single-operator mode: one bearer key, the operator's own wallet and
 * policy. The key reaches operator data only; there is no other account here.
 */
export function httpApp(pay: Payments, key: string | undefined, origin?: string) {
  if (!key || key.trim() !== key || /\s/.test(key) || key.length < 32)
    throw Error("Set MCP_API_KEY to at least 32 non-whitespace characters.");
  const o: Options = { legacyKey: key, legacyOnMcp: true, allowedOrigins: origin ? [origin] : [] };
  const app = base(o);
  const limiter = new Limiter(600, 8);
  const resolve = async (req: express.Request, res: express.Response) => {
    const a = await authenticate(req, { resource: "", ledger: pay.ledger, legacyKey: key });
    if (!a.ok) {
      res.set("WWW-Authenticate", 'Bearer realm="dallopay-mcp"').sendStatus(401);
      return undefined;
    }
    return a.principal;
  };
  app.use("/mcp", originCheck(o.allowedOrigins));
  app.post("/mcp", express.json({ limit: "64kb" }), (req, res) =>
    mcpHandler(pay, (q) => resolve(q, res), limiter)(req, res),
  );
  app.all("/mcp", async (req, res) => {
    if (await resolve(req, res)) res.set("Allow", "POST").sendStatus(405);
  });
  return finish(app);
}

/**
 * Multi-account hosted mode (OAuth 2.1 resource server). /mcp accepts tokens
 * the configured authorization server issued for this exact resource, and
 * agent credentials an account owner issued. The legacy key, when kept, only
 * reaches the operator account and lives on /mcp/legacy.
 */
export function hostedApp(
  pay: Payments,
  h: HostedConfig,
  verify: Verifier = introspector(h),
  limits = { ip: 120, account: 240, concurrent: 4 },
) {
  const o: Options = { hosted: h, verify, allowedOrigins: h.allowedOrigins, allowedHosts: h.allowedHosts };
  const app = base(o);
  const ipLimit = new Limiter(limits.ip);
  const limiter = new Limiter(limits.account, limits.concurrent);
  const sealer = h.secretsKey ? new Sealer(h.secretsKey) : undefined;
  const mcpMeta = h.origin + "/.well-known/oauth-protected-resource/mcp";
  const accountMeta = h.origin + "/.well-known/oauth-protected-resource/account";
  const prm = (resource: string, scopes: readonly string[]) => ({
    resource,
    authorization_servers: [h.issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"],
    resource_name: "DalloPay MCP",
    resource_documentation: "https://github.com/Xx1132/dallopay-mcp#readme",
  });
  for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"])
    app.get(path, (_q, res) => {
      res.json(prm(h.resource, MCP_SCOPES));
    });
  app.get("/.well-known/oauth-protected-resource/account", (_q, res) => {
    res.json(prm(h.accountResource, [ACCOUNT_SCOPE]));
  });
  const ipGate: express.RequestHandler = (req, res, next) => {
    if (!ipLimit.allow("ip:" + (req.ip || "?"))) {
      res.status(429).set("Retry-After", "30").json({ error: "rate_limited" });
      return;
    }
    next();
  };
  const resolver =
    (resource: string, meta: string, legacyKey?: string, account = false) =>
    async (req: express.Request, res: express.Response) => {
      const a = await authenticate(req, {
        resource,
        issuer: h.issuer,
        verify,
        ledger: pay.ledger,
        legacyKey,
        account,
      });
      if (!a.ok) {
        log("auth_refused", { path: req.path, status: a.status, error: a.error });
        challenge(res, a, meta, account ? ACCOUNT_SCOPE : undefined);
        return undefined;
      }
      return a.principal;
    };
  const mcpResolve = resolver(h.resource, mcpMeta, h.legacyOnMcp ? h.legacyKey : undefined);
  app.use(["/mcp", "/account", "/approvals", "/link"], ipGate);
  app.use("/mcp", originCheck(h.allowedOrigins));
  if (h.legacyKey) {
    const legacy = resolver(h.resource, mcpMeta, h.legacyKey);
    const onlyOperator = async (req: express.Request, res: express.Response) => {
      const p = await legacy(req, res);
      if (p && p.kind !== "operator") {
        res.status(403).json({ error: "legacy_endpoint_is_operator_only" });
        return undefined;
      }
      return p;
    };
    app.post("/mcp/legacy", express.json({ limit: "64kb" }), (req, res) =>
      mcpHandler(pay, (q) => onlyOperator(q, res), limiter)(req, res),
    );
    app.all("/mcp/legacy", (_q, res) => {
      res.set("Allow", "POST").sendStatus(405);
    });
  }
  app.post("/mcp", express.json({ limit: "64kb" }), (req, res) =>
    mcpHandler(pay, (q) => mcpResolve(q, res), limiter, mcpMeta)(req, res),
  );
  app.all("/mcp", async (req, res) => {
    if (await mcpResolve(req, res)) res.set("Allow", "POST").sendStatus(405);
  });
  const accountResolve = resolver(h.accountResource, accountMeta, undefined, true);
  const accountAuth: express.RequestHandler = async (req, res, next) => {
    const p = await accountResolve(req, res);
    if (!p) return;
    if (p.kind !== "user" || !p.scopes.has(ACCOUNT_SCOPE)) {
      res.status(403).json({ error: "insufficient_scope" });
      return;
    }
    if (!limiter.allow("t:" + p.tenant)) {
      res.status(429).json({ error: "rate_limited" });
      return;
    }
    (req as any).principal = p;
    next();
  };
  app.use("/account", originCheck(h.allowedOrigins), accountRouter(pay, h, sealer, accountAuth));
  app.use(walletRouter(pay, h));
  return finish(app);
}
