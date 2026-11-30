/**
 * Long open preview: deposit tokens → borrow SOL → buy more tokens → re-deposit.
 * Wallet / Phantom token debit ≈ the deposit (bought tokens are re-posted as collateral).
 */
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import { poolSafeCf } from "./poolMaxLeverage";

export type LongOpenTokenFlows = {
  /** Tokens deposited as margin from the wallet. */
  collateralUi: number;
  /** Target notional exposure: (existing + deposit) × leverage. */
  positionUi: number;
  /** Expected wallet debit ≈ deposit (buyback is re-collateralized). */
  netWalletDebitUi: number;
  /** Tokens expected from spending borrowed SOL on a buy (pre-slippage estimate). */
  buybackUi: number;
  /** SOL borrowed against collateral (spent on buy, not kept). */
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
  const spot = params.snapshot.spotPriceSol;
  const reserveSol = Number(params.snapshot.reserveSolRaw) / 1e9;
  const borrowFraction = Math.max(0, lev - 1) / lev;
  const safeCf = poolSafeCf(reserveSol);
  const collValueSol = (existing + coll) * Math.max(spot, 0);
  const borrowSol =
    lev <= 1.05 || !(spot > 0)
      ? 0
      : collValueSol * Math.min(borrowFraction, safeCf) * 0.75;
  const buybackUi = spot > 0 ? borrowSol / spot : 0;
  return {
    collateralUi: coll,
    positionUi,
    netWalletDebitUi: coll,
    buybackUi,
    borrowSol,
  };
}
