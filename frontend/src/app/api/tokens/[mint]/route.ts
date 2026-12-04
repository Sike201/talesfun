import { NextRequest } from "next/server";
import { mintsOnThisCluster } from "@/lib/clusterMints";
import { publicCache, readThrough } from "@/lib/readCache";
import { supabase } from "@/lib/supabase";

// GET /api/tokens/[mint] — Supabase index row (metadata + legacy columns). Not authoritative for bonding state; UI must use on-chain TokenState.
export async function GET(
  _req: NextRequest,
  ctx: RouteContext<"/api/tokens/[mint]">
) {
  try {
    const { mint } = await ctx.params;
    const data = await readThrough("token-row", mint, 20_000, () =>
      loadTokenRow(mint)
    );
    if (!data) {
      return Response.json({ error: "Token not found" }, { status: 404 });
    }
    return Response.json(data, {
      headers: { "Cache-Control": publicCache(15, 45) },
    });
  } catch (error) {
    return Response.json(
      { error: "Failed to fetch token", details: String(error) },
      { status: 500 }
    );
  }
}

async function loadTokenRow(mint: string) {
  const { data, error } = await supabase
    .from("tokens")
    .select("*")
    .eq("mint", mint)
    .single();

  if (error) {
    if (error.code === "PGRST116") return null;
    throw new Error(error.message);
  }

  try {
    const onCluster = await mintsOnThisCluster([mint]);
    if (!onCluster.has(mint)) return null;
  } catch (chainError) {
    console.error("[tokens] cluster filter failed", chainError);
    return null;
  }

  return data;
}
