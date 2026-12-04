import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { listLocalTrades } from "@/lib/localTradeStore";
import { getIndexerRpcConnection } from "@/lib/omnipairIndexer";
import { indexBondingTradesForMint } from "@/lib/bondingIndexer";
import { publicCache, readThrough } from "@/lib/readCache";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/trades/volume-24h
 * Optional: ?mint=<pubkey> — restrict rows and response to that mint.
 * Returns summed `sol_amount_raw` (lamports string per mint) for trades in the last 24h.
 * Merges Supabase + local on-chain journal (`.data/onchain-trades.json`).
 * For a single mint, briefly indexes bonding-curve buys/sells so curve volume counts.
 */
export async function GET(request: NextRequest) {
  const mintFilter = request.nextUrl.searchParams.get("mint")?.trim() || null;
  const skip = request.nextUrl.searchParams.get("skipBonding") ?? "";
  const force = request.nextUrl.searchParams.get("forceBondingBackfill") ?? "";
  const body = await readThrough(
    "volume-24h",
    `${mintFilter ?? "*"}|${skip}|${force}`,
    20_000,
    () => computeVolume(request)
  );
  return Response.json(body, {
    headers: { "Cache-Control": publicCache(15, 40) },
  });
}

async function computeVolume(request: NextRequest) {
  const mintFilter = request.nextUrl.searchParams.get("mint")?.trim() || null;
  const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
  const since = new Date(sinceMs).toISOString();

  const sums = new Map<string, bigint>();
  const seenSig = new Set<string>();

  const addRow = (m: string, raw: string, signature?: string | null) => {
    if (!m) return;
    const sig = typeof signature === "string" ? signature.trim() : "";
    if (sig) {
      if (seenSig.has(sig)) return;
      seenSig.add(sig);
    }
    let add = BigInt(0);
    try {
      add = BigInt((raw || "0").trim());
    } catch {
      return;
    }
    sums.set(m, (sums.get(m) ?? BigInt(0)) + add);
  };

  // Prefer warm Supabase first so the token page can paint 24h volume quickly.
  // Bonding backfill is only for cold mints (was blocking Activity ~10s via Promise.all).
  try {
    // Keep select narrow — landing hits this for ALL mints and was selecting wide rows.
    let q = supabaseAdmin
      .from("trades")
      .select("mint, sol_amount_raw, signature")
      .gte("timestamp", since)
      .in("side", ["buy", "sell"]);
    if (mintFilter) q = q.eq("mint", mintFilter);
    const { data, error } = await q;
    if (error) {
      console.error("[volume24h] Supabase error:", error.message);
    } else {
      for (const row of data ?? []) {
        addRow(
          typeof row.mint === "string" ? row.mint : "",
          typeof row.sol_amount_raw === "string" ? row.sol_amount_raw : "0",
          typeof (row as { signature?: string }).signature === "string"
            ? (row as { signature?: string }).signature
            : null
        );
      }
    }
  } catch (e) {
    console.warn("[volume24h] Supabase unreachable", e);
  }

  const skipBonding = request.nextUrl.searchParams.get("skipBonding") === "1";
  const forceBondingBackfill =
    request.nextUrl.searchParams.get("forceBondingBackfill") === "1";
  const warmEnough = mintFilter
    ? (sums.get(mintFilter) ?? BigInt(0)) > BigInt(0)
    : sums.size > 0;
  // Keep bonding scans off the default request path; run via cron or explicit force flag.
  if (mintFilter && !skipBonding && forceBondingBackfill && !warmEnough) {
    try {
      const connection = getIndexerRpcConnection();
      const bonding = await indexBondingTradesForMint(connection, mintFilter, {
        limit: 80,
        deadlineMs: Date.now() + 4_000,
        persist: true,
      });
      for (const t of bonding.trades) {
        if (t.side === "buy" || t.side === "sell") {
          const ts = Date.parse(t.timestamp);
          if (Number.isFinite(ts) && ts >= sinceMs) {
            addRow(t.mint, t.sol_amount_raw, t.signature);
          }
        }
      }
      console.info("[volume24h] bonding backfill", {
        mint: mintFilter,
        signaturesFetched: bonding.signaturesFetched,
        tradesIndexed: bonding.tradesIndexed,
      });
    } catch (e) {
      console.warn("[volume24h] bonding backfill failed", e);
    }
  }

  for (const t of listLocalTrades(mintFilter ?? undefined)) {
    if (t.side !== "buy" && t.side !== "sell") continue;
    const ts = Date.parse(t.timestamp);
    if (!Number.isFinite(ts) || ts < sinceMs) continue;
    addRow(t.mint, t.sol_amount_raw, t.signature);
  }

  const byMint: Record<string, string> = {};
  for (const [m, lamports] of sums) {
    byMint[m] = lamports.toString();
  }

  return { since, byMint, source: "supabase+local" };
}
