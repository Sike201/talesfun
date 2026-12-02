/**
 * Impact-aware & utilization-aware max leverage / margin from Omnipair docs:
 * https://beta.omnipair.fi/docs/concepts/isolated-leverage
 * https://beta.omnipair.fi/docs/concepts/dynamic-collateral-factor
 *
 * V2 isolated leverage (open_leverage):
 * - Margin m in the debt asset, multiplier L → borrow m(L−1), swap mL.
 * - Size-based IM bands vs reference depth; IM floors at 10% → 10× ceiling.
 * - Highest multiple ≈ 1/IM where entry equity 1/L just meets IM (idealised).
 * - Crowding charge A from the side's leverage book E can raise IM further.
 *
 * V1 public-borrow CF (poolSafeCf) still gates borrow / LTV UIs — it must NOT
 * alone flatten the isolated-leverage slider for tiny deposits.
 */

export const PROTOCOL_MAX_LEVERAGE = 10;
export const MIN_LEVERAGE = 1;
/** Omnipair V1 max borrow CF = 85% liquidation CF × 0.95 LTV buffer. */
export const MAX_BORROW_CF = 0.8075;
/** V2 isolated-leverage IM floor → 10× ceiling when size is tiny vs L. */
export const ISOLATED_IM_FLOOR = 0.1;
/** Entry buffer added to MM for IM (docs: 3 percentage points). */
export const ENTRY_BUFFER = 0.03;
/** Maintenance band edges as fractions of reference depth L. */
export const MM_BAND_LO = 0.05;
export const MM_BAND_HI = 0.15;
/** Maintenance rates on the three size bands. */
export const MM_RATE_LO = 0.07;
export const MM_RATE_MID = 0.12;
export const MM_RATE_HI = 0.17;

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
    baseCf = Math.min(MAX_BORROW_CF, (opts.fixedCfBps / 10_000) * 0.95);
  } else {
    const logDepth = Math.log10(Math.max(0.25, reserveSol) + 0.5);
    baseCf = Math.min(
      MAX_BORROW_CF,
      Math.max(0.2, 0.28 + 0.245 * logDepth)
    );
  }

  const utilScale = Math.max(0.05, 1 - util * 0.85);
  return Math.min(MAX_BORROW_CF, Math.max(0.08, baseCf * utilScale));
}

/** Weighted maintenance dollars W(c) from the three size bands. */
export function sizeBandMaintenanceWeight(
  collateral: number,
  referenceDepth: number
): number {
  const L = Math.max(1e-12, referenceDepth);
  const c = Math.max(0, collateral);
  const b1 = Math.min(c, MM_BAND_LO * L) * MM_RATE_LO;
  const b2 = Math.min(Math.max(c - MM_BAND_LO * L, 0), 0.1 * L) * MM_RATE_MID;
  const b3 = Math.max(c - MM_BAND_HI * L, 0) * MM_RATE_HI;
  return b1 + b2 + b3;
}

/** MM rate = W(c)/c (docs round up to whole bps — we keep float + ceil in bps helpers). */
export function sizeBasedMaintenanceMargin(params: {
  positionNotionalSol: number;
  referenceDepthSol: number;
}): number {
  const c = Math.max(0, params.positionNotionalSol);
  if (!(c > 0)) return MM_RATE_LO;
  return sizeBandMaintenanceWeight(c, params.referenceDepthSol) / c;
}

/**
 * Crowding potential F(E) from the docs:
 *   S(E) = W(E) + 3%·E
 *   r(E) = 10% + 0.1·(E/L − 20%)⁺
 *   F(E) = max(S(E), E·r(E))
 */
export function crowdingPotential(params: {
  bookCollateral: number;
  referenceDepthSol: number;
}): number {
  const E = Math.max(0, params.bookCollateral);
  const L = Math.max(1e-12, params.referenceDepthSol);
  if (!(E > 0)) return 0;
  const S = sizeBandMaintenanceWeight(E, L) + ENTRY_BUFFER * E;
  const over = Math.max(0, E / L - 0.2);
  const r = 0.1 + 0.1 * over;
  return Math.max(S, E * r);
}

/**
 * Admission charge A and IM for opening collateral c onto book E
 * (docs: A = max(F_after − F_before, S(c)), IM = max(MM+3%, A/c)).
 */
