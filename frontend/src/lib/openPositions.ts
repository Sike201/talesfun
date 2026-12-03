/**
 * Client-side open leverage / borrow positions for Positions tab + panel.
 * Persists per mint so the Positions feed stays visible after refresh.
 */

export type OpenPositionKind = "trade" | "loan";

export type OpenLeveragePosition = {
  id: string;
  mint: string;
  wallet: string;
  /** trade = leverage long/short; loan = borrow against collateral */
  kind: OpenPositionKind;
  direction: "long" | "short";
  leverage: number;
  marginUi: number;
  entrySpotSol: number;
  entrySolUsd: number;
  signature: string;
  openedAt: string;
  /** Borrow size in SOL (loans) */
  borrowSolUi?: number;
  /** Exact raw collateral posted by this specific position (for isolated partial close) */
  collateralRaw?: string;
  /** Exact raw debt opened by this specific position (for isolated partial close) */
  debtRaw?: string;
  /** Dusk V2 leverage positionId pubkey (base58) — required for dusk close. */
  positionId?: string;
  /** dusk | v1 — which close path to use */
  protocol?: "dusk" | "v1";
};

const STORAGE_KEY = "tales:open-positions:v1";

function readAll(): OpenLeveragePosition[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as OpenLeveragePosition[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map(p => ({
      ...p,
      kind: p.kind === "loan" ? "loan" : "trade",
    }));
  } catch {
    return [];
  }
}

function writeAll(rows: OpenLeveragePosition[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(rows.slice(0, 200)));
  } catch {
    /* ignore quota */
  }
}

export function listOpenPositions(mint?: string): OpenLeveragePosition[] {
  const all = readAll();
  if (!mint) return all;
  return all.filter(p => p.mint === mint);
}

export function upsertOpenPosition(
  pos: Omit<OpenLeveragePosition, "id" | "openedAt" | "kind"> & {
    id?: string;
    openedAt?: string;
    kind?: OpenPositionKind;
    borrowSolUi?: number;
  }
): OpenLeveragePosition {
  const kind: OpenPositionKind = pos.kind ?? "trade";
  const row: OpenLeveragePosition = {
    id: pos.id ?? `${pos.signature || Date.now()}`,
    mint: pos.mint,
    wallet: pos.wallet,
    kind,
    direction: pos.direction,
    leverage: pos.leverage,
    marginUi: pos.marginUi,
    entrySpotSol: pos.entrySpotSol,
    entrySolUsd: pos.entrySolUsd,
    signature: pos.signature,
    openedAt: pos.openedAt ?? new Date().toISOString(),
    borrowSolUi: pos.borrowSolUi,
    collateralRaw: pos.collateralRaw,
    debtRaw: pos.debtRaw,
    positionId: pos.positionId,
    protocol: pos.protocol,
  };
  // Keep borrow vs leverage isolated in storage. Prefer positionId when present so
  // multiple Dusk PDAs of the same kind don't clobber each other.
  const rest = readAll().filter(p => {
    if (row.positionId && p.positionId) {
      return p.positionId !== row.positionId;
    }
    if (row.id && p.id === row.id) return false;
    return !(
      p.mint === row.mint &&
      p.wallet === row.wallet &&
      p.direction === row.direction &&
      (p.kind ?? "trade") === kind &&
      !p.positionId
    );
  });
  writeAll([row, ...rest]);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("tales:positions-changed", { detail: { mint: row.mint } })
    );
  }
  return row;
}

export function dismissOpenPosition(id: string) {
  writeAll(readAll().filter(p => p.id !== id));
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("tales:positions-changed", { detail: {} }));
  }
}

/**
 * Deposit leverage: (margin + debt) / margin.
 * Dusk does not update `marginAmount` or `multiplierBps` when more margin is
 * added, so this stays at the opening multiple. Prefer
 * `effectiveLeverageFromExposure` for a live position.
 */
export function effectiveLeverageFromParts(params: {
  marginUi: number;
  debtUi: number;
}): number {
  const marginUi = params.marginUi;
  const debtUi = params.debtUi;
  if (!(marginUi > 0) || !Number.isFinite(marginUi)) return 0;
  if (!(debtUi > 0) || !Number.isFinite(debtUi)) return 1;
  return (marginUi + debtUi) / marginUi;
}

function rawToUi(raw: string | undefined, decimals: number): number {
  let v = BigInt(0);
  try {
    v = BigInt(raw || "0");
  } catch {
    return 0;
  }
  if (v <= BigInt(0)) return 0;
  let scale = BigInt(1);
  for (let i = 0; i < Math.max(0, decimals); i++) scale *= BigInt(10);
  return Number(v / scale) + Number(v % scale) / Number(scale);
}

/**
 * Mark leverage in the debt token: collateral value / equity.
 * A 1x top-up adds collateral and leaves debt unchanged, so this falls.
 * Equity at or below zero is treated as maxed out.
 */
export function effectiveLeverageFromExposure(params: {
  collateralValueUi: number;
  debtUi: number;
}): number {
  const collateral = params.collateralValueUi;
  const debt = params.debtUi;
  if (!(collateral > 0) || !Number.isFinite(collateral)) return 0;
  if (!(debt > 0) || !Number.isFinite(debt)) return 1;
  const equity = collateral - debt;
  if (!(equity > 0)) return 50;
  return collateral / equity;
}

/** Mid-price leverage from a Dusk PDA when a swap quote is not ready yet. */
export function duskMarkLeverage(params: {
  direction: "long" | "short";
  collateralRaw?: string;
  debtRaw?: string;
  spotSol: number;
  projectDecimals: number;
}): number {
  if (!(params.spotSol > 0)) return 0;
  const dec = params.projectDecimals || 9;
  if (params.direction === "long") {
    return effectiveLeverageFromExposure({
      collateralValueUi: rawToUi(params.collateralRaw, dec) * params.spotSol,
      debtUi: rawToUi(params.debtRaw, 9),
    });
  }
  return effectiveLeverageFromExposure({
    collateralValueUi: rawToUi(params.collateralRaw, 9) / params.spotSol,
    debtUi: rawToUi(params.debtRaw, dec),
  });
}

/**
 * Mark-to-market **equity** (USD), not notional.
 *
 * Omnipair isolated leverage: entry equity ≈ margin m; at spot ratio r = spot/entry,
 * equity ≈ m · (1 + L · (r − 1)) for longs and m · (1 + L · (1 − r)) for shorts
 * (idealised; fees/impact omitted). Cost basis is margin, so PnL% matches the move
 * amplified by L — never inflate entry by L (that made PnL look L× too large).
 *
 * marginUi: long = SOL (quote), short = project tokens (base).
 */
export function markPositionValueUsd(
  pos: Pick<
    OpenLeveragePosition,
    "direction" | "leverage" | "marginUi" | "entrySpotSol" | "entrySolUsd"
  >,
  spotSol: number
): { entryUsd: number; markUsd: number } {
  const L = Math.max(1, pos.leverage || 1);
  const solUsd = pos.entrySolUsd > 0 ? pos.entrySolUsd : 0;
  const entryUsd =
    pos.direction === "long"
      ? pos.marginUi * solUsd
      : pos.marginUi * Math.max(0, pos.entrySpotSol) * solUsd;
  const ratio =
    pos.entrySpotSol > 0 && spotSol > 0 ? spotSol / pos.entrySpotSol : 1;
  const equityMult =
    pos.direction === "long"
      ? 1 + L * (ratio - 1)
      : 1 + L * (1 - ratio);
  const markUsd = entryUsd * equityMult;
  return { entryUsd, markUsd: Math.max(0, markUsd) };
}
