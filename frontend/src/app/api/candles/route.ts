import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import {
  aggregateTradesToCandles,
  parseInterval,
  suggestCandleInterval,
  tradeRowsTimeRangeMs,
  type CandleInterval,
} from "@/lib/candles";
import { generateDemoCandles, isDemoMarketMint } from "@/lib/demoMarket";
import { listLocalTrades } from "@/lib/localTradeStore";
import {
  getIndexerRpcConnection,
  indexOmnipairSwapsForMint,
} from "@/lib/omnipairIndexer";
import { priceSolFromRawDecimals } from "@/lib/utils";
import { indexBondingTradesForMint } from "@/lib/bondingIndexer";
import { publicCache } from "@/lib/readCache";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_ROWS = 25_000;
const TOKEN_DECIMALS = 9;
const SWAP_SIDES = new Set(["buy", "sell"]);

const INTERVAL_HELP =
  "interval must be one of: 1m, 5m, 15m, 30m, 1h, 4h, 6h, 24h, 1w — or use auto=1";

type ChartTradeRow = {
  timestamp: string;
  price_sol: number;
  sol_amount_raw: string;
  token_amount_raw?: string | null;
  side?: string | null;
  source?: string | null;
  signature?: string | null;
};

/** Execution price from raw amounts. Ignores a stored price that used 6 decimals. */
function chartPriceSol(row: ChartTradeRow): number {
  const derived = priceSolFromRawDecimals(
    row.sol_amount_raw || "0",
    row.token_amount_raw || "0",
    TOKEN_DECIMALS
  );
  if (derived > 0) return derived;
  const stored = Number(row.price_sol);
  return Number.isFinite(stored) && stored > 0 ? stored : 0;
}

function isSwapRow(row: ChartTradeRow): boolean {
  const side = row.side?.trim();
  if (!side) return true;
  return SWAP_SIDES.has(side);
}

const candleMemo = new Map<string, { at: number; body: unknown }>();
const chainFill = new Map<string, Promise<ChartTradeRow[]>>();
const bondingBackfillAt = new Map<string, number>();

function rowKey(row: ChartTradeRow): string {
  if (row.signature) return row.signature;
  return `${row.timestamp}:${row.sol_amount_raw}:${row.token_amount_raw}:${row.side}`;
}

/** Drop the same swap stored twice (viewer persist plus the vault scan). */
function dedupeTrades(rows: ChartTradeRow[]): ChartTradeRow[] {
  const seenSig = new Set<string>();
  const seenPrint = new Set<string>();
  const out: ChartTradeRow[] = [];
  for (const row of rows) {
    if (row.signature) {
      if (seenSig.has(row.signature)) continue;
      seenSig.add(row.signature);
    }
    const sec = Math.floor(Date.parse(row.timestamp) / 1000);
    const print = `${sec}:${row.side ?? ""}:${row.price_sol.toPrecision(8)}`;
    if (seenPrint.has(print)) continue;
    seenPrint.add(print);
    out.push(row);
  }
  return out;
}

/** One point per swap when a candle interval would hide the curve. Times stay unique. */
function tradesToPoints(rows: ChartTradeRow[]): ReturnType<typeof aggregateTradesToCandles> {
  const sorted = [...rows].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
  );
  let lastTime = 0;
  const points: ReturnType<typeof aggregateTradesToCandles> = [];
  for (const row of sorted) {
    let time = Math.floor(Date.parse(row.timestamp) / 1000);
    if (!Number.isFinite(time)) continue;
    if (time <= lastTime) time = lastTime + 1;
    lastTime = time;
    const price = row.price_sol;
    points.push({
      time,
      open: price,
      high: price,
      low: price,
      close: price,
      volume_sol: Number(row.sol_amount_raw || "0") / 1e9,
    });
  }
  return points;
}

/**
 * Supabase often has only the viewer's own swap. Scan the curve vault for the
 * rest, at most once a minute, and store them so the next read is complete.
 */
