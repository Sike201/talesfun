/**
 * Omnipair-style portfolio metrics: LTV, distance-to-liquidation, liq price, PnL.
 */
import type { PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import {
  quoteOmnipairClosePosition,
  type OmnipairUserPositionView,
} from "./omnipairLending";
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import type { OpenLeveragePosition } from "./openPositions";
import { markPositionValueUsd } from "./openPositions";

export type PositionRisk = {
  /** Current loan-to-value 0–1 */
  ltv: number;
  /** Liquidation CF 0–1 (from position lock or fallback) */
  liquidationLtv: number;
  /**
   * Remaining headroom to liquidation (Omnipair “To liquidation”).
   * 100% = no debt; ~0% = about to liquidate.
   */
  toLiquidationPct: number;
  /** Approximate liquidation spot (SOL per project token) */
  liquidationSpotSol: number | null;
  collateralUsd: number;
  debtUsd: number;
  riskLabel: "Low risk" | "Medium risk" | "High risk";
};

function bnUi(raw: bigint, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}

/**
 * Build risk metrics from on-chain user position + live spot.
 * Long/borrow: project collateral, SOL debt.
 * Short: SOL collateral, project debt.
 */
export function riskFromOnChainPosition(params: {
  pos: OmnipairUserPositionView;
  projectMint: PublicKey;
  projectDecimals: number;
  spotSol: number;
  solUsd: number;
  /** Fallback when position CF unset — Omnipair default liq ~85% */
  fallbackLiqLtv?: number;
}): PositionRisk {
  const {
    pos,
    projectMint,
    projectDecimals,
    spotSol,
    solUsd,
    fallbackLiqLtv = 0.85,
  } = params;

  const projectIs0 = pos.token0.equals(projectMint);
  const collProject = bnUi(
    projectIs0 ? pos.collateral0 : pos.collateral1,
    projectDecimals
  );
  const collSol = bnUi(
    NATIVE_MINT.equals(pos.token0) ? pos.collateral0 : pos.collateral1,
    9
  );
  const debtSol = bnUi(
    NATIVE_MINT.equals(pos.token0) ? pos.debt0Raw : pos.debt1Raw,
    9
  );
  const debtProject = bnUi(
    projectIs0 ? pos.debt0Raw : pos.debt1Raw,
    projectDecimals
  );

  const isShort = debtProject > 0 || (collSol > 0 && debtSol <= 0 && collProject <= 0);

  // Use locked liquidation CF from the position when present (Omnipair stores bps per side).
  const lockedBps = isShort
    ? // Short: SOL collateral backs project debt
      NATIVE_MINT.equals(pos.token0)
        ? pos.collateral0LiquidationCfBps
        : pos.collateral1LiquidationCfBps
    : projectIs0
      ? pos.collateral0LiquidationCfBps
      : pos.collateral1LiquidationCfBps;
  const liquidationLtv =
    lockedBps > 0 ? Math.min(1, lockedBps / 10_000) : fallbackLiqLtv;

  let collateralUsd = 0;
  let debtUsd = 0;
  let ltv = 0;
  let liquidationSpotSol: number | null = null;

  if (isShort) {
    collateralUsd = collSol * solUsd;
    debtUsd = debtProject * spotSol * solUsd;
    ltv =
      collateralUsd > 0 ? Math.min(1.5, debtUsd / collateralUsd) : debtUsd > 0 ? 1 : 0;
    if (debtProject > 0 && liquidationLtv > 0) {
      // Liquidates when debt_tokens * spot = coll_sol * liqCF
      liquidationSpotSol = (collSol * liquidationLtv) / debtProject;
    }
  } else {
    collateralUsd = collProject * spotSol * solUsd;
    debtUsd = debtSol * solUsd;
    ltv =
      collateralUsd > 0 ? Math.min(1.5, debtUsd / collateralUsd) : debtUsd > 0 ? 1 : 0;
    if (collProject > 0 && liquidationLtv > 0) {
      // Liquidates when debt_sol = coll_tokens * spot * liqCF
      liquidationSpotSol = debtSol / (collProject * liquidationLtv);
    }
  }

  const toLiquidationPct =
    liquidationLtv > 0
      ? Math.max(0, Math.min(100, (1 - ltv / liquidationLtv) * 100))
      : 100;

  const riskLabel: PositionRisk["riskLabel"] =
    toLiquidationPct < 15
      ? "High risk"
      : toLiquidationPct < 40
        ? "Medium risk"
        : "Low risk";

  return {
    ltv,
    liquidationLtv,
    toLiquidationPct,
    liquidationSpotSol,
    collateralUsd,
    debtUsd,
    riskLabel,
  };
}

/**
 * Long `marginUi` must be SOL. Stale/corrupt local rows sometimes store token
 * notional (~1e5–1e9), which blows PnL/exposure into billions when treated as SOL.
 */
export function longMarginSolUi(
  pos: Pick<OpenLeveragePosition, "marginUi" | "entrySpotSol">
): number {
  const raw = pos.marginUi;
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  // Plausible retail / stress SOL margin. Anything larger is almost certainly tokens.
  if (raw <= 1_000) return raw;
  if (pos.entrySpotSol > 0 && pos.entrySpotSol < 1) {
    const asSol = raw * pos.entrySpotSol;
    if (asSol > 0 && asSol <= 1_000) return asSol;
  }
  return 0;
}

function shortMarginTokenUi(
  pos: Pick<OpenLeveragePosition, "marginUi">
): number {
  const raw = pos.marginUi;
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  return raw;
}

/** Guard absurd PnL when local entry cost disagrees with live equity. */
function clampEntryToEquity(entryUsd: number, equityUsd: number): number {
  if (!(entryUsd > 0) || !Number.isFinite(entryUsd)) {
    return Math.max(0, equityUsd);
  }
  const absPnl = Math.abs(equityUsd - entryUsd);
  const cap = Math.max(equityUsd, 1) * 25 + 100;
  if (absPnl > cap) return Math.max(0, equityUsd);
  return entryUsd;
}

export function tradePnlUsd(
  pos: Pick<
    OpenLeveragePosition,
    "direction" | "leverage" | "marginUi" | "entrySpotSol" | "entrySolUsd"
  >,
  spotSol: number
): { entryUsd: number; markUsd: number; pnlUsd: number; pnlPct: number } {
  const sanitized =
    pos.direction === "long"
      ? { ...pos, marginUi: longMarginSolUi(pos) }
      : pos;
  const { entryUsd, markUsd } = markPositionValueUsd(sanitized, spotSol);
  const safeEntry = clampEntryToEquity(entryUsd, markUsd);
  const pnlUsd = markUsd - safeEntry;
  const pnlPct = safeEntry > 0 ? (pnlUsd / safeEntry) * 100 : 0;
  return { entryUsd: safeEntry, markUsd, pnlUsd, pnlPct };
}

/**
 * Realizable (executable) position equity & PnL using live on-chain collateral,
 * accrued debt, and Omnipair GAMM exit swap price impact + fees.
 * Matches what the trader actually receives when clicking Market Close,
 * preventing inflated linear-spot PnL on thin pools.
 */
export function executableTradePnlUsd(params: {
  pos: Pick<
    OpenLeveragePosition,
    "direction" | "leverage" | "marginUi" | "entrySpotSol" | "entrySolUsd"
  > & { kind?: OpenLeveragePosition["kind"] };
  onChain: OmnipairUserPositionView | null;
  snapshot: OmnipairPoolSnapshot | null;
  spotSol: number;
  solUsd: number;
  totalSupply?: number;
}): {
  entryUsd: number;
  markUsd: number;
  pnlUsd: number;
  pnlPct: number;
  exitImpactPct: number;
  receiveSol: number;
  isExecutable: boolean;
} {
  const { pos, onChain, snapshot, spotSol, solUsd, totalSupply = 1_000_000_000 } = params;
  if (onChain && snapshot && solUsd > 0) {
    const q = quoteOmnipairClosePosition({
      pos: onChain,
      snapshot,
      direction: pos.kind === "loan" ? "borrow" : pos.direction,
      slippagePercent: 0,
      solUsd,
      totalSupply,
    });
    const equityUsd =
      q.receiveSymbol === "SOL"
        ? q.receiveUi * solUsd
        : q.receiveUi * spotSol * solUsd;
    const entrySolUsd = pos.entrySolUsd > 0 ? pos.entrySolUsd : solUsd;
    const dir = pos.kind === "loan" ? "borrow" : pos.direction;
    let marginCostUsd =
      dir === "long" || dir === "borrow"
        ? (() => {
            const sol = longMarginSolUi(pos);
            // Long/borrow without local margin: treat posted token collateral
            // value at entry spot as cost basis when available; else equity.
            if (sol > 0) return sol * solUsd;
            if (
              dir === "borrow" &&
              q.collateralSymbol === "TOKEN" &&
              q.collateralUi > 0 &&
              pos.entrySpotSol > 0
            ) {
              return q.collateralUi * pos.entrySpotSol * entrySolUsd;
            }
            return equityUsd;
          })()
        : (() => {
            // Short: prefer local token margin × entry spot; else on-chain SOL
            // collateral posted (real margin). Never fall back to equity alone
            // or underwater shorts always show +$0.
            const tok = shortMarginTokenUi(pos);
            if (tok > 0 && pos.entrySpotSol > 0) {
              return tok * pos.entrySpotSol * entrySolUsd;
            }
            if (q.collateralSymbol === "SOL" && q.collateralUi > 0) {
              return q.collateralUi * solUsd;
            }
            return equityUsd;
          })();
    marginCostUsd = clampEntryToEquity(marginCostUsd, equityUsd);
    // Equity (close residual) must not exceed gross collateral notional.
    const collMarkUsd =
      q.collateralSymbol === "SOL"
        ? q.collateralUi * solUsd
        : q.collateralUi * spotSol * solUsd;
    const markUsd =
      collMarkUsd > 0 ? Math.min(equityUsd, collMarkUsd) : equityUsd;
    const pnlUsd = markUsd - marginCostUsd;
    const pnlPct = marginCostUsd > 0 ? (pnlUsd / marginCostUsd) * 100 : 0;
    return {
      entryUsd: marginCostUsd,
      markUsd,
      pnlUsd,
      pnlPct,
      exitImpactPct: q.priceImpactPct,
      receiveSol: q.receiveUi,
      isExecutable: true,
    };
  }
  const fallback = tradePnlUsd(pos, spotSol);
  return {
    ...fallback,
    exitImpactPct: 0,
    receiveSol: solUsd > 0 ? fallback.markUsd / solUsd : 0,
    isExecutable: false,
  };
}

/**
 * Exposure ≈ notional at risk in USD.
 * Prefer live collateral USD when available; else margin × leverage (sanitized).
 */
export function tradeExposureUsd(
  pos: OpenLeveragePosition,
  opts?: { collateralUsd?: number | null }
): number {
  if (opts?.collateralUsd != null && opts.collateralUsd > 0) {
    return opts.collateralUsd;
  }
  if (!(pos.leverage > 0) || !(pos.entrySolUsd > 0)) return 0;
  if (pos.direction === "long") {
    const sol = longMarginSolUi(pos);
    return sol > 0 ? sol * pos.entrySolUsd * pos.leverage : 0;
  }
  const tok = shortMarginTokenUi(pos);
  return tok > 0
    ? tok * pos.entrySpotSol * pos.entrySolUsd * pos.leverage
    : 0;
}
