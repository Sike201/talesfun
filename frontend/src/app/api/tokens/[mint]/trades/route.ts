import { NextRequest } from "next/server";
import { supabase } from "@/lib/supabase";
import { listLocalTrades } from "@/lib/localTradeStore";
import {
  getIndexerRpcConnection,
  indexOmnipairSwapsForMint,
} from "@/lib/omnipairIndexer";
import { indexBondingTradesForMint } from "@/lib/bondingIndexer";
import { publicCache } from "@/lib/readCache";
import { fetchDuskActivity } from "@/lib/duskActivityFeed";
import { usableMarketAddress } from "@/lib/duskQuoteCandles";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

type Row = {
  id?: string;
  mint: string;
  signature: string;
  side: string;
  wallet: string;
  sol_amount_raw: string;
  token_amount_raw: string;
  price_sol: number;
  timestamp: string;
  source: string;
};

function collectKnownRows(mint: string): Map<string, Row> {
  const bySig = new Map<string, Row>();
  for (const t of listLocalTrades(mint)) {
    bySig.set(t.signature, {
      mint: t.mint,
      signature: t.signature,
      side: t.side,
      wallet: t.wallet,
      sol_amount_raw: t.sol_amount_raw,
      token_amount_raw: t.token_amount_raw,
      price_sol: t.price_sol,
      timestamp: t.timestamp,
      source: t.source,
    });
  }
  return bySig;
}

async function mergeSupabaseTrades(mint: string, bySig: Map<string, Row>) {
  try {
    const { data, error } = await supabase
      .from("trades")
      .select(
        "id, mint, signature, side, wallet, sol_amount_raw, token_amount_raw, price_sol, timestamp, source"
      )
      .eq("mint", mint)
      .order("timestamp", { ascending: false })
      .range(0, 499);
    if (error) {
      console.warn("[trade-history] Supabase error", mint, error.message);
      return;
    }
    for (const r of data ?? []) {
      if (r?.signature && !bySig.has(r.signature)) {
        bySig.set(r.signature, r as Row);
      }
    }
  } catch (e) {
    console.warn("[trade-history] Supabase unreachable", e);
  }
}

/** Pool address for a graduated mint. The query hint wins; otherwise the index row. */
async function marketForMint(mint: string, hinted?: string): Promise<string | null> {
  const fromQuery = usableMarketAddress(hinted);
  if (fromQuery) return fromQuery;
  try {
    const { data, error } = await supabase
      .from("tokens")
      .select("gamm_pool")
      .eq("mint", mint)
      .maybeSingle();
    if (error || !data) return null;
    return usableMarketAddress(
      typeof data.gamm_pool === "string" ? data.gamm_pool : null
    );
  } catch (e) {
    console.warn("[trade-history] pool lookup failed", mint, e);
    return null;
  }
}

function jsonPage(page: Row[], meta?: Record<string, unknown>) {
  return Response.json(page, {
    headers: {
      "Cache-Control": publicCache(5, 20),
      ...(meta?.source
        ? { "x-tales-trades-source": String(meta.source) }
        : {}),
    },
  });
}

