import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 30;
import { mintsOnThisCluster } from "@/lib/clusterMints";
import { publicCache, readThrough } from "@/lib/readCache";
import { tokenListedForDirectory, walletCanLaunch } from "@/lib/launchAllowlist";
import { supabase } from "@/lib/supabase";
import { supabaseAdmin } from "@/lib/supabase-server";
import { tokenIndexRowFromChain } from "@/lib/tokenIndexWrite";
import { curveSpotsForMints } from "@/lib/curveSpots";

// GET /api/tokens — list all tokens, filterable by ?phase=bonding|graduated
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const phase = searchParams.get("phase");
  const limitRaw = parseInt(searchParams.get("limit") || "50", 10);
  const offsetRaw = parseInt(searchParams.get("offset") || "0", 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
  const offset = Number.isFinite(offsetRaw) ? Math.min(5_000, Math.max(0, offsetRaw)) : 0;
  const creator = searchParams.get("creator");
  const cacheKey = `${phase ?? ""}|${limit}|${offset}|${creator ?? ""}`;
  try {
    const rows = await readThrough("token-list", cacheKey, 20_000, () =>
      loadTokenList(phase, limit, offset, creator)
    );
    return Response.json(rows, {
      headers: { "Cache-Control": publicCache(15, 45) },
    });
  } catch (error) {
    console.error("[tokens] list failed", error);
    return Response.json({ error: "Failed to fetch tokens" }, { status: 500 });
  }
}

async function loadTokenList(
  phase: string | null,
  limit: number,
  offset: number,
  creator: string | null
) {
  try {

    let query = supabase
      .from("tokens")
      .select("*")
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (phase) {
      query = query.eq("phase", phase);
    }

    if (creator) {
      query = query.eq("creator", creator);
    }

    const { data, error } = await query;

    if (error) {
      console.error("[tokens] list failed", error.message);
      throw new Error(error.message);
    }

    const rows = data ?? [];
    let onCluster: Set<string>;
    try {
      onCluster = await mintsOnThisCluster(
        rows.map((row) => (typeof row.mint === "string" ? row.mint : ""))
      );
    } catch (chainError) {
      console.error("[tokens] cluster filter failed", chainError);
      return [];
    }

    const listed = rows.filter(
      (row) =>
        onCluster.has(row.mint) &&
        tokenListedForDirectory(typeof row.creator === "string" ? row.creator : "")
    );
    // Bonding market cap uses the live curve, same ratio as the token page.
    // The DB virtual columns are still the schema defaults and price a 30 SOL book.
    let spots = new Map<string, number>();
    try {
      spots = await curveSpotsForMints(
        listed
          .filter((row) => row.phase !== "graduated")
          .map((row) => (typeof row.mint === "string" ? row.mint : ""))
      );
    } catch (chainError) {
      console.error("[tokens] curve spots failed", chainError);
    }
    return listed.map((row) => {
      const spot = typeof row.mint === "string" ? spots.get(row.mint) : undefined;
      return spot != null && spot > 0 ? { ...row, curve_price: spot } : row;
    });
  } catch (error) {
    console.error("[tokens] list failed", error);
    return [];
  }
}

// POST /api/tokens — index a token that already exists on the launchpad program.
// The body only selects the mint. Name, creator, phase, pool, and metadata are read from chain.
export async function POST(request: NextRequest) {
  console.log("[tales.fun] FRONTEND /api/tokens POST handler invoked");
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const mint = typeof body.mint === "string" ? body.mint.trim() : "";
    if (!mint) {
      return Response.json(
        { error: "Missing required fields: mint, creator, name, symbol" },
        { status: 400 }
      );
    }
    const built = await tokenIndexRowFromChain(mint);
    if ("error" in built) {
      console.warn("[tales.fun] /api/tokens POST: chain check failed:", built.error);
      return Response.json({ error: built.error }, { status: built.status });
    }

    const { row } = built;
    if (!walletCanLaunch(typeof row.creator === "string" ? row.creator : "")) {
      return Response.json(
        { error: "Wallet is not on the launch waitlist" },
        { status: 403 }
      );
    }
    console.log("[tales.fun] /api/tokens POST: chain row mint:", row.mint);

    const { data, error } = await supabaseAdmin
      .from("tokens")
      .upsert(row, { onConflict: "mint" })
      .select()
      .single();

    if (error) {
      console.error(
        "[tales.fun] /api/tokens POST: Supabase error:",
        error.message,
        "code:",
        error.code,
        "details:",
        error.details
      );
      return Response.json({ error: "Failed to upsert token" }, { status: 500 });
    }

    console.log("[tales.fun] /api/tokens POST: Supabase upsert ok, mint:", data?.mint);
    return Response.json(data, { status: 201 });
  } catch (error) {
    console.error("[tales.fun] /api/tokens POST: handler error:", error);
    return Response.json({ error: "Failed to upsert token" }, { status: 500 });
  }
}
