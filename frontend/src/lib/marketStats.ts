/**
 * Tales launchpad market stats.
 *
 * Headline market cap is FDV: spot × 1B launch supply × SOL/USD, on the
 * curve and after graduation. Burned vault inventory is not taken out of
 * the number — the label stays "market cap".
 *
 * Liquidity (AMM TVL proxy) = 2 × SOL reserve × SOL/USD
 *   (at mid, both sides are equal → 2× quote matches total reserve value)
 */

import { FIXED_SUPPLY } from "@/types";

export function marketCapUsdFromSpot(params: {
  spotSol: number;
  totalSupply: number;
  solUsd: number;
}): number {
  const { spotSol, totalSupply, solUsd } = params;
  if (!(spotSol > 0) || !(totalSupply > 0) || !(solUsd > 0)) return 0;
  return spotSol * totalSupply * solUsd;
}

/**
 * Supply used for headline mcap / chart mcap. Always the 1B launch supply
 * so the displayed market cap is FDV. Extra arguments are ignored so older
 * callers that passed circulating supply still get FDV.
 */
export function launchpadMcapSupplyUi(
  _phaseOrSupply?:
    | "bonding"
    | "ready_to_graduate"
    | "graduated"
    | string
    | number
    | null,
  _circulatingSupplyUi?: number | null
): number {
  return FIXED_SUPPLY;
}

/** Headline market cap = FDV (spot × 1B × SOL/USD). */
export function launchpadMarketCapUsd(params: {
  spotSol: number;
  solUsd: number;
  /** Ignored. Headline supply is the 1B launch supply. */
  totalSupply?: number | null;
  phase?: "bonding" | "ready_to_graduate" | "graduated" | string | null;
  /** Ignored. Headline supply is the 1B launch supply. */
  circulatingSupplyUi?: number | null;
}): number {
  return marketCapUsdFromSpot({
    spotSol: params.spotSol,
    totalSupply: FIXED_SUPPLY,
    solUsd: params.solUsd,
  });
}

/**
 * Prefer live mint supply when provided (circulating / remaining after burns).
 */
export function mcapSupplyUi(params: {
  mintSupplyUi?: number | null;
  tokenTotalSupply?: number | null;
}): number {
  const mint = params.mintSupplyUi;
  if (mint != null && Number.isFinite(mint) && mint > 0) return mint;
  const t = params.tokenTotalSupply;
  if (t != null && Number.isFinite(t) && t > 0) return t;
  return 0;
}

/** Graduated Omnipair / Raydium-style liquidity strip. */
export function graduatedLiquidityUsd(params: {
  reserveSol: number;
  solUsd: number;
}): number {
  const { reserveSol, solUsd } = params;
  if (!(reserveSol > 0) || !(solUsd > 0)) return 0;
  return 2 * reserveSol * solUsd;
}

/**
 * Bonding-curve liquidity proxy: treat raised SOL as the quote side
 * of a virtual AMM → 2× raised.
 */
export function bondingLiquidityUsd(params: {
  solRaised: number;
  solUsd: number;
}): number {
  const { solRaised, solUsd } = params;
  if (!(solRaised > 0) || !(solUsd > 0)) return 0;
  return 2 * solRaised * solUsd;
}

/**
 * How “thin” the book is vs mcap. Healthy graduated books land ~4–8×;
 * thin Omnipair seeds can land much higher until depth grows.
 */
export function mcapToLiquidityRatio(mcapUsd: number, liqUsd: number): number | null {
  if (!(mcapUsd > 0) || !(liqUsd > 0)) return null;
  return mcapUsd / liqUsd;
}

/** True when liquidity is under 1% of market cap. */
export function isThinLiquidity(mcapUsd: number, liqUsd: number): boolean {
  if (!(mcapUsd > 0) || !(liqUsd > 0)) return false;
  return liqUsd / mcapUsd < 0.01;
}

/**
 * Healthy graduated mcap/liq using circulating supply.
 * Full 85 SOL pump-style books land ~2–8×; early demnet graduation (5 SOL)
 * with bootstrap burns can sit nearer ~1–3× (more liquid vs mcap). Reject the
 * old ~12–15× “spot × 1B after burn” inflation.
 */
export const TARGET_MCAP_LIQ_MIN = 0.8;
export const TARGET_MCAP_LIQ_MAX = 10;

export function isHealthyMcapLiqRatio(ratio: number | null): boolean {
  if (ratio == null || !(ratio > 0)) return false;
  return ratio >= TARGET_MCAP_LIQ_MIN && ratio <= TARGET_MCAP_LIQ_MAX;
}
