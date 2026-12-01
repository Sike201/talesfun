/**
 * Omnipair / Dusk isolated leverage sizing (docs + dusk-sdk README):
 * - Long: margin in quote (SOL), borrow quote, swap margin+borrow → base collateral.
 * - Short: margin in base (TOKEN), borrow base, swap margin+borrow → quote collateral.
 * Close settles residual back in the debt/funding token.
 *
 * Borrow size is m×(L−1), capped by available reserve cash (InsufficientBorrowHeadroom) —
 * NOT by public-borrow CF × margin (that flattened the UI at ~1.5× on thin pools).
 */
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import {
  BORROW_CASH_FRAC,
  MAX_BORROW_CF,
  leverageReferenceDepthSol,
  maxLeverageForMargin,
  poolSafeCf,
} from "./poolMaxLeverage";

/** Constant-product token out for SOL in (matches omnipairSwap quoteBuyTokenOutCpmm). */
function quoteBuyTokenOutUi(
  reserveSolRaw: bigint,
  reserveProjectRaw: bigint,
  amountInSolUi: number,
  projectDecimals: number
): number {
  const amountIn = BigInt(Math.max(0, Math.floor(amountInSolUi * 1e9)));
  if (amountIn <= BigInt(0) || reserveSolRaw <= BigInt(0)) return 0;
  const denom = reserveSolRaw + amountIn;
  if (denom <= BigInt(0)) return 0;
  const outRaw = (reserveProjectRaw * amountIn) / denom;
  // Protocol fee haircut (~3%) so preview tracks wallet fills.
  const afterFee = (outRaw * BigInt(9700)) / BigInt(10_000);
  return Number(afterFee) / 10 ** projectDecimals;
}

/** Constant-product SOL out for token in. */
function quoteSellSolOutUi(
  reserveProjectRaw: bigint,
  reserveSolRaw: bigint,
  amountInTokenUi: number,
  projectDecimals: number
): number {
  const amountIn = BigInt(
    Math.max(0, Math.floor(amountInTokenUi * 10 ** projectDecimals))
  );
  if (amountIn <= BigInt(0) || reserveProjectRaw <= BigInt(0)) return 0;
  const denom = reserveProjectRaw + amountIn;
  if (denom <= BigInt(0)) return 0;
  const outRaw = (reserveSolRaw * amountIn) / denom;
  const afterFee = (outRaw * BigInt(9700)) / BigInt(10_000);
  return Number(afterFee) / 1e9;
}

/** Available SOL that can be borrowed for an isolated long open. */
export function longBorrowHeadroomSol(snapshot: OmnipairPoolSnapshot): number {
  const cash =
    Number(snapshot.cashReserveSolRaw ?? snapshot.reserveSolRaw) / 1e9;
  if (!(cash > 0)) return 0;
  // Leave a small buffer so the pool isn't emptied in one open.
  return Math.max(0, cash * Math.min(0.9, BORROW_CASH_FRAC * 3.2));
}

/** Available project tokens that can be borrowed for an isolated short open. */
export function shortBorrowHeadroomTokenUi(
  snapshot: OmnipairPoolSnapshot
): number {
  const dec = snapshot.projectTokenDecimals || 6;
  const cash =
    Number(snapshot.cashReserveProjectRaw ?? snapshot.reserveProjectRaw) /
    10 ** dec;
  if (!(cash > 0)) return 0;
  return Math.max(0, cash * Math.min(0.9, BORROW_CASH_FRAC * 3.2));
}

/**
 * Size-aware borrow CF: tiny collateral vs depth approaches MAX_BORROW_CF
 * (higher max lev); large collateral falls toward the pool depth CF.
 */
export function impactAwareBorrowCf(params: {
  reserveSol: number;
  collateralSol: number;
  utilization?: number;
  fixedCfBps?: number | null;
}): number {
  const base = poolSafeCf(params.reserveSol, {
    utilization: params.utilization,
    fixedCfBps: params.fixedCfBps,
  });
  const R = Math.max(1e-9, params.reserveSol);
  const c = Math.max(0, params.collateralSol);
  // 0 → use max CF; 1 → use thin-pool base CF
  const frac = c / (0.2 * R + c);
  const cf = MAX_BORROW_CF * (1 - frac) + base * frac;
  return Math.min(MAX_BORROW_CF, Math.max(0.08, cf));
}

