#!/usr/bin/env node
// One reconciliation pass over open payments, for cron jobs and incident recovery.
import { openRuntime } from "./runtime.js";
try {
    const { pay } = openRuntime();
    const report = await pay.reconcile();
    console.log(JSON.stringify(report));
    pay.ledger.close();
}
catch {
    console.error("DalloPay reconcile failed. Check environment settings and ledger permissions.");
    process.exitCode = 1;
}
