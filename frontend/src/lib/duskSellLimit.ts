import type { OmnipairPoolSnapshot } from "./omnipairPoolState";

function isqrt(n: bigint): bigint {
  if (n <= BigInt(0)) return BigInt(0);
  let x = n;
  let y = (x + BigInt(1)) / BigInt(2);
  while (y < x) {
    x = y;
    y = (x + n / x) / BigInt(2);
  }
  return x;
}

/**
 * Largest token sell that keeps Dusk `end_price_nad` above zero.
 * Below that floor PreviewSwap / Swap returns InvalidSettlementPrice (6096).
 */
export function maxDuskSellRaw(snapshot: OmnipairPoolSnapshot): bigint {
  const base = BigInt(
    snapshot.cashReserveProjectRaw ?? snapshot.reserveProjectRaw ?? "0"
  );
  const quote = BigInt(
    snapshot.cashReserveSolRaw ?? snapshot.reserveSolRaw ?? "0"
  );
  const dec = BigInt(Math.max(0, snapshot.projectTokenDecimals || 9));
  if (base <= BigInt(0) || quote <= BigInt(0)) return BigInt(0);
  const maxBase = isqrt(base * quote * BigInt(10) ** dec);
  if (maxBase <= base) return BigInt(0);
  // Headroom for the concentrated curve, fees, and surcharge.
  return ((maxBase - base) * BigInt(85)) / BigInt(100);
}

export function isInvalidSettlementPrice(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("InvalidSettlementPrice") ||
    msg.includes('"Custom":6096') ||
    msg.includes("Custom\":6096") ||
    msg.includes("0x17d0")
  );
}
