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

/**
 * Highest multiple whose swap (margin × L) stays inside the sell/buy
 * size that keeps Dusk's end price at least 1 nad. Above this, open
 * leverage reverts with InvalidSettlementPrice (6096).
 */
export function maxSettlementLeverage(params: {
  direction: "long" | "short";
  marginUi: number;
  snapshot: OmnipairPoolSnapshot;
}): number {
  const dec = Math.max(0, params.snapshot.projectTokenDecimals || 9);
  const marginUi = Math.max(0, params.marginUi);
  if (!(marginUi > 0)) return 1;
  if (params.direction === "short") {
    const cap = maxDuskSellRaw(params.snapshot);
    const marginRaw = BigInt(Math.floor(marginUi * 10 ** dec));
    if (marginRaw <= BigInt(0) || cap <= marginRaw) return 1;
    const tenths = (cap * BigInt(10)) / marginRaw;
    return Math.max(1, Number(tenths) / 10);
  }
  const cash = BigInt(
    params.snapshot.cashReserveSolRaw ?? params.snapshot.reserveSolRaw ?? "0"
  );
  const cap = (cash * BigInt(90)) / BigInt(100);
  const marginRaw = BigInt(Math.floor(marginUi * 1e9));
  if (marginRaw <= BigInt(0) || cap <= marginRaw) return 1;
  const tenths = (cap * BigInt(10)) / marginRaw;
  return Math.max(1, Number(tenths) / 10);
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