export function sizeBasedInitialMargin(params: {
  positionNotionalSol: number;
  referenceDepthSol: number;
  /** Gross collateral already on this side's leverage book (E). */
  sideBookCollateralSol?: number;
}): { mm: number; im: number; admission: number } {
  const c = Math.max(0, params.positionNotionalSol);
  const L = Math.max(1e-12, params.referenceDepthSol);
  const E = Math.max(0, params.sideBookCollateralSol ?? 0);
  if (!(c > 0)) {
    return { mm: MM_RATE_LO, im: ISOLATED_IM_FLOOR, admission: 0 };
  }
  const mm = sizeBandMaintenanceWeight(c, L) / c;
  const S = sizeBandMaintenanceWeight(c, L) + ENTRY_BUFFER * c;
  const Fbefore = crowdingPotential({ bookCollateral: E, referenceDepthSol: L });
  const Fafter = crowdingPotential({
    bookCollateral: E + c,
    referenceDepthSol: L,
  });
  const admission = Math.max(Fafter - Fbefore, S);
  const imFromAdmission = admission / c;
  const im = Math.max(mm + ENTRY_BUFFER, imFromAdmission, ISOLATED_IM_FLOOR);
  return { mm, im, admission };
}

/**
 * Max multiple for a *known* collateral size c (docs worked-example column).
 * Idealised: 1/IM, floored at IM≥10% → ≤10×.
 */
export function sizeBasedMaxLeverage(params: {
  positionNotionalSol: number;
  referenceDepthSol: number;
  sideBookCollateralSol?: number;
}): number {
  const c = Math.max(0, params.positionNotionalSol);
  if (!(c > 0)) {
    return Math.min(PROTOCOL_MAX_LEVERAGE, 1 / ISOLATED_IM_FLOOR);
  }
  const { im } = sizeBasedInitialMargin(params);
  const raw = 1 / im;
  const capped = Math.min(PROTOCOL_MAX_LEVERAGE, Math.max(MIN_LEVERAGE, raw));
  return Math.round(capped * 10) / 10;
}

/**
 * Solve the highest multiplier for margin m (debt-asset deposit).
 * Idealised open: collateral notional c ≈ m·L, equity fraction 1/L must meet IM(c).
 * Also respects optional cash borrow headroom (borrow = m·(L−1)).
 */
export function maxLeverageForMargin(params: {
  /** Margin / deposit in debt-asset SOL-notional terms. */
  marginSol: number;
  referenceDepthSol: number;
  sideBookCollateralSol?: number;
  /** Max debt-asset borrow available (SOL-notional). */
  borrowHeadroomSol?: number;
  /**
   * Cash/virtual reserve used to approximate CPMM open impact.
   * After a long open, equity/notional ≈ 1/L − spend/(2R); that must still clear IM.
   */
  impactReserveSol?: number;
}): number {
  const m = Math.max(0, params.marginSol);
  if (!(m > 0)) {
    return Math.min(PROTOCOL_MAX_LEVERAGE, 1 / ISOLATED_IM_FLOOR);
  }
  const Lref = Math.max(1e-12, params.referenceDepthSol);
  const E = Math.max(0, params.sideBookCollateralSol ?? 0);
  const headroom =
    params.borrowHeadroomSol != null && params.borrowHeadroomSol >= 0
      ? params.borrowHeadroomSol
      : Number.POSITIVE_INFINITY;
  const Rimpact = Math.max(1e-9, params.impactReserveSol ?? Lref);

  let best = MIN_LEVERAGE;
  // 0.1× steps match the UI slider.
  for (let tenths = PROTOCOL_MAX_LEVERAGE * 10; tenths >= 10; tenths -= 1) {
    const lev = tenths / 10;
    const borrow = m * (lev - 1);
    if (borrow > headroom + 1e-12) continue;
    const c = m * lev; // idealised post-open collateral notional
    const { im } = sizeBasedInitialMargin({
      positionNotionalSol: c,
      referenceDepthSol: Lref,
      sideBookCollateralSol: E,
    });
    // Entry equity after CPMM impact must cover IM.
    // Approx: mid-mark of filled collateral ≈ spend * R/(R+spend); debt = spend−m
    // → equity/spend ≈ m/spend − spend/(R+spend) = 1/L − L*m/(R+L*m).
    const spend = c;
    const fillRatio = Rimpact / (Rimpact + spend);
    const equityFrac = fillRatio - (lev - 1) / lev;
    // Swap fee (~30bps) + platform + EMA mark divergence vs mid — bare 0.8%
    // left the UI max above on-chain LeverageInitialMarginTooLow.
    const feeBuf = 0.03;
    if (equityFrac + 1e-9 >= im + feeBuf) {
      best = lev;
      break;
    }
  }
  return Math.round(best * 10) / 10;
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
  const utilScale = Math.max(0.25, 1 - util * 0.55);
  return Math.max(1e-9, base * utilScale);
}

