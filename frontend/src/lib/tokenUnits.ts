/**
 * Sanitize a typed amount so `.` and `,` both act as the decimal separator.
 * iPhone EU keyboards emit a comma; we keep one separator and store it as `.`
 * so parseFloat / uiToRaw keep working.
 */
export function normalizeDecimalInput(raw: string): string {
  const unified = raw.replace(/,/g, ".");
  const cleaned = unified.replace(/[^\d.]/g, "");
  const dot = cleaned.indexOf(".");
  if (dot === -1) return cleaned;
  return `${cleaned.slice(0, dot)}.${cleaned.slice(dot + 1).replace(/\./g, "")}`;
}

/** Parse a UI amount that may use `.` or `,` as the decimal mark. */
export function parseDecimalInput(raw: string): number {
  const normalized = normalizeDecimalInput(raw.trim());
  if (!normalized || normalized === ".") return 0;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : 0;
}

/** Smallest units → decimal string. No float, so a full 9-decimal balance survives. */
export function rawToUiString(raw: bigint, decimals: number): string {
  if (raw <= BigInt(0)) return "";
  const scale = BigInt(10) ** BigInt(Math.max(0, decimals));
  const whole = raw / scale;
  const frac = raw % scale;
  if (frac === BigInt(0)) return whole.toString();
  const fracStr = frac.toString().padStart(decimals, "0").replace(/0+$/, "");
  return fracStr ? `${whole}.${fracStr}` : whole.toString();
}

/** Decimal string → smallest units. Extra fractional digits are truncated, never rounded up. */
export function uiToRaw(ui: string, decimals: number): bigint {
  const trimmed = normalizeDecimalInput(ui.trim());
  if (!trimmed) return BigInt(0);
  const dec = Math.max(0, decimals);
  const dot = trimmed.indexOf(".");
  const wholeStr = dot === -1 ? trimmed : trimmed.slice(0, dot);
  let fracStr = dot === -1 ? "" : trimmed.slice(dot + 1);
  if (wholeStr !== "" && !/^\d+$/.test(wholeStr)) return BigInt(0);
  if (!/^\d*$/.test(fracStr)) return BigInt(0);
  const whole = wholeStr === "" ? "0" : wholeStr.replace(/^0+/, "") || "0";
  if (fracStr.length > dec) fracStr = fracStr.slice(0, dec);
  else if (fracStr.length < dec) fracStr = fracStr + "0".repeat(dec - fracStr.length);
  const scale = BigInt(10) ** BigInt(dec);
  return BigInt(whole) * scale + BigInt(fracStr === "" ? "0" : fracStr);
}
