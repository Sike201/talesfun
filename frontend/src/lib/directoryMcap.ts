import { FIXED_SUPPLY, TOKEN_RAW_PER_UI } from "@/types";
import { launchpadMarketCapUsd } from "@/lib/marketStats";

/**
 * Spot (SOL per UI token) from bonding-curve virtual reserves.
 * Same ratio the token page uses: both sides are 9-dec atoms, so
 * lamports / raw = SOL per UI token.
 *
 * Schema defaults (30 SOL / 1.073e15) are NOT a live curve. Callers must
 * pass reserves read from the token account, not an untouched DB row.
 */
export function spotFromVirtualReserves(
  virtualSolReserve: unknown,
  virtualTokenReserve: unknown
): number {
  const vSol = Number(virtualSolReserve ?? 0);
  const vTok = Number(virtualTokenReserve ?? 0);
  if (!(vSol > 0) || !(vTok > 0)) return 0;
  // Both sides are 9-dec atoms → ratio is already SOL per UI token.
  const spot = vSol / vTok;
  return Number.isFinite(spot) && spot > 0 ? spot : 0;
}

/** FDV USD from spot. Always 1B supply — never circulating / post-burn float. */
export function fdvUsd(spotSol: number, solUsd: number): number {
  return launchpadMarketCapUsd({ spotSol, solUsd, totalSupply: FIXED_SUPPLY });
}

/**
 * Spot used for the price and market-cap labels.
 * The vault ratio is the price a swap just moved. Dusk's risk mark can sit
 * on a round floor well below that, so the headline must not use the mark.
 */
export function headlineSpotSol(snapshot: {
  vaultPriceSol?: number | null;
  spotPriceSol?: number | null;
} | null | undefined): number {
  const vault = snapshot?.vaultPriceSol;
  if (vault != null && Number.isFinite(vault) && vault > 0) return vault;
  const mark = snapshot?.spotPriceSol;
  if (mark != null && Number.isFinite(mark) && mark > 0) return mark;
  return 0;
}

/**
 * Recover spot from a stored USD mcap. Always divides by the 1B launch
 * supply so a legacy circulating mcap cannot inflate the landing price.
 */
export function spotFromStoredMcap(
  marketCapUsd: number,
  solUsd: number
): number {
  if (!(marketCapUsd > 0) || !(solUsd > 0)) return 0;
  const spot = marketCapUsd / (FIXED_SUPPLY * solUsd);
  return Number.isFinite(spot) && spot > 0 ? spot : 0;
}

export function parseSolRaisedSol(raw: unknown): number {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Lamports are large integers; SOL floats stay small.
  return n > 1e6 ? n / 1e9 : n;
}

export function parseTokenUiAmount(raw: unknown): number | null {
  const n = Number(raw ?? 0);
  if (!(Number.isFinite(n) && n > 0)) return null;
  if (n >= 1e16) return n / TOKEN_RAW_PER_UI;
  if (n >= 1e13) return n / 1e6;
  if (n >= FIXED_SUPPLY * 0.5 && n < 1e12) return n;
  if (n >= TOKEN_RAW_PER_UI) return n / TOKEN_RAW_PER_UI;
  if (n >= 1e6) return n / 1e6;
  return n;
}