/**
 * Max selectable isolated leverage for the UI slider.
 * Driven by V2 size-based IM bands. When `marginSol` is set, solves c≈m·L.
 */
export function poolMaxLeverage(
  reserveSol: number,
  opts?: PoolDynamicCfOptions & {
    /** @deprecated Prefer marginSol — treated as collateral c when marginSol omitted. */
    positionNotionalSol?: number;
    /** Debt-asset margin (SOL-notional). Enables correct c≈m·L solve. */
    marginSol?: number;
    referenceDepthSol?: number;
    cashReserveSol?: number | null;
    sideBookCollateralSol?: number;
    borrowHeadroomSol?: number;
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

  if (opts?.marginSol != null && opts.marginSol > 0) {
    return maxLeverageForMargin({
      marginSol: opts.marginSol,
      referenceDepthSol: L,
      sideBookCollateralSol: opts.sideBookCollateralSol,
      borrowHeadroomSol: opts.borrowHeadroomSol,
    });
  }

  return sizeBasedMaxLeverage({
    positionNotionalSol: opts?.positionNotionalSol ?? 0,
    referenceDepthSol: L,
    sideBookCollateralSol: opts?.sideBookCollateralSol,
  });
}

export function clampLeverage(lev: number, maxLev: number): number {
  const hi = Math.max(MIN_LEVERAGE, maxLev);
  if (!(lev > 0)) return MIN_LEVERAGE;
  return Math.min(hi, Math.max(MIN_LEVERAGE, Math.round(lev * 10) / 10));
}

/** Est. long/short liquidation spot from MM (docs health test). */
export function estimateLiquidationPriceUsd(params: {
  direction: "long" | "short";
  entryPriceUsd: number;
  leverage: number;
  /** Optional MM override; defaults to size-band MM for c≈m·L. */
  maintenanceMargin?: number;
  marginSol?: number;
  referenceDepthSol?: number;
}): number {
  const entry = Math.max(0, params.entryPriceUsd);
  const lev = Math.max(MIN_LEVERAGE, params.leverage);
  let mm = params.maintenanceMargin;
  if (mm == null) {
    const m = Math.max(0, params.marginSol ?? 0);
    const L = Math.max(1e-9, params.referenceDepthSol ?? 1);
    const c = m > 0 ? m * lev : lev; // relative size when margin unknown
    mm = sizeBasedMaintenanceMargin({
      positionNotionalSol: c,
      referenceDepthSol: L,
    });
  }
  mm = Math.min(0.95, Math.max(0.05, mm));
  // Liquidatable when (V−D)/V ≤ MM → V/D ≤ 1/(1−MM).
  // At entry V≈m·L, D≈m·(L−1) → move factor from entry.
  if (params.direction === "long") {
    // Price drop until equity/V = MM: p_liq/p_entry ≈ (L−1)/(L·(1−MM))
    const ratio = (lev - 1) / (lev * (1 - mm));
    return entry * Math.max(0, Math.min(1, ratio));
  }
  const ratio = (lev - 1) / (lev * (1 - mm));
  // Short liquidates on a rise: invert the cushion.
  const up = 1 + (1 - ratio);
  return entry * Math.max(1, up);
}

/**
 * Mark has crossed the liquidation market cap.
 * Longs and borrows liquidate when price falls through it.
 * Shorts liquidate when price rises through it.
 * A 1% band keeps a price sitting on the line from flickering.
 */
export function isPastLiquidationMcap(params: {
  direction: "long" | "short" | "borrow";
  markMcapUsd: number;
  liqMcapUsd: number | null | undefined;
}): boolean {
  const { direction, markMcapUsd, liqMcapUsd } = params;
  if (liqMcapUsd == null || !(liqMcapUsd > 0) || !(markMcapUsd > 0)) return false;
  const gap = (markMcapUsd - liqMcapUsd) / markMcapUsd;
  if (direction === "short") return gap > 0.01;
  return gap < -0.01;
}

/**
 * Debt-asset amount to repay so the position is no longer liquidatable.
 * Longs repay SOL. Shorts repay project tokens.
 * Health fails when debt ≥ collateral value × (1 − MM); equality counts,
 * so the target sits a hair inside that line.
 */
export function marginToExitLiquidation(params: {
  direction: "long" | "short";
  /** Long: token collateral. Short: SOL collateral. */
  collateralUi: number;
  /** Long: SOL debt. Short: token debt. */
  debtUi: number;
  markSpotSol: number;
  maintenanceMargin: number;
}): number | null {
  const coll = params.collateralUi;
  const debt = params.debtUi;
  const spot = params.markSpotSol;
  const mm = params.maintenanceMargin;
  if (!(coll > 0) || !(debt > 0) || !(spot > 0)) return null;
  if (!Number.isFinite(mm) || mm < 0 || mm >= 1) return null;
  const valueInDebt =
    params.direction === "short" ? coll / spot : coll * spot;
  if (!Number.isFinite(valueInDebt) || !(valueInDebt > 0)) return null;
  const cushion = Math.min(0.02, Math.max(0.005, (1 - mm) * 0.02));
  const maxDebt = valueInDebt * (1 - mm - cushion);
  if (!(debt > maxDebt)) return null;
  const need = debt - maxDebt;
  if (!Number.isFinite(need) || !(need > 0)) return null;
  return need;
}

/** Tokens to repay on a short so it is no longer liquidatable. */
export function shortTokensToExitLiquidation(params: {
  collateralSol: number;
  debtTokens: number;
  markSpotSol: number;
  maintenanceMargin: number;
}): number | null {
  return marginToExitLiquidation({
    direction: "short",
    collateralUi: params.collateralSol,
    debtUi: params.debtTokens,
    markSpotSol: params.markSpotSol,
    maintenanceMargin: params.maintenanceMargin,
  });
}

export type PoolMarginCapsInput = {
  direction: "long" | "short";
  leverage: number;
  spotSol: number;
  reserveSol: number;
  reserveProjectUi: number;
  walletTokens: number;
  walletSol: number;
  cashReserveSol?: number;
  cashReserveProjectUi?: number;
  utilization?: number;
  fixedCfBps?: number | null;
  /** Dusk isolated leverage: skip public-borrow CF flatten on margin caps. */
  protocol?: "dusk" | "v1";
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
  const dusk = input.protocol === "dusk";
  // Isolated leverage borrows against cash headroom, not public-borrow CF.
  const cfCap = dusk ? 0.95 : safeCf;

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
    const bf = Math.min(borrowFraction, cfCap);
    const maxBorrowSol = Math.max(
      0,
      cashSol * (dusk ? Math.min(0.9, BORROW_CASH_FRAC * 3.2) : BORROW_CASH_FRAC)
    );
    const fromBorrow = bf > 0 ? maxBorrowSol / (bf * 0.9) : 0;
    const maxMargin = Math.min(walletCap, impactSol, fromBorrow);
    return {
      maxMargin,
      safeCf: dusk ? cfCap : safeCf,
      borrowFraction,
      reason: dusk
        ? "min(wallet SOL, reserve impact, isolated SOL cash headroom)"
        : "min(wallet SOL, reserve impact, available SOL cash)",
    };
  }

  const walletCap = walletTokens > 0 ? walletTokens * 0.98 : 0;
  const impactTok =
    reserveProjectUi > 0
      ? reserveProjectUi * IMPACT_COLLATERAL_FRAC
      : walletCap;
  const shortCf = dusk
    ? 0.95
    : Math.min(safeCf * 0.85, MAX_BORROW_CF);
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
    cashProj > 0
      ? cashProj * (dusk ? Math.min(0.9, BORROW_CASH_FRAC * 3.2) : BORROW_CASH_FRAC)
      : 0;
  const fromBorrow = bf > 0 ? maxBorrowTokens / (bf * 0.85) : 0;
  const maxMargin = Math.min(walletCap, impactTok, fromBorrow);
  return {
    maxMargin,
    safeCf: shortCf,
    borrowFraction,
    reason: dusk
      ? "min(wallet tokens, reserve impact, isolated token cash headroom)"
      : "min(wallet tokens, reserve impact, available token cash)",
  };
}
