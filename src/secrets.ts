import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { deny } from "./config.js";

export const sha256 = (s: string) =>
  createHash("sha256").update(s).digest("hex");
export const randomId = (bytes = 16) => randomBytes(bytes).toString("base64url");
/** Agent credentials carry a prefix so they are never sent to the authorization server. */
export const AGENT_PREFIX = "dpa_";
export const newAgentToken = () => AGENT_PREFIX + randomBytes(32).toString("base64url");
export function sameSecret(a: string, b: string) {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

/**
 * AES-256-GCM sealing for per-tenant secrets (managed signing keys, merchant
 * API keys). The associated data binds a ciphertext to one tenant and purpose,
 * so a row copied to another tenant does not open.
 */
export class Sealer {
  private key: Buffer;
  constructor(hex: string) {
    if (!/^[0-9a-f]{64}$/i.test(hex))
      deny("CONFIG", "SECRETS_KEY must be 64 hex characters.");
    this.key = Buffer.from(hex, "hex");
  }
  seal(plain: string, aad: string) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(aad));
    const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
  }
  open(blob: string, aad: string) {
    try {
      const b = Buffer.from(blob, "base64");
      const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
      d.setAAD(Buffer.from(aad));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString(
        "utf8",
      );
    } catch {
      return deny("SECRET_UNAVAILABLE", "A stored secret could not be opened.");
    }
  }
}

const patterns: [RegExp, string][] = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
  [/dpa_[A-Za-z0-9_-]{8,}/g, "dpa_[redacted]"],
  [/pp_sk_[A-Za-z0-9_]+/g, "pp_sk_[redacted]"],
  // Raw signed transactions and private keys (32-byte or longer hex).
  [/0x[0-9a-fA-F]{64,}/g, "0x[redacted]"],
  [/\b[0-9a-fA-F]{64}\b/g, "[redacted]"],
  // Credentials in URLs (keys in paths or query strings of RPC providers).
  [/(https?:\/\/[^\s/"']+)\/[^\s"']*/g, "$1/[redacted]"],
];
/** Masks tokens, keys, signed bytes and URL paths before anything is logged. */
export function redact(text: string) {
  return patterns.reduce((t, [re, to]) => t.replace(re, to), String(text));
}
/** Structured log line. Callers pass identifiers, never secrets; values are masked again. */
export function log(event: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
  process.stderr.write(redact(line) + "\n");
}
