/**
 * Preview helpers so leverage UI numbers match what Phantom simulates.
 *
 * Long open is one tx: post collateral → borrow SOL → buy project tokens.
 * Phantom's token line is the **net** wallet change:
 *   netDebit ≈ collateralPosted − tokensBoughtWithBorrow
 */
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import { poolSafeCf } from "./poolMaxLeverage";

function quoteBuyTokenOutCpmm(
  reserveSolRaw: bigint,
  reserveProjectRaw: bigint,
  amountInSolRaw: bigint
): bigint {
  if (amountInSolRaw <= BigInt(0)) return BigInt(0);
  const denom = reserveSolRaw + amountInSolRaw;
  if (denom <= BigInt(0)) return BigInt(0);
  return (reserveProjectRaw * amountInSolRaw) / denom;
}

export type LongOpenTokenFlows = {
  /** Tokens posted as collateral this tx (gross debit before buyback). */
  collateralUi: number;
  /** SOL borrowed (attempt 0 sizing — same as lending). */
  borrowSol: number;
  /** Project tokens expected from spending borrowed SOL (after ~3% fee haircut). */
  buybackUi: number;
  /**
   * Net project-token wallet change magnitude (positive = tokens leaving wallet).
   * Phantom shows approximately -netWalletDebitUi.
   */
  netWalletDebitUi: number;
  /** Position notional after open ≈ (existing + collateral) × leverage. */
  positionUi: number;
};

/**
 * Mirror `sendOmnipairLeverageStepTx` long sizing (attempt 0) for UI/Phantom parity.
 */
export function estimateLongOpenTokenFlows(params: {
  snapshot: OmnipairPoolSnapshot;
  /** Tokens posted from wallet this tx. */
  collateralUi: number;
  leverage: number;
  /** Already-locked project collateral (UI), if any. */
  existingCollateralUi?: number;
}): LongOpenTokenFlows {
  const {
    snapshot,
    collateralUi,
    leverage,
    existingCollateralUi = 0,
  } = params;
  const lev = Math.max(1, leverage);
  const spot = snapshot.spotPriceSol;
  const dec = Math.max(0, snapshot.projectTokenDecimals || 6);
  const reserveSol = Number(snapshot.reserveSolRaw) / 1e9;
  const borrowFraction = Math.max(0, lev - 1) / lev;
  const safeCf = poolSafeCf(reserveSol);
  const existing = Math.max(0, existingCollateralUi);
  const coll = Math.max(0, collateralUi);

  const totalCollUi = existing + coll;
  const positionUi = totalCollUi * lev;
  if (!(coll > 0) || !(spot > 0) || borrowFraction < 1e-8) {
    return {
      collateralUi: coll,
      borrowSol: 0,
      buybackUi: 0,
      netWalletDebitUi: coll,
      positionUi,
    };
  }

  const collValueSol = totalCollUi * spot;
  const borrowSol =
    collValueSol * Math.min(borrowFraction, safeCf) * 0.75;
  if (!(borrowSol > 0)) {
    return {
      collateralUi: coll,
      borrowSol: 0,
      buybackUi: 0,
      netWalletDebitUi: coll,
      positionUi,
    };
  }

  const borrowRaw = BigInt(Math.floor(borrowSol * 1e9));
  const rSol = BigInt(snapshot.reserveSolRaw);
  const rProj = BigInt(snapshot.reserveProjectRaw);
  const expectedOut = quoteBuyTokenOutCpmm(rSol, rProj, borrowRaw);
  // Same haircut as buildOmnipairSwapIxs buy path before user slippage.
  const afterFee = (expectedOut * BigInt(9700)) / BigInt(10_000);
  const buybackUi = Number(afterFee) / 10 ** dec;
  const netWalletDebitUi = Math.max(0, coll - buybackUi);

  return {
    collateralUi: coll,
    borrowSol,
    buybackUi,
    netWalletDebitUi,
    positionUi,
  };
}
