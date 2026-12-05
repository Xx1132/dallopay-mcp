import { loadConfig, loadEnvironment } from "./config.js";
import { Ledger } from "./ledger.js";
import { Payments } from "./engine.js";
export function openRuntime() {
    loadEnvironment();
    const config = loadConfig();
    return new Payments(config, new Ledger(config.dbPath));
}
