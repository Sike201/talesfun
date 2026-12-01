/**
 * Tales launchpad market stats.
 *
 * Bonding (pre-grad): pump-style FDV = spot × 1B launch supply × SOL/USD.
 *
 * Graduated (post-bootstrap burn): circulating mcap = spot × live SPL mint
 * supply × SOL/USD. Tales burns unsold vault inventory at bootstrap so the
 * mint shrinks; counting burned tokens in headline mcap inflated FDV and made
 * mcap/liq look like ~15× on thin books. Circulating supply brings the ratio
 * back into the ~4–8× band (pump-comparable for this burn model).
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

function isPositive(n: number | null | undefined): n is number {
  return n != null && Number.isFinite(n) && n > 0;
}

/**
 * Supply used for headline mcap / chart mcap.
 * - Bonding / ready: 1B launch supply.
 * - Graduated: circulating (post-burn) when known; else 1B until supply is fetched.
 */
export function launchpadMcapSupplyUi(
  phaseOrSupply?:
    | "bonding"
    | "ready_to_graduate"
    | "graduated"
    | string
    | number
    | null,
  circulatingSupplyUi?: number | null
): number {
  // Legacy: launchpadMcapSupplyUi(token.totalSupply) ignored the number and
  // returned 1B — keep that behavior when only a number is passed.
  if (typeof phaseOrSupply === "number") {
    if (
      isPositive(circulatingSupplyUi) &&
      circulatingSupplyUi < FIXED_SUPPLY * 0.99
    ) {
      return circulatingSupplyUi;
    }
    return FIXED_SUPPLY;
  }

  const phase = phaseOrSupply ?? null;
  if (
    phase === "graduated" &&
    isPositive(circulatingSupplyUi)
  ) {
    return circulatingSupplyUi;
  }
  if (
    isPositive(circulatingSupplyUi) &&
    circulatingSupplyUi < FIXED_SUPPLY * 0.99
  ) {
    // Circulating clearly post-burn even if phase string is missing.
    return circulatingSupplyUi;
  }
  return FIXED_SUPPLY;
}

/** Headline mcap. Graduated callers should pass circulating `totalSupply`. */
export function launchpadMarketCapUsd(params: {
  spotSol: number;
  solUsd: number;
  /** Supply in UI units. Graduated: circulating. Bonding: omit or 1B. */
  totalSupply?: number | null;
  phase?: "bonding" | "ready_to_graduate" | "graduated" | string | null;
  circulatingSupplyUi?: number | null;
}): number {
  const supply = launchpadMcapSupplyUi(
    params.phase ?? null,
    params.circulatingSupplyUi ?? params.totalSupply ?? null
  );
  return marketCapUsdFromSpot({
    spotSol: params.spotSol,
    totalSupply: supply,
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
