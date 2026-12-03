import { Connection, PublicKey } from "@solana/web3.js";
import { mintsOnThisCluster } from "@/lib/clusterMints";
import { fetchOmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import { supabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

/** Higher concurrency — each snapshot is independent RPC. */
const SPOT_CONCURRENCY = 12;
const DEFAULT_PK = PublicKey.default.toBase58();
/** Cap priced markets so cold starts stay under ~1s. */
const MAX_SPOTS = 40;

function rpcConnection(): Connection {
  const rpc =
    process.env.SOLANA_RPC_URL ||
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL ||
    "https://api.devnet.solana.com";
  return new Connection(rpc, "confirmed");
}

/**
 * GET /api/directory/spots
 * Live Omnipair/Dusk mid for graduated Supabase rows with a real gamm_pool.
 * Skips chain GPA (slow) — indexer already stores linked pool addresses.
 */
export async function GET() {
  try {
    const connection = rpcConnection();
    const sbRes = await supabase
      .from("tokens")
      .select("mint, gamm_pool, phase, updated_at")
      .eq("phase", "graduated")
      .not("gamm_pool", "is", null)
      .order("updated_at", { ascending: false })
      .limit(MAX_SPOTS);

    const candidates: { mint: string; gammPool: string }[] = [];
    for (const row of sbRes.data ?? []) {
      const m = typeof row.mint === "string" ? row.mint.trim() : "";
      const p = typeof row.gamm_pool === "string" ? row.gamm_pool.trim() : "";
      if (m && p && p !== DEFAULT_PK) candidates.push({ mint: m, gammPool: p });
    }
    let onCluster = new Set<string>();
    try {
      onCluster = await mintsOnThisCluster(candidates.map((row) => row.mint));
    } catch (chainError) {
      console.error("[directory/spots] cluster filter failed", chainError);
    }
    const poolByMint = new Map<string, string>();
    for (const row of candidates) {
      if (onCluster.has(row.mint)) poolByMint.set(row.mint, row.gammPool);
    }

    const targets = Array.from(poolByMint.entries()).map(([mint, gammPool]) => ({
      mint,
      gammPool,
    }));
    const byMint: Record<string, number> = {};
    let cursor = 0;

    async function worker() {
      while (cursor < targets.length) {
        const idx = cursor++;
        const row = targets[idx]!;
        try {
          const res = await fetchOmnipairPoolSnapshot(
            connection,
            row.gammPool,
            row.mint,
            null
          );
          if (res.ok && res.data.spotPriceSol > 0) {
            byMint[row.mint] = res.data.spotPriceSol;
          }
        } catch {
          // skip mint
        }
      }
    }

    await Promise.all(
      Array.from(
        { length: Math.min(SPOT_CONCURRENCY, Math.max(targets.length, 1)) },
        () => worker()
      )
    );

    return Response.json({
      byMint,
      graduated: targets.length,
      priced: Object.keys(byMint).length,
    });
  } catch (error) {
    return Response.json(
      {
        error: "Failed to load directory spots",
        details: String(error),
        byMint: {},
      },
      { status: 500 }
    );
  }
}
