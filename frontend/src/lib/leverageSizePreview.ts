/**
 * Omnipair / Dusk isolated leverage sizing (docs + dusk-sdk README):
 * - Long: margin in quote (SOL), borrow quote, swap margin+borrow → base collateral.
 * - Short: margin in base (TOKEN), borrow base, swap margin+borrow → quote collateral.
 * Close settles residual back in the debt/funding token.
 */
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import { poolSafeCf } from "./poolMaxLeverage";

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
};

export function estimateLongOpenFlows(params: {
  snapshot: OmnipairPoolSnapshot;
  marginSol: number;
  leverage: number;
}): LongOpenFlows {
  const marginSol = Math.max(0, params.marginSol);
  const lev = Math.max(1, params.leverage);
  const spot = params.snapshot.spotPriceSol;
  const reserveSol = Number(params.snapshot.reserveSolRaw) / 1e9;
  const safeCf = poolSafeCf(reserveSol);
  // Single-pass V1 underwriting: borrow ≤ margin × CF (Dusk open_leverage does this atomically).
  const maxBorrow = marginSol * Math.min(safeCf, 0.84) * 0.9;
  const wantBorrow = lev <= 1.05 ? 0 : marginSol * (lev - 1);
  const borrowSol = Math.min(wantBorrow, maxBorrow);
  const spendSol = marginSol + borrowSol;
  const positionTokenUi = spot > 0 ? spendSol / spot : 0;
  return {
    marginSol,
    positionTokenUi,
    borrowSol,
    spendSol,
    netWalletDebitSol: marginSol,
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
