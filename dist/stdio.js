#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { makeServer } from "./server.js";
import { openRuntime } from "./runtime.js";
try {
    // Local stdio: your own PC, your own environment file, the operator account only.
    const { pay } = openRuntime();
    const server = makeServer(pay);
    server.server.onclose = () => pay.ledger.close();
    await server.connect(new StdioServerTransport());
}
catch {
    console.error("DalloPay MCP startup failed. Check environment settings and ledger permissions.");
    process.exitCode = 1;
}
