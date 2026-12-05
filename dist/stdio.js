#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { makeServer } from "./server.js";
import { openRuntime } from "./runtime.js";
try {
    const payments = openRuntime();
    const server = makeServer(payments);
    server.server.onclose = () => payments.ledger.close();
    await server.connect(new StdioServerTransport());
}
catch {
    console.error("DalloPay MCP startup failed. Check environment settings and ledger permissions.");
    process.exitCode = 1;
}
