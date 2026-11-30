/**
 * Tales launchpad market stats.
 *
 * Headline market cap (pump.fun-style FDV):
 *   mcap = spot × launch supply (1B) × SOL/USD
 *
 * Why not post-burn mint supply?
 * Graduation burns only unsold vault inventory so Omnipair spot matches the
 * bonding-curve terminal price. Holder balances do not change. If mcap used
 * post-burn supply, the number would cliff at bootstrap even though price and
 * every holder's USD value stayed continuous — bad for tracking.
 *
 * Live SPL mint supply is still useful as “circulating / remaining” metadata;
 * it must not drive the headline mcap or chart mcap axis.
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
 * Supply used for headline mcap / chart mcap: always the 1B launch supply.
 * Ignores post-burn SPL mint supply so price and mcap move together.
 */
export function launchpadMcapSupplyUi(
  _totalSupply?: number | null
): number {
  return FIXED_SUPPLY;
}

/** Continuous FDV: spot × 1B launch supply × SOL/USD. */
export function launchpadMarketCapUsd(params: {
  spotSol: number;
  solUsd: number;
  /** Ignored for mcap — kept so call sites can pass token.totalSupply safely. */
  totalSupply?: number | null;
}): number {
  return marketCapUsdFromSpot({
    spotSol: params.spotSol,
    totalSupply: FIXED_SUPPLY,
    solUsd: params.solUsd,
  });
}

/**
 * Prefer live mint supply when provided (circulating / remaining after burns).
 * Not for headline mcap — use {@link launchpadMcapSupplyUi} for that.
 */
export function mcapSupplyUi(params: {
  /** Live SPL mint supply (UI units), when known. */
  mintSupplyUi?: number | null;
  /** Fallback — token_state / DB totalSupply. */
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
 * How “thin” the book is vs mcap. Pump graduation is often ~4–8×;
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
