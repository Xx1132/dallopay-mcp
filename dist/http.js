#!/usr/bin/env node
import { openRuntime } from "./runtime.js";
import { httpApp, hostedApp } from "./http-app.js";
import { log } from "./secrets.js";
try {
    const { pay, hosted } = openRuntime();
    const port = Number(process.env.PORT || "3000");
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw Error();
    if (hosted && process.env.MCP_API_KEY && !hosted.legacyKey)
        log("legacy_key_ignored", {
            hint: "MCP_API_KEY is not accepted in hosted mode. Move it to LEGACY_MCP_API_KEY to keep the operator connection on /mcp/legacy.",
        });
    const app = hosted
        ? hostedApp(pay, hosted)
        : httpApp(pay, process.env.MCP_API_KEY, process.env.MCP_ALLOWED_ORIGIN);
    const listener = app.listen(port, process.env.HOST || "127.0.0.1");
    const every = Number(process.env.RECONCILE_SECONDS ?? "60");
    let running = false;
    const timer = Number.isInteger(every) && every > 0
        ? setInterval(async () => {
            if (running)
                return;
            running = true;
            try {
                const r = await pay.reconcile();
                if (r.settled || r.rebroadcast || r.review || r.errors)
                    log("reconcile", r);
            }
            finally {
                running = false;
            }
        }, every * 1000)
        : undefined;
    timer?.unref();
    const stop = () => listener.close(() => {
        if (timer)
            clearInterval(timer);
        pay.ledger.close();
    });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    log("listening", { mode: hosted ? "hosted" : "single-operator", port });
}
catch {
    console.error("DalloPay HTTP startup failed. Check bearer key, environment settings and ledger permissions.");
    process.exitCode = 1;
}
