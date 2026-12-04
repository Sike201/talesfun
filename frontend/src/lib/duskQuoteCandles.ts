import { PublicKey } from "@solana/web3.js";
import {
  CANDLE_INTERVAL_MS,
  type CandleInterval,
  type CandleOHLC,
} from "@/lib/candles";

const WSOL = "So11111111111111111111111111111111111111112";
const DEFAULT_CHART_BASE = "https://api.dusk.omnipair.fi/api/dusk/v1";

/** Dusk quote history allows these bucket widths. The rest are rolled up locally. */
const NATIVE_SECONDS: Partial<Record<CandleInterval, number>> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "24h": 86400,
};

const ROLLUP_FROM: Partial<Record<CandleInterval, CandleInterval>> = {
  "30m": "15m",
  "6h": "1h",
  "1w": "24h",
};

const MAX_BUCKETS = 1900;
const MAX_PAGES = 8;

type QuoteWitness = { price?: string };

export type QuoteCandle = {
  time?: number;
  open?: QuoteWitness;
  openStart?: QuoteWitness | null;
  high?: QuoteWitness;
  low?: QuoteWitness;
  close?: QuoteWitness;
};

type QuoteHistory = {
  schemaVersion?: string;
  binding?: {
    baseMint?: string;
    quoteMint?: string;
  } | null;
  candles?: QuoteCandle[];
  coverage?: { basis?: string };
};

type QuoteEnvelope = {
  success?: boolean;
  data?: QuoteHistory & { data?: QuoteHistory };
  deployment?: { network?: string; programId?: string };
};

export type DuskCandleFetch = {
  candles: CandleOHLC[];
  /** True when older program-spot history exists outside the pages we pulled. */
  truncated: boolean;
};

function chartBase(): string {
  const explicit = (
    process.env.DUSK_CHART_URL ||
    process.env.NEXT_PUBLIC_DUSK_CHART_URL ||
    ""
  ).trim();
  return (explicit || DEFAULT_CHART_BASE).replace(/\/$/, "");
}

function configuredNetwork(): string {
  return (process.env.NEXT_PUBLIC_NETWORK || "devnet").trim().toLowerCase();
}

