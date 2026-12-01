/**
 * Impact-aware & utilization-aware max leverage / margin from Omnipair docs:
 * https://docs.omnipair.fi/use-cases/leveraging
 * https://beta.omnipair.fi/docs/concepts/isolated-leverage
 * https://beta.omnipair.fi/docs/concepts/dynamic-collateral-factor
 *
 * Constraints:
 * - V2 isolated leverage: max multiple is set by size-based IM bands vs
 *   reference depth L (up to 10× when IM floors at 10%). Smaller size → higher max.
 * - V1 public-borrow CF (poolSafeCf) still gates borrow / LTV UIs — it must NOT
 *   flatten the leverage slider for tiny deposits on thin pools.
 * - Available cash reserve (R_cash = R_virtual - R_debt) caps what can be borrowed.
 */

export const PROTOCOL_MAX_LEVERAGE = 10;
export const MIN_LEVERAGE = 1;
/** Omnipair V1 max borrow CF = 85% liquidation CF × 0.95 LTV buffer. */
export const MAX_BORROW_CF = 0.8075;
/** V2 isolated-leverage IM floor → 10× ceiling when size is tiny vs L. */
export const ISOLATED_IM_FLOOR = 0.1;

/** Fraction of available cash reserve a single open can borrow against. */
export const BORROW_CASH_FRAC = 0.25;
/** Cap collateral vs that side's virtual reserve so impact CF stays usable. */
export const IMPACT_COLLATERAL_FRAC = 0.15;

export type PoolDynamicCfOptions = {
  /** Borrowed-side utilization: totalDebt / virtualReserve in [0, 1]. */
  utilization?: number;
  /** Optional pool fixed_cf_bps override from Pair account. */
  fixedCfBps?: number | null;
};

/**
 * Utilization-aware & depth-aware borrow CF (public borrow / LTV).
 * Grows smoothly with pool SOL depth and contracts as utilization rises.
 * Do NOT use this alone to cap the isolated-leverage slider.
 */
export function poolSafeCf(
  reserveSol: number,
  opts?: PoolDynamicCfOptions
): number {
  if (!(reserveSol > 0)) return 0.12;
  const util = Math.min(1, Math.max(0, opts?.utilization ?? 0));

  let baseCf: number;
  if (opts?.fixedCfBps != null && opts.fixedCfBps > 0) {
    // Fixed CF pool still applies the 5% borrow buffer.
    baseCf = Math.min(MAX_BORROW_CF, (opts.fixedCfBps / 10_000) * 0.95);
  } else {
    // Smooth logarithmic depth curve from thin devnet pools (0.5 SOL → ~0.28)
    // to deep pools (5 SOL → ~0.50, 20 SOL → ~0.64, 100+ SOL → ~0.78).
    const logDepth = Math.log10(Math.max(0.25, reserveSol) + 0.5);
    baseCf = Math.min(
      MAX_BORROW_CF,
      Math.max(0.2, 0.28 + 0.245 * logDepth)
    );
  }

  // Remaining borrow capacity shrinks as utilization approaches 100%.
  const utilScale = Math.max(0.05, 1 - util * 0.85);
  return Math.min(MAX_BORROW_CF, Math.max(0.08, baseCf * utilScale));
}

/**
 * Omnipair V2 isolated-leverage size bands (docs worked example):
 * MM = weighted 7%/12%/17% on 0–5% / 5–15% / 15%+ of reference depth L,
 * IM = MM + 3pp (floored at 10%), max multiple ≈ 1/IM.
 * Smaller `positionNotionalSol` vs `referenceDepthSol` → higher max leverage.
 */
export function sizeBasedMaxLeverage(params: {
  /** Position collateral notional in SOL terms (c). */
  positionNotionalSol: number;
  /** Reference depth L in SOL terms (≈ collateral-side cash / conservative depth). */
  referenceDepthSol: number;
}): number {
  const L = Math.max(1e-12, params.referenceDepthSol);
  const c = Math.max(0, params.positionNotionalSol);
  if (!(c > 0)) {
    // Empty size preview — allow the IM-floor ceiling until margin is entered.
    return Math.min(PROTOCOL_MAX_LEVERAGE, 1 / ISOLATED_IM_FLOOR);
  }
  const b1 = Math.min(c, 0.05 * L) * 0.07;
  const b2 = Math.min(Math.max(c - 0.05 * L, 0), 0.1 * L) * 0.12;
  const b3 = Math.max(c - 0.15 * L, 0) * 0.17;
  const mm = (b1 + b2 + b3) / c;
  const im = Math.max(mm + 0.03, ISOLATED_IM_FLOOR);
  const raw = 1 / im;
  const capped = Math.min(PROTOCOL_MAX_LEVERAGE, Math.max(MIN_LEVERAGE, raw));
  return Math.round(capped * 10) / 10;
}

/**
 * Conservative reference depth L for isolated leverage.
 * Prefer cash reserve when present; shrink with borrowed-side utilization.
 */
export function leverageReferenceDepthSol(params: {
  reserveSol: number;
  cashReserveSol?: number | null;
  utilization?: number;
}): number {
  const virtual = Math.max(0, params.reserveSol);
  const cash =
    params.cashReserveSol != null && params.cashReserveSol > 0
      ? params.cashReserveSol
      : virtual;
  const base = Math.min(virtual > 0 ? virtual : cash, cash > 0 ? cash : virtual);
  const util = Math.min(1, Math.max(0, params.utilization ?? 0));
  // Crowding / util softens L (docs: L shrinks when debt-side cash is thin).
  const utilScale = Math.max(0.25, 1 - util * 0.55);
  return Math.max(1e-9, base * utilScale);
}

