import type { Trade } from "@/types";

/** True when a stored unit price came from dust SOL and is not usable. */
function usablePrice(price: number, solAmount: number): boolean {
  if (!(price > 1e-14) || !Number.isFinite(price)) return false;
  // 1–few lamports with a giant token size invent absurd unit prices.
  if (solAmount > 0 && solAmount < 1e-6) return false;
  return true;
}

/**
 * Drop indexer junk only when there is nothing to display (no tokens, no SOL).
 * Keep large-token rows with dust SOL so the UI can fall back to spot.
 */
export function isDustTrade(
  trade: Pick<Trade, "solAmount" | "tokenAmount" | "price">
): boolean {
  const sol = trade.solAmount;
  const tok = trade.tokenAmount;
  if (tok > 0) return false;
  if (sol >= 1e-6) return false;
  return !(sol > 0 && usablePrice(trade.price, sol));
}

/**
 * Best-effort SOL notional for Activity Value.
 * Prefer stored solAmount; else token × price; else token × live spot.
 */
export function tradeValueSol(
  trade: Pick<Trade, "solAmount" | "tokenAmount" | "price">,
  spotSol?: number | null
): number {
  if (trade.solAmount >= 1e-6) return trade.solAmount;

  const px = usablePrice(trade.price, trade.solAmount)
    ? trade.price
    : spotSol != null && spotSol > 1e-14
      ? spotSol
      : 0;

  if (trade.tokenAmount > 0 && px > 0) {
    const derived = trade.tokenAmount * px;
    if (derived >= 1e-9) return derived;
  }

  if (trade.solAmount > 0) return trade.solAmount;
  return 0;
}

export function tradeValueUsd(
  trade: Pick<Trade, "solAmount" | "tokenAmount" | "price">,
  solUsd: number | null | undefined,
  spotSol?: number | null
): number | null {
  if (!(solUsd != null && solUsd > 0)) return null;
  const sol = tradeValueSol(trade, spotSol);
  if (!(sol > 0)) return null;
  return sol * solUsd;
}