async function mergeBondingBackfill(
  mint: string,
  rows: ChartTradeRow[]
): Promise<ChartTradeRow[]> {
  const now = Date.now();
  if ((bondingBackfillAt.get(mint) ?? 0) > now - 45_000) return rows;
  bondingBackfillAt.set(mint, now);
  try {
    const known = new Set(
      rows.map((row) => row.signature).filter((sig): sig is string => !!sig)
    );
    const bonding = await indexBondingTradesForMint(getIndexerRpcConnection(), mint, {
      limit: 80,
      knownSignatures: known,
      deadlineMs: now + 8_000,
      persist: true,
    });
    if (bonding.trades.length === 0) return rows;
    const byKey = new Map<string, ChartTradeRow>();
    for (const row of rows) byKey.set(rowKey(row), row);
    for (const trade of bonding.trades) {
      const row: ChartTradeRow = {
        timestamp: trade.timestamp,
        price_sol: trade.price_sol,
        sol_amount_raw: trade.sol_amount_raw,
        token_amount_raw: trade.token_amount_raw,
        side: trade.side,
        source: "bonding",
        signature: trade.signature,
      };
      row.price_sol = chartPriceSol(row);
      if (row.price_sol > 0 && isSwapRow(row)) byKey.set(trade.signature, row);
    }
    return [...byKey.values()].sort(
      (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );
  } catch (e) {
    console.warn("[candles] bonding backfill failed", mint, e);
    return rows;
  }
}

function candleResponse(key: string, body: unknown, source?: string) {
  candleMemo.set(key, { at: Date.now(), body });
  return Response.json(body, {
    headers: {
      "Cache-Control": publicCache(2, 2),
      ...(source ? { "x-tales-candles-source": source } : {}),
    },
  });
}

/** One chain walk per mint, shared by every chart that opens while it runs. */
function fillCandlesFromChain(mint: string): Promise<ChartTradeRow[]> {
  const pending = chainFill.get(mint);
  if (pending) return pending;
  const job = (async () => {
    const connection = getIndexerRpcConnection();
    const toRows = (
      trades: Array<{
        timestamp: string;
        price_sol: number;
        sol_amount_raw: string;
        token_amount_raw?: string | null;
        side?: string | null;
      }>
    ): ChartTradeRow[] =>
      trades
        .filter((t) => isSwapRow(t))
        .map((t) => ({
          timestamp: t.timestamp,
          price_sol: chartPriceSol(t),
          sol_amount_raw: t.sol_amount_raw,
          token_amount_raw: t.token_amount_raw,
          side: t.side,
        }))
        .filter((t) => t.price_sol > 0);

    // Curve prints are the tales chart. Pool swaps are added beside them,
    // not used as a replacement series.
    const [bondingRows, poolRows] = await Promise.all([
      indexBondingTradesForMint(connection, mint, {
        limit: 40,
        knownSignatures: new Set(),
        deadlineMs: Date.now() + 8_000,
        persist: true,
      })
        .then((bonding) => toRows(bonding.trades))
        .catch((e) => {
          console.warn("[candles] bonding sync failed", mint, e);
          return [] as ChartTradeRow[];
        }),
      indexOmnipairSwapsForMint(connection, mint, {
        limitPerPair: 80,
        knownSignatures: new Set(),
        deadlineMs: Date.now() + 12_000,
        persist: true,
      })
        .then((indexed) => toRows(indexed.trades))
        .catch((e) => {
          console.warn("[candles] pool sync failed", mint, e);
          return [] as ChartTradeRow[];
        }),
    ]);
    const byKey = new Map<string, ChartTradeRow>();
    for (const row of [...bondingRows, ...poolRows]) {
      byKey.set(
        `${row.timestamp}:${row.sol_amount_raw}:${row.token_amount_raw}:${row.side}`,
        row
      );
    }
    return [...byKey.values()];
  })().finally(() => {
    chainFill.delete(mint);
  });
  chainFill.set(mint, job);
  return job;
}

/**
 * GET /api/candles?mint=<base58>&interval=… * GET /api/candles?mint=<base58>&auto=1 — picks interval from trade time span, aggregates once.
 */
export async function GET(request: NextRequest) {
  const mint = request.nextUrl.searchParams.get("mint")?.trim() ?? "";
  const auto = request.nextUrl.searchParams.get("auto") === "1";
  const intervalParam = request.nextUrl.searchParams.get("interval")?.trim() ?? "5m";

  if (!mint) {
    return Response.json({ error: "mint is required" }, { status: 400 });
  }

  if (isDemoMarketMint(mint)) {
    const interval = (auto ? "5m" : parseInterval(intervalParam) ?? "5m") as CandleInterval;
    const candles = generateDemoCandles(interval);
    return Response.json({
      mint,
      interval,
      autoSelected: auto,
      tradeTimeRange: {
        startMs: (candles[0]?.time ?? 0) * 1000,
        endMs: (candles[candles.length - 1]?.time ?? 0) * 1000,
      },
      count: candles.length,
      candles,
      demo: true,
    });
  }

  const memoKey = `${mint}|${auto ? "auto" : intervalParam}`;
  const memo = candleMemo.get(memoKey);
  if (memo && Date.now() - memo.at < 2_000) {
    return Response.json(memo.body, {
      headers: { "Cache-Control": publicCache(2, 2) },
    });
  }

  const started = Date.now();
  try {
    let rows: ChartTradeRow[] = [];
    let source: "supabase" | "local" | "merged" | "chain" = "supabase";

    const local = listLocalTrades(mint).map((t) => ({
      timestamp: t.timestamp,
      price_sol: t.price_sol,
      sol_amount_raw: t.sol_amount_raw,
      token_amount_raw: t.token_amount_raw,
      side: t.side,
    }));

    // Prefer warm Supabase — charts should not wait on RPC when DB is populated.
    try {
      const tradeSelect = "timestamp, price_sol, sol_amount_raw, token_amount_raw, side, source, signature";
      let { data, error } = await supabaseAdmin
        .from("trades")
        .select(tradeSelect)
        .eq("mint", mint)
        .order("timestamp", { ascending: true })
        .limit(Math.min(MAX_ROWS, 5_000));
      if (error && /source|signature/i.test(error.message)) {
        const retry = await supabaseAdmin
          .from("trades")
          .select("timestamp, price_sol, sol_amount_raw, token_amount_raw, side")
          .eq("mint", mint)
          .order("timestamp", { ascending: true })
          .limit(Math.min(MAX_ROWS, 5_000));
        data = retry.data as typeof data;
        error = retry.error;
      }
      if (error) {
        console.warn("[candles] Supabase error", mint, error.message);
      } else if (data && data.length > 0) {
        const byKey = new Map<string, ChartTradeRow>();
        for (const r of [...data, ...local]) {
          const row = r as ChartTradeRow;
          byKey.set(
            `${row.timestamp}:${row.sol_amount_raw}:${row.token_amount_raw}:${row.side}`,
            row
          );
        }
        rows = [...byKey.values()];
        source = local.length > 0 ? "merged" : "supabase";
      } else if (local.length > 0) {
        rows = local;
        source = "local";
      }
    } catch (e) {
      console.warn("[candles] Supabase unreachable", e);
      if (local.length > 0) {
        rows = local;
        source = "local";
      }
    }

    rows = rows.filter(isSwapRow).map((row) => ({
      ...row,
      price_sol: chartPriceSol(row),
    })).filter((row) => row.price_sol > 0);

    rows = [...rows].sort(
      (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );
    rows = await mergeBondingBackfill(mint, rows);

    // Cold index: walk the chain once and store the prints. Charts share that walk.
    if (rows.length === 0) {
      const filled = await fillCandlesFromChain(mint);
      if (filled.length > 0) {
        rows = [...filled].sort(
          (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
        );
        source = "chain";
      }
    }

    if (rows.length === 0) {
      return candleResponse(memoKey, {
        mint,
        candles: [],
        interval: (auto ? "5m" : parseInterval(intervalParam) ?? "5m") as CandleInterval,
        count: 0,
        empty: true,
        source,
        hint: "No indexed trades yet — chart fills from on-chain swaps after the indexer runs",
      }, source);
    }

    const tradeTimeRange = tradeRowsTimeRangeMs(rows);

    let interval: CandleInterval;
    if (auto) {
      interval = tradeTimeRange
        ? suggestCandleInterval(tradeTimeRange.startMs, tradeTimeRange.endMs)
        : "5m";
    } else {
      const parsed = parseInterval(intervalParam);
      if (!parsed) {
        return Response.json({ error: INTERVAL_HELP }, { status: 400 });
      }
      interval = parsed;
    }

    rows = dedupeTrades(rows);
    let candles = aggregateTradesToCandles(rows, interval);
    // A 5m bucket hides buys that landed in the same few minutes. A short
    // curve keeps one point per swap so those prints stay on the line.
    if (rows.length > candles.length && rows.length <= 80) {
      candles = tradesToPoints(rows);
    }

    // Empty index → empty chart (never invent fake candles for real mints).
    if (candles.length === 0) {
      return candleResponse(memoKey, {
        mint,
        interval,
        autoSelected: auto,
        tradeTimeRange,
        count: 0,
        candles: [],
        empty: true,
        hint: "No indexed trades yet — chart fills from on-chain swaps after the indexer/cron runs",
      }, source);
    }

    return candleResponse(memoKey, {
      mint,
      interval,
      autoSelected: auto,
      tradeTimeRange,
      count: candles.length,
      candles,
      source,
      ms: Date.now() - started,
    }, source);
  } catch (e) {
    console.warn("[candles] error (no synthetic fallback)", e);
    const interval = (auto ? "5m" : parseInterval(intervalParam) ?? "5m") as CandleInterval;
    return Response.json(
      {
        mint,
        interval,
        autoSelected: auto,
        count: 0,
        candles: [],
        unavailable: true,
        error: e instanceof Error ? e.message : String(e),
      },
      { status: 500 }
    );
  }
}
