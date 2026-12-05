import { loadConfig, loadEnvironment, loadHostedConfig } from "./config.js";
import { Ledger } from "./ledger.js";
import { Payments } from "./engine.js";
import { connectChain } from "./chain.js";
import { Sealer, log } from "./secrets.js";
export function openRuntime() {
    loadEnvironment();
    const config = loadConfig();
    const hosted = loadHostedConfig();
    const ledger = new Ledger(config.dbPath, { operator: config.wallet });
    if (ledger.backup)
        log("ledger_migrated", { from: "v1", backup_written: true });
    const pay = new Payments(config, ledger, connectChain, hosted
        ? {
            origin: hosted.origin,
            sealer: hosted.secretsKey ? new Sealer(hosted.secretsKey) : undefined,
            approvalMinutes: hosted.approvalMinutes,
            managedWallets: hosted.managedWallets,
        }
        : {});
    return { pay, hosted };
}
