/**
 * Omnipair / Dusk isolated leverage sizing (docs + dusk-sdk README):
 * - Long: margin in quote (SOL), borrow quote, swap margin+borrow → base collateral.
 * - Short: margin in base (TOKEN), borrow base, swap margin+borrow → quote collateral.
 * Close settles residual back in the debt/funding token.
 */
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import { poolSafeCf } from "./poolMaxLeverage";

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
  const afterUtil = (outRaw * BigInt(18)) / BigInt(100);
  const afterFee = (afterUtil * BigInt(9700)) / BigInt(10_000);
  return Number(afterFee) / 1e9;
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
};

export function estimateLongOpenFlows(params: {
  snapshot: OmnipairPoolSnapshot;
  marginSol: number;
  leverage: number;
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
  const reserveSol = Number(rSol) / 1e9;
  const dec = params.snapshot.projectTokenDecimals || 6;
  const safeCf = poolSafeCf(reserveSol, {
    utilization: params.snapshot.utilizationSol,
    fixedCfBps: params.snapshot.fixedCfBps,
  });
  const cf = Math.min(safeCf, 0.8075);
  const maxBorrow = marginSol * cf * 0.92;
  const wantBorrow = lev <= 1.05 ? 0 : marginSol * (lev - 1);
  const borrowSol = Math.min(wantBorrow, maxBorrow);
  const spendSol = marginSol + borrowSol;
  // Sequential CPMM legs (margin buy then borrow buy) — matches open tx + Phantom fill.
  const marginTok = quoteBuyTokenOutUi(rSol, rProj, marginSol, dec);
  const rSolAfter = rSol + BigInt(Math.floor(marginSol * 1e9));
  const rProjAfter =
    rProj -
    BigInt(Math.max(0, Math.floor(marginTok * 10 ** dec)));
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