/**
 * Max selectable isolated leverage for the UI slider.
 * Driven by V2 size-based IM bands — tiny deposits on thin pools can still
 * reach ~10×. Public-borrow CF is NOT applied as a hard ceiling here.
 */
export function poolMaxLeverage(
  reserveSol: number,
  opts?: PoolDynamicCfOptions & {
    /** Optional size for V2 isolated IM bands (SOL notional). */
    positionNotionalSol?: number;
    /** Optional L; defaults to utilization-adjusted reserve. */
    referenceDepthSol?: number;
    cashReserveSol?: number | null;
  }
): number {
  const L =
    opts?.referenceDepthSol != null && opts.referenceDepthSol > 0
      ? opts.referenceDepthSol
      : leverageReferenceDepthSol({
          reserveSol,
          cashReserveSol: opts?.cashReserveSol,
          utilization: opts?.utilization,
        });
  return sizeBasedMaxLeverage({
    positionNotionalSol: opts?.positionNotionalSol ?? 0,
    referenceDepthSol: L,
  });
}

export function clampLeverage(lev: number, maxLev: number): number {
  const hi = Math.max(MIN_LEVERAGE, maxLev);
  if (!(lev > 0)) return MIN_LEVERAGE;
  return Math.min(hi, Math.max(MIN_LEVERAGE, Math.round(lev * 10) / 10));
}

export type PoolMarginCapsInput = {
  direction: "long" | "short";
  leverage: number;
  spotSol: number;
  reserveSol: number;
  /** Project-token virtual reserve in UI units */
  reserveProjectUi: number;
  walletTokens: number;
  walletSol: number;
  /** Optional available cash reserves (defaults to virtual reserves when omitted). */
  cashReserveSol?: number;
  cashReserveProjectUi?: number;
  /** Optional borrowed-side utilization in [0, 1]. */
  utilization?: number;
  fixedCfBps?: number | null;
};

/**
 * Max margin the UI should offer — min(wallet, impact collateral band, borrow cash).
 */
export function poolMaxMarginUi(input: PoolMarginCapsInput): {
  maxMargin: number;
  safeCf: number;
  borrowFraction: number;
  reason: string;
} {
  const {
    direction,
    leverage,
    reserveSol,
    reserveProjectUi,
    walletTokens,
    walletSol,
    utilization,
    fixedCfBps,
  } = input;

  const cashSol =
    input.cashReserveSol != null && input.cashReserveSol >= 0
      ? input.cashReserveSol
      : reserveSol;
  const cashProj =
    input.cashReserveProjectUi != null && input.cashReserveProjectUi >= 0
      ? input.cashReserveProjectUi
      : reserveProjectUi;

  const safeCf = poolSafeCf(reserveSol, { utilization, fixedCfBps });
  const lev = Math.max(MIN_LEVERAGE, leverage);
  const borrowFraction = Math.max(0, lev - 1) / lev;
  const isOneX = borrowFraction < 1e-8;

  if (direction === "long") {
    const walletCap = Math.max(0, walletSol - 0.05);
    const impactSol =
      reserveSol > 0 ? reserveSol * IMPACT_COLLATERAL_FRAC : walletCap;
    if (isOneX) {
      const maxMargin = Math.min(walletCap, impactSol);
      return {
        maxMargin,
        safeCf,
        borrowFraction,
        reason: "1.0x SOL margin · capped vs SOL reserve (impact CF)",
      };
    }
    const bf = Math.min(borrowFraction, safeCf);
    const maxBorrowSol = Math.max(0, cashSol * BORROW_CASH_FRAC);
    const fromBorrow = bf > 0 ? maxBorrowSol / (bf * 0.9) : 0;
    const maxMargin = Math.min(walletCap, impactSol, fromBorrow);
    return {
      maxMargin,
      safeCf,
      borrowFraction,
      reason: "min(wallet SOL, reserve impact, available SOL cash)",
    };
  }

  // Short: margin in base (project token). Borrow project tokens, sell into SOL collateral.
  const walletCap = walletTokens > 0 ? walletTokens * 0.98 : 0;
  const impactTok =
    reserveProjectUi > 0
      ? reserveProjectUi * IMPACT_COLLATERAL_FRAC
      : walletCap;
  const shortCf = Math.min(safeCf * 0.85, MAX_BORROW_CF);
  if (isOneX) {
    const maxMargin = Math.min(walletCap, impactTok);
    return {
      maxMargin,
      safeCf: shortCf,
      borrowFraction,
      reason: "1.0x token margin · capped vs token reserve (impact CF)",
    };
  }
  const bf = Math.min(borrowFraction, shortCf);
  const maxBorrowTokens =
    cashProj > 0 ? cashProj * BORROW_CASH_FRAC : 0;
  const fromBorrow = bf > 0 ? maxBorrowTokens / (bf * 0.85) : 0;
  const maxMargin = Math.min(walletCap, impactTok, fromBorrow);
  return {
    maxMargin,
    safeCf: shortCf,
    borrowFraction,
    reason: "min(wallet tokens, reserve impact, available token cash)",
  };
}
