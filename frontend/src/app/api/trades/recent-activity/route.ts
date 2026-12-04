import { supabaseAdmin } from "@/lib/supabase-server";
import devRecentSeed from "../../../../../public/dev-recent-activity.json";
import { publicCache, readThrough } from "@/lib/readCache";

export const dynamic = "force-dynamic";

const DEV_RECENT = devRecentSeed as Record<
  string,
  { timestamp: string; signature?: string; side?: string }
>;

/**
 * GET /api/trades/recent-activity
 * Latest trade timestamp per mint (for Home → Moving tab).
 */
export async function GET() {
  try {
    const body = await readThrough("recent-activity", "7d", 15_000, loadRecent);
    return Response.json(body, {
      headers: { "Cache-Control": publicCache(10, 30) },
    });
  } catch (e) {
    return Response.json({
      since: null,
      byMint: {},
      unavailable: true,
      error: String(e),
    });
  }
}

async function loadRecent() {
  try {
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabaseAdmin
      .from("trades")
      .select("mint, timestamp, signature, side")
      .gte("timestamp", since)
      .order("timestamp", { ascending: false })
      .limit(500);

    if (error) {
      console.warn("[recent-activity] Supabase:", error.message);
      const network = (process.env.NEXT_PUBLIC_NETWORK || "mainnet").toLowerCase();
      const seed = network === "devnet" || network === "testnet" ? DEV_RECENT : {};
      return {
        since,
        byMint: { ...seed },
        unavailable: true,
        hint: "Run frontend/supabase/bootstrap.sql in Supabase SQL editor",
      };
    }

    const byMint: Record<
      string,
      { timestamp: string; signature: string; side: string }
    > = {};

    for (const row of data ?? []) {
      const m = typeof row.mint === "string" ? row.mint : "";
      if (!m || byMint[m]) continue;
      byMint[m] = {
        timestamp: String(row.timestamp),
        signature: String(row.signature ?? ""),
        side: String(row.side ?? "buy"),
      };
    }

    const network = (process.env.NEXT_PUBLIC_NETWORK || "mainnet").toLowerCase();
    const seed = network === "devnet" || network === "testnet" ? DEV_RECENT : {};
    const merged = { ...seed, ...byMint };
    return { since, byMint: merged, unavailable: false };
  } catch (e) {
    return {
      since: null,
      byMint: {},
      unavailable: true,
      error: String(e),
    };
  }
}
