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
  const trimmed = ui.trim();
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
