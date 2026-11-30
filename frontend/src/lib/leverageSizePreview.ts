/**
 * Long open preview: deposit tokens → long.
 * Wallet / Phantom token debit equals the deposit (no buyback swap).
 */
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";

export type LongOpenTokenFlows = {
  /** Tokens deposited as collateral (= Phantom debit). */
  collateralUi: number;
  /** Notional exposure shown in UI: deposit × leverage. */
  positionUi: number;
  /** Same as collateral — kept for callers that used netWalletDebitUi. */
  netWalletDebitUi: number;
  buybackUi: number;
  borrowSol: number;
};

export function estimateLongOpenTokenFlows(params: {
  snapshot: OmnipairPoolSnapshot;
  collateralUi: number;
  leverage: number;
  existingCollateralUi?: number;
}): LongOpenTokenFlows {
  const coll = Math.max(0, params.collateralUi);
  const lev = Math.max(1, params.leverage);
  const existing = Math.max(0, params.existingCollateralUi ?? 0);
  const positionUi = (existing + coll) * lev;
  return {
    collateralUi: coll,
    positionUi,
    netWalletDebitUi: coll,
    buybackUi: 0,
    borrowSol: 0,
  };
}