/**
 * Recursive / V2 borrow ceiling from CF: L_max ≈ 1/(1−CF).
 * (Single-loop V1 was 1+CF and incorrectly flattened the slider at ~1.8×.)
 */
export function recursiveCfLeverageCeiling(cf: number): number {
  const c = Math.min(0.95, Math.max(0.05, cf));
  return Math.max(1, 1 / (1 - c));
}

/**
 * Simulate N recursive borrow steps (open + increases) against CF.
 * Tiny deposits → approaches 1/(1−CF); used for preview/fill modeling.
 */
export function fillableLeverageFromBorrowLoops(params: {
  marginUi: number;
  cf: number;
  /** Borrow steps (open + follow-ups). Default covers a full recursive climb. */
  loops?: number;
  haircut?: number;
}): number {
  const m = Math.max(0, params.marginUi);
  if (!(m > 0)) return 1;
  const cf = Math.min(0.95, Math.max(0.05, params.cf));
  const loops = Math.max(1, params.loops ?? 8);
  const haircut = params.haircut ?? 0.9;
  let coll = m * 0.97;
  let debt = 0;
  for (let i = 0; i < loops; i++) {
    const power = Math.max(0, coll * cf - debt) * haircut;
    if (power <= 1e-12) break;
    debt += power;
    coll += power * 0.97;
  }
  return Math.max(1, 1 + debt / m);
}

/**
 * Highest leverage that fits this deposit (Omnipair "Max that fits"):
 * V2 size-band IM (c ≈ m·L) ∩ cash headroom ∩ (V1 only) recursive CF.
 * Tiny deposits → high max; large deposits → lower IM + cash.
 */
export function maxLeverageFromBorrowHeadroom(params: {
  direction: "long" | "short";
  marginUi: number;
  snapshot: OmnipairPoolSnapshot;
  /** Dusk markets size by IM/cash only — skip CF flatten. */
  protocol?: "dusk" | "v1";
}): number {
  const m = Math.max(0, params.marginUi);
  if (!(m > 0)) return 1;

  const reserveSol =
    Number(
      params.snapshot.virtualReserveSolRaw ?? params.snapshot.reserveSolRaw
    ) / 1e9;
  const cashReserveSol =
    Number(
      params.snapshot.cashReserveSolRaw ?? params.snapshot.reserveSolRaw
    ) / 1e9;
  const spot = Math.max(0, params.snapshot.spotPriceSol);
  const util =
    params.direction === "long"
      ? params.snapshot.utilizationSol
      : params.snapshot.utilizationProject;
  // Long: margin already in SOL. Short: token margin → SOL notional for IM bands.
  const marginSol =
    params.direction === "long" ? m : m * spot;
  const headroomSol =
    params.direction === "long"
      ? longBorrowHeadroomSol(params.snapshot)
      : shortBorrowHeadroomTokenUi(params.snapshot) * spot;
  const L = leverageReferenceDepthSol({
    reserveSol,
    cashReserveSol,
    utilization: util,
  });
  const sideBook =
    params.direction === "long"
      ? Number(params.snapshot.leverageQuoteCollateralSol ?? 0)
      : Number(params.snapshot.leverageBaseCollateralSol ?? 0);
  const sizeFit = maxLeverageForMargin({
    marginSol,
    referenceDepthSol: L,
    sideBookCollateralSol: sideBook > 0 ? sideBook : undefined,
    borrowHeadroomSol: headroomSol,
  });

  if (params.protocol === "dusk") {
    return Math.max(1, sizeFit);
  }

  const cf = impactAwareBorrowCf({
    reserveSol,
    collateralSol: marginSol,
    utilization: util,
    fixedCfBps: params.snapshot.fixedCfBps,
  });
  // V1 opens are a single Phantom signature (margin + one borrow loop).
  // Cap to what that tx can fill — recursive bump txs in signAll caused
  // simulation reverts and Phantom "Estimated Changes" sweeping the bag.
  const oneTxFit = fillableLeverageFromBorrowLoops({
    marginUi: m,
    cf,
    loops: 1,
    haircut: 0.92,
  });
  return Math.max(1, Math.min(sizeFit, oneTxFit));
}

