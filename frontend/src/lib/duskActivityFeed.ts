import type { CanonicalTradeSide } from "@/lib/persistCanonicalTrade";

const WSOL = "So11111111111111111111111111111111111111112";
const DEFAULT_BASE = "https://api.dusk.omnipair.fi/api/dusk/v1";

export type DuskActivityRow = {
  mint: string;
  signature: string;
  side: CanonicalTradeSide;
  wallet: string;
  sol_amount_raw: string;
  token_amount_raw: string;
  price_sol: number;
  timestamp: string;
  source: "omnipair";
};

type RawEvent = {
  eventName?: string;
  signature?: string;
  time?: string;
  blockTime?: string;
  timestamp?: string;
  payload?: Record<string, unknown>;
};

type Envelope = {
  success?: boolean;
  data?: { events?: RawEvent[]; pagination?: { nextCursor?: string | null; hasMore?: boolean } };
  deployment?: { network?: string; programId?: string };
};

function apiBase(): string {
  const explicit = (
    process.env.DUSK_CHART_URL ||
    process.env.NEXT_PUBLIC_DUSK_CHART_URL ||
    ""
  ).trim();
  return (explicit || DEFAULT_BASE).replace(/\/$/, "");
}

function sameCluster(network: string): boolean {
  const want = (process.env.NEXT_PUBLIC_NETWORK || "devnet").trim().toLowerCase();
  const got = network.trim().toLowerCase();
  const mainnet = (value: string) => value === "mainnet" || value === "mainnet-beta";
  if (mainnet(want)) return mainnet(got);
  return got === want;
}

function expectedProgramId(): string {
  return (
    process.env.DUSK_PROGRAM_ID ||
    process.env.NEXT_PUBLIC_DUSK_PROGRAM_ID ||
    ""
  ).trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function positiveInt(value: unknown): string | null {
  const text = asString(value).trim();
  if (!/^(0|[1-9]\d*)$/.test(text) || text === "0") return null;
  return text;
}

function eventTime(event: RawEvent): string | null {
  const raw = event.time || event.blockTime || event.timestamp;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Nested swap on a leverage event, or the swap event itself. */
function swapFields(payload: Record<string, unknown>): {
  amountIn: string;
  amountOut: string;
  assetInSide: number;
} | null {
  const nested = asRecord(payload.swap) ?? payload;
  const amountIn = positiveInt(nested.amount_in);
  const amountOut = positiveInt(nested.amount_out);
  const side = Number(nested.asset_in_side);
  if (!amountIn || !amountOut || (side !== 0 && side !== 1)) return null;
  return { amountIn, amountOut, assetInSide: side };
}

function sideFor(eventName: string, payload: Record<string, unknown>, mint: string, assetInSide: number): CanonicalTradeSide | null {
  const debt = asString(payload.debt_asset_mint);
  if (eventName === "LeveragePositionOpened") {
    if (debt === WSOL) return "long";
    if (debt === mint) return "short";
    return assetInSide === 1 ? "long" : "short";
  }
  if (eventName === "LeveragePositionClosed") {
    if (debt === WSOL) return "close_long";
    if (debt === mint) return "close_short";
    return assetInSide === 0 ? "close_long" : "close_short";
  }
  if (eventName.includes("Liquidat")) return "liquidate";
  const origin = asString(asRecord(payload.origin)?.variant);
  if (origin === "LeverageOpen") return assetInSide === 1 ? "long" : "short";
  if (origin === "LeverageClose") return assetInSide === 0 ? "close_long" : "close_short";
  if (eventName === "SwapExecuted") return assetInSide === 1 ? "buy" : "sell";
  return null;
}

function walletOf(payload: Record<string, unknown>): string {
  const meta = asRecord(payload.metadata);
  return (
    asString(payload.owner) ||
    asString(payload.trader) ||
    asString(payload.actor) ||
    asString(meta?.signer)
  );
}

/**
 * One activity row per transaction. A leverage open emits both
 * LeveragePositionOpened and SwapExecuted; the position event keeps the label.
 */
export function rowsFromDuskEvents(events: RawEvent[], mint: string): DuskActivityRow[] {
  const bySig = new Map<string, RawEvent[]>();
  for (const event of events) {
    const signature = asString(event.signature);
    if (!signature || !event.payload) continue;
    const list = bySig.get(signature) ?? [];
    list.push(event);
    bySig.set(signature, list);
  }

  const rows: DuskActivityRow[] = [];
  for (const [signature, group] of bySig) {
    const primary =
      group.find((event) => event.eventName === "LeveragePositionOpened") ??
      group.find((event) => event.eventName === "LeveragePositionClosed") ??
      group.find((event) => event.eventName?.includes("Liquidat")) ??
      group.find((event) => event.eventName === "SwapExecuted");
    if (!primary?.payload || !primary.eventName) continue;
    const stamp = eventTime(primary);
    if (!stamp) continue;
    const amounts = swapFields(primary.payload) ?? swapFields(group.find((event) => event.eventName === "SwapExecuted")?.payload ?? {});
    if (!amounts) continue;
    const side = sideFor(primary.eventName, primary.payload, mint, amounts.assetInSide);
    if (!side) continue;
    const solIsIn = amounts.assetInSide === 1;
    const solRaw = solIsIn ? amounts.amountIn : amounts.amountOut;
    const tokenRaw = solIsIn ? amounts.amountOut : amounts.amountIn;
    const sol = Number(solRaw);
    const token = Number(tokenRaw);
    const price = Number.isFinite(sol) && Number.isFinite(token) && token > 0 ? sol / token : 0;
    rows.push({
      mint,
      signature,
      side,
      wallet: walletOf(primary.payload),
      sol_amount_raw: solRaw,
      token_amount_raw: tokenRaw,
      price_sol: Number.isFinite(price) && price > 0 ? price : 0,
      timestamp: stamp,
      source: "omnipair",
    });
  }
  return rows.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

async function fetchPage(market: string, cursor: string | null): Promise<Envelope | null> {
  const url = new URL(`${apiBase()}/history/events`);
  url.searchParams.set("market", market);
  url.searchParams.set("limit", "100");
  if (cursor) url.searchParams.set("cursor", cursor);
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return null;
  return (await response.json()) as Envelope;
}

/**
 * Graduated-market activity from Dusk event history.
 * Returns null when the API or deployment does not match this app, so the
 * caller keeps the Supabase rows.
 */
export async function fetchDuskActivity(input: {
  market: string;
  mint: string;
}): Promise<DuskActivityRow[] | null> {
  const events: RawEvent[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 4; page += 1) {
    let body: Envelope | null;
    try {
      body = await fetchPage(input.market, cursor);
    } catch {
      return null;
    }
    if (!body || body.success === false || !body.data?.events || !body.deployment) return null;
    if (!sameCluster(body.deployment.network || "")) return null;
    const programId = expectedProgramId();
    if (programId && body.deployment.programId !== programId) return null;
    events.push(...body.data.events);
    const next = body.data.pagination?.nextCursor;
    if (!body.data.pagination?.hasMore || !next) break;
    cursor = next;
  }
  return rowsFromDuskEvents(events, input.mint);
}
