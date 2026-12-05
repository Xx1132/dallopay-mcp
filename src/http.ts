#!/usr/bin/env node
import { openRuntime } from "./runtime.js";
import { httpApp } from "./http-app.js";
try {
  const pay = openRuntime();
  const port = Number(process.env.PORT || "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error();
  const listener = httpApp(
    pay,
    process.env.MCP_API_KEY,
    process.env.MCP_ALLOWED_ORIGIN,
  ).listen(port, process.env.HOST || "127.0.0.1");
  const stop = () =>
    listener.close(() => {
      pay.ledger.close();
    });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch {
  console.error(
    "DalloPay HTTP startup failed. Check bearer key, environment settings and ledger permissions.",
  );
  process.exitCode = 1;
}