function sameCluster(deploymentNetwork: string): boolean {
  const want = configuredNetwork();
  const got = deploymentNetwork.trim().toLowerCase();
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

export function nativeResolution(interval: CandleInterval): {
  seconds: number;
  /** Interval the returned candles are labeled with after any local rollup. */
  label: CandleInterval;
} {
  const rolled = ROLLUP_FROM[interval];
  if (rolled) {
    const seconds = NATIVE_SECONDS[rolled];
    if (seconds) return { seconds, label: interval };
  }
  const seconds = NATIVE_SECONDS[interval];
  if (!seconds) return { seconds: 300, label: "5m" };
  return { seconds, label: interval };
}

function positivePrice(witness: QuoteWitness | null | undefined): number | null {
  if (!witness || typeof witness.price !== "string") return null;
  const price = Number(witness.price);
  return Number.isFinite(price) && price > 0 ? price : null;
}

/** Map one program-spot bucket. `openStart` is the pre-trade price of the bucket's first swap. */
export function programSpotCandle(row: QuoteCandle): CandleOHLC | null {
  const open = positivePrice(row.open);
  const high = positivePrice(row.high);
  const low = positivePrice(row.low);
  const close = positivePrice(row.close);
  const time = typeof row.time === "number" ? row.time : Number(row.time);
  if (open == null || high == null || low == null || close == null) return null;
  if (!Number.isFinite(time) || time <= 0) return null;
  const start = positivePrice(row.openStart);
  const openPx = start ?? open;
  return {
    time,
    open: openPx,
    high: Math.max(high, openPx),
    low: Math.min(low, openPx),
    close,
    volume_sol: 0,
  };
}

export function rollupCandles(
  candles: CandleOHLC[],
  interval: CandleInterval
): CandleOHLC[] {
  const ms = CANDLE_INTERVAL_MS[interval];
  const buckets = new Map<number, CandleOHLC>();
  for (const candle of candles) {
    const time = Math.floor((candle.time * 1000) / ms) * Math.floor(ms / 1000);
    const prev = buckets.get(time);
    if (!prev) {
      buckets.set(time, { ...candle, time });
      continue;
    }
    prev.high = Math.max(prev.high, candle.high);
    prev.low = Math.min(prev.low, candle.low);
    prev.close = candle.close;
    prev.volume_sol += candle.volume_sol;
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

/**
 * Bonding-curve candles, then program-spot candles.
 * The shared bucket belongs to the pool so the line does not plot two prices at one time.
 */
export function stitchCurveThenSpot(
  curve: CandleOHLC[],
  spot: CandleOHLC[]
): CandleOHLC[] {
  if (spot.length === 0) return curve;
  const cut = spot[0]!.time;
  return [...curve.filter((candle) => candle.time < cut), ...spot];
}

function unwrapHistory(body: QuoteEnvelope): {
  history: QuoteHistory;
  deployment: NonNullable<QuoteEnvelope["deployment"]>;
} | null {
  if (body.success === false || !body.deployment) return null;
  const raw = body.data;
  if (!raw || typeof raw !== "object") return null;
  const history =
    raw.schemaVersion === "dusk-quote-history.v1"
      ? raw
      : raw.data?.schemaVersion === "dusk-quote-history.v1"
        ? raw.data
        : null;
  if (!history) return null;
  if (history.coverage?.basis !== "sampled-program-spot-quotes.v1") return null;
  return { history, deployment: body.deployment };
}

function sideForMint(
  history: QuoteHistory,
  mint: string
): "base" | "quote" | null {
  const base = history.binding?.baseMint;
  const quote = history.binding?.quoteMint;
  if (base === mint && quote === WSOL) return "base";
  if (quote === mint && base === WSOL) return "quote";
  return null;
}

async function fetchWindow(
  market: string,
  side: "base" | "quote",
  since: Date,
  until: Date,
  resolutionSeconds: number
): Promise<QuoteEnvelope | null> {
  const url = new URL(`${chartBase()}/history/quotes/${market}`);
  url.searchParams.set("side", side);
  url.searchParams.set("since", since.toISOString());
  url.searchParams.set("until", until.toISOString());
  url.searchParams.set("resolutionSeconds", String(resolutionSeconds));
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return null;
  return (await response.json()) as QuoteEnvelope;
}

/**
 * Program-spot OHLC for one Dusk market, in SOL per token.
 * Returns null when the indexer is unreachable, the deployment does not match
 * this app, or the market is not a token/WSOL pair. Callers keep the trade chart.
 */
export async function fetchDuskProgramCandles(input: {
  market: string;
  mint: string;
  interval: CandleInterval;
}): Promise<DuskCandleFetch | null> {
  const { seconds, label } = nativeResolution(input.interval);
  let side: "base" | "quote" = "base";
  let collected: CandleOHLC[] = [];
  let truncated = true;
  let until = new Date();
  let sideChecked = false;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const since = new Date(until.getTime() - MAX_BUCKETS * seconds * 1000);
    let body: QuoteEnvelope | null;
    try {
      body = await fetchWindow(input.market, side, since, until, seconds);
    } catch {
      return null;
    }
    if (!body) return null;
    const parsed = unwrapHistory(body);
    if (!parsed) return null;
    if (!sameCluster(parsed.deployment.network || "")) return null;
    const programId = expectedProgramId();
    if (programId && parsed.deployment.programId !== programId) return null;

    if (!sideChecked) {
      sideChecked = true;
      const wanted = sideForMint(parsed.history, input.mint);
      if (!wanted) return null;
      if (wanted !== side) {
        side = wanted;
        collected = [];
        until = new Date();
        page = -1;
        continue;
      }
    }

    const pageCandles = (parsed.history.candles ?? [])
      .map(programSpotCandle)
      .filter((candle): candle is CandleOHLC => candle != null)
      .sort((a, b) => a.time - b.time);

    if (pageCandles.length === 0) {
      truncated = false;
      break;
    }

    const seen = new Set(collected.map((candle) => candle.time));
    const older = pageCandles.filter((candle) => !seen.has(candle.time));
    collected = [...older, ...collected].sort((a, b) => a.time - b.time);

    const earliest = pageCandles[0]!.time;
    const sinceSec = Math.floor(since.getTime() / 1000);
    if (earliest > sinceSec + seconds) {
      truncated = false;
      break;
    }
    const nextUntil = new Date(earliest * 1000);
    if (nextUntil.getTime() >= until.getTime()) break;
    until = nextUntil;
  }

  const candles =
    label === input.interval && NATIVE_SECONDS[input.interval] === seconds
      ? collected
      : rollupCandles(collected, input.interval);

  return { candles, truncated };
}

export function usableMarketAddress(value: string | null | undefined): string | null {
  const market = value?.trim() ?? "";
  if (!market || market === PublicKey.default.toBase58()) return null;
  try {
    return new PublicKey(market).toBase58() === market ? market : null;
  } catch {
    return null;
  }
}
