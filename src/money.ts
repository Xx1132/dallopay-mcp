/** Fixed-point helpers shared by the quote API, the HSP mock and the receipt builder. */

export function scaleUsd(value: string, decimals: number): string {
  const s = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid USD amount: ${value}`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals)
    throw new Error(`amount ${s} has more than ${decimals} decimals`);
  return `${whole}${frac.padEnd(decimals, "0")}`.replace(/^0+(?=\d)/, "");
}

export function formatRaw(raw: string | bigint, decimals: number): string {
  const value = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const frac = (value % base)
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}
