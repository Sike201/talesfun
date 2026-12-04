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
import {
  fetchDuskProgramCandles,
  stitchCurveThenSpot,
  usableMarketAddress,
} from "@/lib/duskQuoteCandles";
import { fetchDuskActivity } from "@/lib/duskActivityFeed";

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

async function graduatedMarket(mint: string): Promise<string | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("tokens")
      .select("phase, gamm_pool")
      .eq("mint", mint)
      .maybeSingle();
    if (error || !data || data.phase !== "graduated") return null;
    return usableMarketAddress(
      typeof data.gamm_pool === "string" ? data.gamm_pool : null
    );
  } catch (e) {
    console.warn("[candles] market lookup failed", mint, e);
    return null;
  }
}

function candleResponse(key: string, body: unknown, source?: string) {
  candleMemo.set(key, { at: Date.now(), body });
  return Response.json(body, {
    headers: {
      "Cache-Control": publicCache(15, 45),
      ...(source ? { "x-tales-candles-source": source } : {}),
    },
  });
}

/** One chain walk per mint, shared by every chart that opens while it runs. */
function fillCandlesFromChain(mint: string): Promise<ChartTradeRow[]> {
  const pending = chainFill.get(mint);
  if (pending) return pending;
  const job = (async () => {
    let filled: ChartTradeRow[] = [];
    try {
      const indexed = await indexOmnipairSwapsForMint(
        getIndexerRpcConnection(),
        mint,
        {
          limitPerPair: 80,
          knownSignatures: new Set(),
          deadlineMs: Date.now() + 12_000,
          persist: true,
        }
      );
      filled = indexed.trades
        .filter((t) => isSwapRow(t))
        .map((t) => ({
          timestamp: t.timestamp,
          price_sol: chartPriceSol(t),
          sol_amount_raw: t.sol_amount_raw,
          token_amount_raw: t.token_amount_raw,
          side: t.side,
        }))
        .filter((t) => t.price_sol > 0);
    } catch (e) {
      console.warn("[candles] on-chain sync failed", mint, e);
    }
    if (filled.length > 0) return filled;
    try {
      const bonding = await indexBondingTradesForMint(
        getIndexerRpcConnection(),
        mint,
        {
          limit: 40,
          knownSignatures: new Set(),
          deadlineMs: Date.now() + 8_000,
          persist: true,
        }
      );
      return bonding.trades
        .filter((t) => isSwapRow(t))
        .map((t) => ({
          timestamp: t.timestamp,
          price_sol: chartPriceSol(t),
          sol_amount_raw: t.sol_amount_raw,
          token_amount_raw: t.token_amount_raw,
          side: t.side,
        }))
        .filter((t) => t.price_sol > 0);
    } catch (e) {
      console.warn("[candles] bonding sync failed", mint, e);
      return filled;
    }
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

  if (request.nextUrl.searchParams.get("series") === "dusk") {
    const market = await graduatedMarket(mint);
    let interval = (auto ? "5m" : parseInterval(intervalParam)) as CandleInterval | null;
    if (!auto && !interval) {
      return Response.json({ error: INTERVAL_HELP }, { status: 400 });
    }
    interval = interval ?? "5m";
    if (!market) {
      return Response.json(
        { mint, interval, candles: [], count: 0, empty: true, source: "dusk" },
        { headers: { "Cache-Control": "private, no-store", "x-tales-candles-source": "dusk" } }
      );
    }
    const activity = await fetchDuskActivity({ market, mint });
    const prints = (activity ?? [])
      .filter((row) => row.price_sol > 0)
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if (auto && prints.length > 0) {
      const suggested = suggestCandleInterval(
        Date.parse(prints[0]!.timestamp),
        Date.parse(prints[prints.length - 1]!.timestamp)
      );
      interval = suggested;
    }
    let candles = aggregateTradesToCandles(prints, interval);
    if (candles.length === 0) {
      const spot = await fetchDuskProgramCandles({ market, mint, interval });
      candles = spot?.candles ?? [];
    }
    return Response.json(
      {
        mint,
        interval,
        autoSelected: auto,
        count: candles.length,
        candles,
        source: "dusk",
        empty: candles.length === 0,
      },
      { headers: { "Cache-Control": "private, no-store", "x-tales-candles-source": "dusk" } }
    );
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
  if (memo && Date.now() - memo.at < 15_000) {
    return Response.json(memo.body, {
      headers: { "Cache-Control": publicCache(15, 45) },
    });
  }

  const started = Date.now();
  try {
    let rows: ChartTradeRow[] = [];
    let source: "supabase" | "local" | "merged" | "chain" | "dusk" | "dusk+curve" =
      "supabase";

    const local = listLocalTrades(mint).map((t) => ({
      timestamp: t.timestamp,
      price_sol: t.price_sol,
      sol_amount_raw: t.sol_amount_raw,
      token_amount_raw: t.token_amount_raw,
      side: t.side,
    }));

    // Prefer warm Supabase — charts should not wait on RPC when DB is populated.
    try {
      const tradeSelect = "timestamp, price_sol, sol_amount_raw, token_amount_raw, side, source";
      let { data, error } = await supabaseAdmin
        .from("trades")
        .select(tradeSelect)
        .eq("mint", mint)
        .order("timestamp", { ascending: true })
        .limit(Math.min(MAX_ROWS, 5_000));
      if (error && /source/i.test(error.message)) {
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

    const market = await graduatedMarket(mint);

    // Cold DB only. A graduated market tries the Dusk chart first so a quiet
    // index does not wait on an RPC walk. Concurrent charts share one walk.
    if (rows.length === 0 && !market) {
      const filled = await fillCandlesFromChain(mint);
      if (filled.length > 0) {
        rows = [...filled].sort(
          (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
        );
        source = "chain";
      }
    }

    if (rows.length === 0 && !market) {
      return candleResponse(memoKey, {
        mint,
        candles: [],
        interval: (auto ? "5m" : parseInterval(intervalParam) ?? "5m") as CandleInterval,
        count: 0,
        empty: true,
        source,
        hint: "No on-chain Omnipair swaps found for this mint yet",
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

    let candles = aggregateTradesToCandles(rows, interval);

    // Graduated markets plot Dusk's program spot after the curve. A miss
    // keeps the trade candles already built above.
    if (market) {
      const curveRows = rows.filter((row) => row.source !== "omnipair");
      let spot = await fetchDuskProgramCandles({ market, mint, interval });
      if (auto && spot && !spot.truncated && spot.candles.length > 0) {
        const preview = stitchCurveThenSpot(
          aggregateTradesToCandles(curveRows, interval),
          spot.candles
        );
        const span = preview.length
          ? {
              startMs: preview[0]!.time * 1000,
              endMs: preview[preview.length - 1]!.time * 1000,
            }
          : null;
        const suggested = span
          ? suggestCandleInterval(span.startMs, span.endMs)
          : interval;
        if (suggested !== interval) {
          const refined = await fetchDuskProgramCandles({
            market,
            mint,
            interval: suggested,
          });
          if (refined && !refined.truncated && refined.candles.length > 0) {
            interval = suggested;
            spot = refined;
          }
        }
      }
      if (spot && !spot.truncated && spot.candles.length > 0) {
        candles = stitchCurveThenSpot(
          aggregateTradesToCandles(curveRows, interval),
          spot.candles
        );
        source = curveRows.length > 0 ? "dusk+curve" : "dusk";
      } else if (rows.length === 0) {
        const filled = await fillCandlesFromChain(mint);
        if (filled.length > 0) {
          rows = [...filled].sort(
            (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
          );
          candles = aggregateTradesToCandles(rows, interval);
          source = "chain";
        }
      }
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
