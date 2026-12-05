// A small OAuth 2.1 authorization server for tests and local staging only.
// It enforces what the MCP authorization spec asks of a real one: PKCE S256,
// exact redirect URIs, RFC 8707 resource binding, short-lived opaque access
// tokens, rotating refresh tokens, RFC 7662 introspection and RFC 7009 revocation.
// The "login" query parameter stands in for a signed-in browser session.
import express from "express";
import { createHash, randomBytes } from "node:crypto";

const b64 = (b) => Buffer.from(b).toString("base64url");
const s256 = (v) => b64(createHash("sha256").update(v).digest());

export function devAuthorizationServer({ issuer, resources, clients, introspectionClient, accessTtl = 300 }) {
  const app = express();
  const codes = new Map();
  const access = new Map();
  const refresh = new Map();
  const scopes = ["balance:read", "payments:simulate", "payments:send", "invoices:create", "account:manage"];
  const log = { authorize: [], token: [], introspected: [] };
  app.disable("x-powered-by");
  app.use(express.urlencoded({ extended: false }));
  app.get(["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"], (_q, res) =>
    res.json({
      issuer,
      authorization_endpoint: issuer + "/authorize",
      token_endpoint: issuer + "/token",
      introspection_endpoint: issuer + "/introspect",
      revocation_endpoint: issuer + "/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: scopes,
      authorization_response_iss_parameter_supported: true,
    }),
  );
  const mint = (sub, clientId, scope, resource, family = b64(randomBytes(9))) => {
    const at = b64(randomBytes(32));
    const rt = b64(randomBytes(32));
    access.set(at, { sub, clientId, scope, resource, exp: Math.floor(Date.now() / 1000) + accessTtl });
    refresh.set(rt, { sub, clientId, scope, resource, family, used: false });
    return { access_token: at, token_type: "Bearer", expires_in: accessTtl, refresh_token: rt, scope };
  };
  app.get("/authorize", (req, res) => {
    const q = req.query;
    log.authorize.push({ ...q });
    const c = clients[q.client_id];
    if (!c || !c.redirect_uris.includes(q.redirect_uri)) return res.status(400).send("invalid client or redirect_uri");
    const back = new URL(q.redirect_uri);
    const fail = (error) => {
      back.searchParams.set("error", error);
      if (q.state) back.searchParams.set("state", q.state);
      back.searchParams.set("iss", issuer);
      res.redirect(302, back.href);
    };
    if (q.response_type !== "code") return fail("unsupported_response_type");
    if (q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge || "")) return fail("invalid_request");
    if (!resources.includes(q.resource)) return fail("invalid_target");
    const asked = String(q.scope || "").split(" ").filter(Boolean);
    if (asked.some((s) => !scopes.includes(s))) return fail("invalid_scope");
    if (!q.login) return res.status(401).send("sign in first");
    const code = b64(randomBytes(24));
    codes.set(code, {
      sub: String(q.login),
      clientId: q.client_id,
      redirect: q.redirect_uri,
      challenge: q.code_challenge,
      resource: q.resource,
      scope: (asked.length ? asked : ["balance:read", "payments:simulate"]).join(" "),
      exp: Date.now() + 60000,
    });
    back.searchParams.set("code", code);
    if (q.state) back.searchParams.set("state", q.state);
    back.searchParams.set("iss", issuer);
    res.redirect(302, back.href);
  });
  app.post("/token", (req, res) => {
    const b = req.body;
    log.token.push({ grant_type: b.grant_type, resource: b.resource, client_id: b.client_id });
    if (b.grant_type === "authorization_code") {
      const c = codes.get(b.code);
      codes.delete(b.code);
      if (
        !c ||
        c.exp < Date.now() ||
        c.clientId !== b.client_id ||
        c.redirect !== b.redirect_uri ||
        s256(b.code_verifier || "") !== c.challenge ||
        (b.resource !== undefined && b.resource !== c.resource)
      )
        return res.status(400).json({ error: "invalid_grant" });
      return res.json(mint(c.sub, c.clientId, c.scope, c.resource));
    }
    if (b.grant_type === "refresh_token") {
      const r = refresh.get(b.refresh_token);
      if (!r || r.clientId !== b.client_id) return res.status(400).json({ error: "invalid_grant" });
      if (r.used) {
        // Reuse of a rotated refresh token: revoke the whole family.
        for (const [k, v] of refresh) if (v.family === r.family) refresh.delete(k);
        for (const [k, v] of access) if (v.family === r.family) access.delete(k);
        return res.status(400).json({ error: "invalid_grant" });
      }
      if (b.resource !== undefined && b.resource !== r.resource) return res.status(400).json({ error: "invalid_target" });
      r.used = true;
      return res.json(mint(r.sub, r.clientId, r.scope, r.resource, r.family));
    }
    res.status(400).json({ error: "unsupported_grant_type" });
  });
  const basic = (req) => {
    const m = /^Basic (.+)$/.exec(req.get("authorization") || "");
    if (!m) return false;
    const [id, secret] = Buffer.from(m[1], "base64").toString().split(":").map(decodeURIComponent);
    return id === introspectionClient.id && secret === introspectionClient.secret;
  };
  app.post("/introspect", (req, res) => {
    if (!basic(req)) return res.status(401).json({ error: "invalid_client" });
    log.introspected.push(String(req.body.token));
    const t = access.get(req.body.token);
    if (!t || t.exp * 1000 <= Date.now()) return res.json({ active: false });
    res.json({ active: true, iss: issuer, sub: t.sub, client_id: t.clientId, scope: t.scope, exp: t.exp, aud: t.resource, token_type: "Bearer" });
  });
  app.post("/revoke", (req, res) => {
    access.delete(req.body.token);
    refresh.delete(req.body.token);
    res.sendStatus(200);
  });
  return {
    app,
    log,
    /** Direct issuance for tests that are not about the browser flow. */
    issue(sub, scope, resource, ttl = accessTtl, clientId = "test-client") {
      const at = b64(randomBytes(32));
      access.set(at, { sub, clientId, scope, resource, exp: Math.floor(Date.now() / 1000) + ttl });
      return at;
    },
    revoke(token) {
      access.delete(token);
    },
  };
}