export type LongOpenFlows = {
  /** SOL margin taken from the wallet (debt-asset funding). */
  marginSol: number;
  /** Target long size in project tokens. */
  positionTokenUi: number;
  /** SOL borrowed (spent on the buy with margin). */
  borrowSol: number;
  /** Total SOL notionally swapped into the long (margin + borrow). */
  spendSol: number;
  /** Wallet SOL debit ≈ margin (borrowed SOL is not a wallet credit). */
  netWalletDebitSol: number;
  /** Effective avg SOL per token after CPMM impact (for USD preview). */
  execSpotSol: number;
  /** True when requested lev was clipped by borrow cash. */
  leverageClippedByLiquidity: boolean;
  /** Effective leverage after liquidity clip (spend/margin). */
  effectiveLeverage: number;
};

export function estimateLongOpenFlows(params: {
  snapshot: OmnipairPoolSnapshot;
  marginSol: number;
  leverage: number;
  /** Dusk open_leverage: borrow = m(L−1) with no V1 CF loop cap. */
  protocol?: "dusk" | "v1";
}): LongOpenFlows {
  const marginSol = Math.max(0, params.marginSol);
  const lev = Math.max(1, params.leverage);
  const spot = params.snapshot.spotPriceSol;
  const rSol = BigInt(
    params.snapshot.virtualReserveSolRaw ?? params.snapshot.reserveSolRaw
  );
  const rProj = BigInt(
    params.snapshot.virtualReserveProjectRaw ??
      params.snapshot.reserveProjectRaw
  );
  const dec = params.snapshot.projectTokenDecimals || 6;
  const headroom = longBorrowHeadroomSol(params.snapshot);
  const reserveSol = Number(rSol) / 1e9;
  const protocol = params.protocol ?? params.snapshot.protocol ?? "v1";
  const cf = impactAwareBorrowCf({
    reserveSol,
    collateralSol: marginSol,
    utilization: params.snapshot.utilizationSol,
    fixedCfBps: params.snapshot.fixedCfBps,
  });
  // V2 open_leverage: borrow m(L−1) clipped only by cash.
  // V1: one Phantom tx = margin + one CF borrow loop (no recursive bump pack).
  const cfBorrowCap =
    protocol === "dusk"
      ? Number.POSITIVE_INFINITY
      : marginSol *
        Math.max(
          0,
          fillableLeverageFromBorrowLoops({
            marginUi: marginSol,
            cf,
            loops: 1,
            haircut: 0.92,
          }) - 1
        );
  const wantBorrow = lev <= 1.05 ? 0 : marginSol * (lev - 1);
  const borrowSol = Math.min(wantBorrow, headroom, cfBorrowCap);
  const leverageClippedByLiquidity =
    wantBorrow > Math.min(headroom, cfBorrowCap) + 1e-12;
  const spendSol = marginSol + borrowSol;
  const effectiveLeverage =
    marginSol > 0 ? spendSol / marginSol : 1;
  // Sequential CPMM legs (margin buy then borrow buy) — matches open tx + Phantom fill.
  const marginTok = quoteBuyTokenOutUi(rSol, rProj, marginSol, dec);
  const rSolAfter = rSol + BigInt(Math.floor(marginSol * 1e9));
  const rProjAfter =
    rProj - BigInt(Math.max(0, Math.floor(marginTok * 10 ** dec)));
  const borrowTok =
    borrowSol > 0
      ? quoteBuyTokenOutUi(
          rSolAfter > BigInt(0) ? rSolAfter : rSol,
          rProjAfter > BigInt(0) ? rProjAfter : rProj,
          borrowSol,
          dec
        )
      : 0;
  const positionTokenUi = marginTok + borrowTok;
  const execSpotSol =
    positionTokenUi > 0 ? spendSol / positionTokenUi : spot > 0 ? spot : 0;
  return {
    marginSol,
    positionTokenUi,
    borrowSol,
    spendSol,
    netWalletDebitSol: marginSol,
    execSpotSol,
    leverageClippedByLiquidity,
    effectiveLeverage,
  };
}

