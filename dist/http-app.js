import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { makeServer } from "./server.js";
const digest = (s) => createHash("sha256").update(s).digest();
export function httpApp(pay, key, origin) {
    if (!key || key.trim() !== key || /\s/.test(key) || key.length < 32)
        throw Error("Set MCP_API_KEY to at least 32 non-whitespace characters.");
    const secret = digest("Bearer " + key);
    const app = express();
    app.disable("x-powered-by");
    app.get("/healthz", (_req, res) => {
        res.json({ ok: true });
    });
    app.use("/mcp", (req, res, next) => {
        res.set("Cache-Control", "no-store");
        if (!timingSafeEqual(digest(req.get("authorization") || ""), secret)) {
            res
                .set("WWW-Authenticate", 'Bearer realm="dallopay-mcp"')
                .sendStatus(401);
            return;
        }
        if (req.get("origin") !== undefined &&
            (!origin || req.get("origin") !== origin)) {
            res.sendStatus(403);
            return;
        }
        next();
    });
    app.post("/mcp", express.json({ limit: "64kb" }), async (req, res) => {
        const server = makeServer(pay);
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
        });
        res.on("close", () => {
            void server.close().catch(() => { });
        });
        try {
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        }
        catch {
            if (!res.headersSent)
                res.status(500).json({ error: "MCP request failed" });
            else
                res.end();
        }
    });
    app.all("/mcp", (_req, res) => {
        res.set("Allow", "POST").sendStatus(405);
    });
    app.use(((err, _req, res, _next) => {
        res
            .status(err?.status === 413 ? 413 : 400)
            .json({ error: "Invalid request" });
    }));
    return app;
}
