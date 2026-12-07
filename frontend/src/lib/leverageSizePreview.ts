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
import { maxSettlementLeverage } from "./duskSellLimit";
import {
  BORROW_CASH_FRAC,
  MAX_BORROW_CF,
  leverageReferenceDepthSol,
  maxLeverageForMargin,
  poolSafeCf,
  sizeBasedInitialMargin,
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

/** SOL per token the program uses when it tests a new position. */
function admissionMarkSol(
  direction: "long" | "short",
  spot: number,
  ema: number | undefined
): number {
  const spotOk = spot > 0 ? spot : 0;
  const emaOk = ema && ema > 0 ? ema : 0;
  if (spotOk > 0 && emaOk > 0) {
    // A long is hurt by a cheaper token; a short is hurt by a dearer one.
    return direction === "long" ? Math.min(spotOk, emaOk) : Math.max(spotOk, emaOk);
  }
  return spotOk || emaOk;
}

/** CPMM out, fee in bps, integer reserves. Fee stays in the pool. */
function cpmmOut(
  reserveIn: bigint,
  reserveOut: bigint,
  amountIn: bigint,
  feeBps: number
): bigint {
  if (amountIn <= BigInt(0) || reserveIn <= BigInt(0) || reserveOut <= BigInt(0)) {
    return BigInt(0);
  }
  const fee = BigInt(Math.min(2_000, Math.max(0, Math.round(feeBps))));
  const net = (amountIn * (BigInt(10_000) - fee)) / BigInt(10_000);
  if (net <= BigInt(0)) return BigInt(0);
  return (reserveOut * net) / (reserveIn + net);
}

/**
 * Dusk marks new collateral at the risk EMA, not at the marginal spot the
 * swap just printed. Value the fill at that mark and require
 * equity / mark ≥ the pool's initial margin plus its settlement divergence.
 */
function markClearsInitialMargin(params: {
  direction: "long" | "short";
  marginUi: number;
  leverage: number;
  reserveSolRaw: bigint;
  reserveProjectRaw: bigint;
  projectDecimals: number;
  spot: number;
  feeBps: number;
  settlementBps: number;
  referenceDepthSol: number;
  sideBookCollateralSol?: number;
}): boolean {
  const levBps = BigInt(Math.round(params.leverage * 10_000));
  if (levBps <= BigInt(10_000)) return true;
  const dec = Math.max(0, params.projectDecimals);
  const scale = 10 ** dec;
  let valueRaw: bigint;
  let debt: bigint;
  let collateralSol: number;
  if (params.direction === "long") {
    const marginRaw = BigInt(Math.floor(params.marginUi * 1e9));
    if (marginRaw <= BigInt(0)) return false;
    const spend = (marginRaw * levBps) / BigInt(10_000);
    debt = spend - marginRaw;
    const tokOut = cpmmOut(
      params.reserveSolRaw,
      params.reserveProjectRaw,
      spend,
      params.feeBps
    );
    if (tokOut <= BigInt(0) || tokOut >= params.reserveProjectRaw) return false;
    const mark = Math.max(params.spot, 0);
    if (!(mark > 0)) return false;
    // tok atoms → UI → SOL at the program mark → lamports.
    const valueSol = (Number(tokOut) / scale) * mark;
    valueRaw = BigInt(Math.max(0, Math.floor(valueSol * 1e9)));
    collateralSol = valueSol;
  } else {
    const marginRaw = BigInt(Math.floor(params.marginUi * scale));
    if (marginRaw <= BigInt(0)) return false;
    const spend = (marginRaw * levBps) / BigInt(10_000);
    debt = spend - marginRaw;
    const solOut = cpmmOut(
      params.reserveProjectRaw,
      params.reserveSolRaw,
      spend,
      params.feeBps
    );
    if (solOut <= BigInt(0) || solOut >= params.reserveSolRaw) return false;
    const mark = Math.max(params.spot, 0);
    if (!(mark > 0)) return false;
    // Debt is project tokens. Mark it in lamports at the short's risk price.
    const debtSol = (Number(debt) / scale) * mark;
    debt = BigInt(Math.max(0, Math.floor(debtSol * 1e9)));
    valueRaw = solOut;
    collateralSol = Number(solOut) / 1e9;
  }
  if (valueRaw <= debt || !(collateralSol > 0)) return false;
  const { im } = sizeBasedInitialMargin({
    positionNotionalSol: collateralSol,
    referenceDepthSol: params.referenceDepthSol,
    sideBookCollateralSol: params.sideBookCollateralSol,
  });
  // IM rounds up to whole bps; the closeout test rounds equity down.
  const imBps = Math.ceil(im * 10_000 - 1e-9);
  const settlement = Math.max(0, Math.round(params.settlementBps));
  const equityBps = Number(((valueRaw - debt) * BigInt(10_000)) / valueRaw);
  return equityBps >= imBps + settlement;
}

/**
 * Highest leverage that fits this deposit (Omnipair "Max that fits"):
 * size-band IM ∩ cash headroom ∩ round-trip closeout on the live curve
 * ∩ (V1 only) recursive CF.
 * Recomputed from the deposit: a larger SOL/token amount clears a lower multiple.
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
  const dec = params.snapshot.projectTokenDecimals || 6;
  const cashProject =
    Number(
      params.snapshot.cashReserveProjectRaw ?? params.snapshot.reserveProjectRaw
    ) /
    10 ** dec;
  const spot = admissionMarkSol(
    params.direction,
    params.snapshot.spotPriceSol,
    params.snapshot.emaPriceSol
  );
  const util =
    params.direction === "long"
      ? params.snapshot.utilizationSol
      : params.snapshot.utilizationProject;
  const marginSol = params.direction === "long" ? m : m * spot;
  const headroomSol =
    params.direction === "long"
      ? longBorrowHeadroomSol(params.snapshot)
      : shortBorrowHeadroomTokenUi(params.snapshot) * spot;
  const curveDepth = leverageReferenceDepthSol({
    reserveSol,
    cashReserveSol,
    utilization: util,
  });
  // Docs: L starts at collateral-side cash and shrinks when debt-side cash is thinner.
  const collCashSol =
    params.direction === "long" ? cashProject * spot : cashReserveSol;
  const debtCashSol =
    params.direction === "long" ? cashReserveSol : cashProject * spot;
  const depthFromCash =
    collCashSol > 0
      ? collCashSol * (Math.min(debtCashSol, collCashSol) / collCashSol)
      : curveDepth;
  const L = Math.max(1e-9, Math.min(curveDepth, depthFromCash));
  const sideBook =
    params.direction === "long"
      ? Number(params.snapshot.leverageQuoteCollateralSol ?? 0)
      : Number(params.snapshot.leverageBaseCollateralSol ?? 0);
  const reserveSolRaw = BigInt(
    params.snapshot.cashReserveSolRaw ?? params.snapshot.reserveSolRaw ?? "0"
  );
  const reserveProjectRaw = BigInt(
    params.snapshot.cashReserveProjectRaw ??
      params.snapshot.reserveProjectRaw ??
      "0"
  );
  const feeBps = params.snapshot.swapFeeBps ?? 30;
  const sizeFit = maxLeverageForMargin({
    marginSol,
    referenceDepthSol: L,
    sideBookCollateralSol: sideBook > 0 ? sideBook : undefined,
    borrowHeadroomSol: headroomSol,
    impactReserveSol: Math.max(1e-9, reserveSol),
  });

  let roundTripFit = 1;
  for (let tenths = 100; tenths >= 10; tenths -= 1) {
    const lev = tenths / 10;
    if (lev > sizeFit + 1e-9) continue;
    const borrowSol = marginSol * (lev - 1);
    if (borrowSol > headroomSol + 1e-12) continue;
    if (
      markClearsInitialMargin({
        direction: params.direction,
        marginUi: m,
        leverage: lev,
        reserveSolRaw,
        reserveProjectRaw,
        projectDecimals: dec,
        spot,
        feeBps,
        settlementBps: params.snapshot.settlementDivergenceBps ?? 0,
        referenceDepthSol: L,
        sideBookCollateralSol: sideBook > 0 ? sideBook : undefined,
      })
    ) {
      roundTripFit = lev;
      break;
    }
  }

  const settleFit = maxSettlementLeverage({
    direction: params.direction,
    marginUi: m,
    snapshot: params.snapshot,
  });
  if (params.protocol === "v1") {
    const cf = impactAwareBorrowCf({
      reserveSol,
      collateralSol: marginSol,
      utilization: util,
      fixedCfBps: params.snapshot.fixedCfBps,
    });
    const cfCeil = recursiveCfLeverageCeiling(cf);
    return Math.max(1, Math.min(roundTripFit, sizeFit, cfCeil, settleFit));
  }
  return Math.max(1, Math.min(roundTripFit, sizeFit, settleFit));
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
  // V2 open_leverage: borrow m(L−1), clipped by cash (and, on V1, recursive CF).
  const cfBorrowCap =
    protocol === "dusk"
      ? Number.POSITIVE_INFINITY
      : marginSol * Math.max(0, recursiveCfLeverageCeiling(cf) - 1);
  const wantBorrow = lev <= 1.05 ? 0 : marginSol * (lev - 1);
  const borrowSol = Math.min(wantBorrow, headroom, cfBorrowCap);
  const leverageClippedByLiquidity =
    wantBorrow > Math.min(headroom, cfBorrowCap) + 1e-12;
  const spendSol = marginSol + borrowSol;
  const effectiveLeverage =
    marginSol > 0 ? spendSol / marginSol : 1;
  // Dusk opens with one swap of margin + borrow on the live reserves, at the pool fee.
  if (protocol === "dusk") {
    const out = cpmmOut(
      BigInt(params.snapshot.virtualReserveSolRaw ?? params.snapshot.reserveSolRaw),
      BigInt(
        params.snapshot.virtualReserveProjectRaw ?? params.snapshot.reserveProjectRaw
      ),
      BigInt(Math.floor(spendSol * 1e9)),
      params.snapshot.swapFeeBps ?? 30
    );
    const positionTokenUi = Number(out) / 10 ** dec;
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
      : marginTokenUi * Math.max(0, recursiveCfLeverageCeiling(cf) - 1);
  const wantBorrow = lev <= 1.05 ? 0 : marginTokenUi * (lev - 1);
  const borrowTokenUi = Math.min(wantBorrow, headroom, cfBorrowCap);
  const leverageClippedByLiquidity =
    wantBorrow > Math.min(headroom, cfBorrowCap) + 1e-9;
  const spendTokenUi = marginTokenUi + borrowTokenUi;
  const effectiveLeverage =
    marginTokenUi > 0 ? spendTokenUi / marginTokenUi : 1;
  const collateralSolUi =
    protocol === "dusk"
      ? Number(
          cpmmOut(
            BigInt(
              params.snapshot.virtualReserveProjectRaw ??
                params.snapshot.reserveProjectRaw
            ),
            BigInt(
              params.snapshot.virtualReserveSolRaw ?? params.snapshot.reserveSolRaw
            ),
            BigInt(Math.floor(spendTokenUi * 10 ** dec)),
            params.snapshot.swapFeeBps ?? 30
          )
        ) / 1e9
      : quoteSellSolOutUi(rProj, rSol, spendTokenUi, dec);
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