// GET /api/tokens/[mint]/trades
// Fast path: warm Supabase. Slow path: batched on-chain index when DB is cold.
export async function GET(
  request: NextRequest,
  ctx: RouteContext<"/api/tokens/[mint]/trades">
) {
  const started = Date.now();
  try {
    const { mint } = await ctx.params;
    const { searchParams } = request.nextUrl;
    const limit = parseInt(searchParams.get("limit") || "50", 10);
    const offset = parseInt(searchParams.get("offset") || "0", 10);
    const skipChain = searchParams.get("skipChain") === "1";
    const forceSync = searchParams.get("sync") === "1";
    const syncBonding = searchParams.get("syncBonding") === "1";
    const gammPool = searchParams.get("gammPool")?.trim() || undefined;

    const bySig = collectKnownRows(mint);
    await Promise.race([
      mergeSupabaseTrades(mint, bySig),
      new Promise<void>((r) => setTimeout(r, 4000)),
    ]);

    // Fast path: any warm Supabase/local rows → return immediately unless sync=1.
    // Graduated mints often have dozens of omnipair rows but 0 bonding rows; the old
    // "bondingRows < 5" gate forced a multi-second chain scan on every token page load.
    const warmEnough = bySig.size >= Math.min(5, limit);
    const shouldSyncOmnipair =
      !skipChain && (forceSync || bySig.size === 0 || !warmEnough);
    // Bonding backfill moved off the request critical path. Keep it opt-in on this route
    // so normal token page loads are not blocked by expensive historical scans.
    const shouldSyncBonding = !skipChain && (forceSync || syncBonding);

    let source: "supabase" | "chain" | "merged" | "dusk" =
      bySig.size > 0 ? "supabase" : "supabase";

    const market = await marketForMint(mint, gammPool);
    let duskRows: Awaited<ReturnType<typeof fetchDuskActivity>> = null;
    if (market) {
      duskRows = await fetchDuskActivity({ market, mint });
      if (duskRows && duskRows.length > 0) {
        for (const [sig, row] of bySig) {
          if (row.source === "omnipair") bySig.delete(sig);
        }
        for (const row of duskRows) {
          bySig.set(row.signature, row);
        }
        source = "dusk";
      }
    }

    if (shouldSyncOmnipair && source !== "dusk") {
      try {
        const connection = getIndexerRpcConnection();
        const indexed = await indexOmnipairSwapsForMint(connection, mint, {
          limitPerPair: Math.min(200, Math.max(limit, 40)),
          gammPool,
          // When DB is warm, only fill gaps; when cold, rebuild from chain.
          knownSignatures: warmEnough ? new Set(bySig.keys()) : new Set(),
          deadlineMs: Date.now() + (warmEnough ? 6_000 : 18_000),
          persist: true,
        });
        for (const t of indexed.trades) {
          bySig.set(t.signature, {
            mint: t.mint,
            signature: t.signature,
            side: t.side,
            wallet: t.wallet,
            sol_amount_raw: t.sol_amount_raw,
            token_amount_raw: t.token_amount_raw,
            price_sol: t.price_sol,
            timestamp: t.timestamp,
            source: t.source,
          });
        }
        source = warmEnough ? "merged" : "chain";
        console.info("[trade-history] on-chain sync", {
          mint,
          gammPool: indexed.gammPool,
          signaturesFetched: indexed.signaturesFetched,
          swapsIndexed: indexed.swapsIndexed,
          inMemory: indexed.trades.length,
          ms: Date.now() - started,
        });
      } catch (e) {
        console.warn("[trade-history] on-chain sync failed", mint, e);
      }
    }

    if (shouldSyncBonding) {
      try {
        const connection = getIndexerRpcConnection();
        const bonding = await indexBondingTradesForMint(connection, mint, {
          limit: Math.min(120, Math.max(limit, 40)),
          knownSignatures: new Set(bySig.keys()),
          deadlineMs: Date.now() + (forceSync ? 14_000 : 8_000),
          persist: true,
        });
        for (const t of bonding.trades) {
          bySig.set(t.signature, {
            mint: t.mint,
            signature: t.signature,
            side: t.side,
            wallet: t.wallet,
            sol_amount_raw: t.sol_amount_raw,
            token_amount_raw: t.token_amount_raw,
            price_sol: t.price_sol,
            timestamp: t.timestamp,
            source: t.source,
          });
        }
        if (bonding.tradesIndexed > 0) {
          source = bySig.size > bonding.tradesIndexed ? "merged" : "chain";
        }
        console.info("[trade-history] bonding sync", {
          mint,
          signaturesFetched: bonding.signaturesFetched,
          tradesIndexed: bonding.tradesIndexed,
          ms: Date.now() - started,
        });
      } catch (e) {
        console.warn("[trade-history] bonding sync failed", mint, e);
      }
    }

    if (!shouldSyncOmnipair && !shouldSyncBonding) {
      source = "supabase";
      console.info("[trade-history] warm supabase fast-path", {
        mint,
        rows: bySig.size,
        bondingBackfill: "disabled_by_default",
        ms: Date.now() - started,
      });
    }

    const rows = [...bySig.values()].sort(
      (a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)
    );
    const page = rows.slice(offset, offset + limit);
    console.log(
      "[trade-history] GET trades mint:",
      mint,
      "row count:",
      page.length,
      "total:",
      rows.length,
      "source:",
      source,
      "ms:",
      Date.now() - started
    );
    return jsonPage(page, { source });
  } catch (error) {
    return Response.json(
      { error: "Failed to fetch trades", details: String(error) },
      { status: 500 }
    );
  }
}