export type ShortOpenFlows = {
  marginTokenUi: number;
  positionTokenUi: number;
  borrowTokenUi: number;
  spendTokenUi: number;
  collateralSolUi: number;
  execSpotSol: number;
  leverageClippedByLiquidity: boolean;
  effectiveLeverage: number;
};

export function estimateShortOpenFlows(params: {
  snapshot: OmnipairPoolSnapshot;
  marginTokenUi: number;
  leverage: number;
  protocol?: "dusk" | "v1";
}): ShortOpenFlows {
  const marginTokenUi = Math.max(0, params.marginTokenUi);
  const lev = Math.max(1, params.leverage);
  const spot = params.snapshot.spotPriceSol;
  const rSol = BigInt(
    params.snapshot.virtualReserveSolRaw ?? params.snapshot.reserveSolRaw
  );
  const rProj = BigInt(
    params.snapshot.virtualReserveProjectRaw ??
      params.snapshot.reserveProjectRaw
  );
  const dec = params.snapshot.projectTokenDecimals || 6;
  const headroom = shortBorrowHeadroomTokenUi(params.snapshot);
  const reserveSolUi =
    Number(
      params.snapshot.virtualReserveSolRaw ?? params.snapshot.reserveSolRaw
    ) / 1e9;
  const protocol = params.protocol ?? params.snapshot.protocol ?? "v1";
  const cf = impactAwareBorrowCf({
    reserveSol: reserveSolUi,
    collateralSol: marginTokenUi * Math.max(spot, 0),
    utilization: params.snapshot.utilizationProject,
    fixedCfBps: params.snapshot.fixedCfBps,
  });
  const cfBorrowCap =
    protocol === "dusk"
      ? Number.POSITIVE_INFINITY
      : marginTokenUi *
        Math.max(
          0,
          fillableLeverageFromBorrowLoops({
            marginUi: marginTokenUi,
            cf,
            loops: 1,
            haircut: 0.92,
          }) - 1
        );
  const wantBorrow = lev <= 1.05 ? 0 : marginTokenUi * (lev - 1);
  const borrowTokenUi = Math.min(wantBorrow, headroom, cfBorrowCap);
  const leverageClippedByLiquidity =
    wantBorrow > Math.min(headroom, cfBorrowCap) + 1e-9;
  const spendTokenUi = marginTokenUi + borrowTokenUi;
  const effectiveLeverage =
    marginTokenUi > 0 ? spendTokenUi / marginTokenUi : 1;
  const collateralSolUi = quoteSellSolOutUi(
    rProj,
    rSol,
    spendTokenUi,
    dec
  );
  const execSpotSol =
    spendTokenUi > 0 && collateralSolUi > 0
      ? collateralSolUi / spendTokenUi
      : spot > 0
        ? spot
        : 0;
  return {
    marginTokenUi,
    positionTokenUi: spendTokenUi,
    borrowTokenUi,
    spendTokenUi,
    collateralSolUi,
    execSpotSol,
    leverageClippedByLiquidity,
    effectiveLeverage,
  };
}

/** @deprecated Use estimateLongOpenFlows — kept for older scripts. */
export function estimateLongOpenTokenFlows(params: {
  snapshot: OmnipairPoolSnapshot;
  collateralUi: number;
  leverage: number;
  existingCollateralUi?: number;
}): {
  collateralUi: number;
  positionUi: number;
  netWalletDebitUi: number;
  buybackUi: number;
  borrowSol: number;
} {
  const spot = params.snapshot.spotPriceSol;
  const marginSol =
    spot > 0 ? Math.max(0, params.collateralUi) * spot : 0;
  const flows = estimateLongOpenFlows({
    snapshot: params.snapshot,
    marginSol,
    leverage: params.leverage,
  });
  return {
    collateralUi: params.collateralUi,
    positionUi: flows.positionTokenUi,
    netWalletDebitUi: flows.netWalletDebitSol,
    buybackUi: flows.positionTokenUi,
    borrowSol: flows.borrowSol,
  };
}
