import { PublicKey } from "@solana/web3.js";
import { mintsOnThisCluster } from "@/lib/clusterMints";
import { fetchOmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import { supabase } from "@/lib/supabase";
import { supabaseAdmin } from "@/lib/supabase-server";
import { getServerConnection } from "@/lib/serverConnection";
import { publicCache } from "@/lib/readCache";
import { fetchSolUsdFromDexscreener } from "@/lib/dexscreener-sol-usd";
import { fdvUsd } from "@/lib/directoryMcap";

export const dynamic = "force-dynamic";

/** A few at a time. The RPC gateway still serializes the upstream calls. */
const SPOT_CONCURRENCY = 3;
const DEFAULT_PK = PublicKey.default.toBase58();
/** Cap priced markets so cold starts stay under ~1s. */
const MAX_SPOTS = 40;
/** Keep spots fresh — stale bonding prices on the homepage came from a long TTL. */
const SPOTS_TTL_MS = 15_000;

let spotsCache: { at: number; body: unknown } | null = null;
let spotsFlight: Promise<unknown> | null = null;

function rpcConnection() {
  return getServerConnection();
}

/**
 * GET /api/directory/spots
 * Live Omnipair/Dusk mid for graduated Supabase rows with a real gamm_pool.
 * Skips chain GPA (slow) — indexer already stores linked pool addresses.
 */
async function loadSpots() {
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

    let solUsd: number | null = null;
    try {
      solUsd = await fetchSolUsdFromDexscreener();
    } catch {
      solUsd = null;
    }
    const mcapUsdByMint: Record<string, number> = {};
    if (solUsd != null && solUsd > 0) {
      for (const [mint, spot] of Object.entries(byMint)) {
        mcapUsdByMint[mint] = fdvUsd(spot, solUsd);
      }
      // Persist so the next homepage paint is not stuck on bonding-curve prices.
      void Promise.all(
        Object.entries(byMint).map(([mint, spot]) =>
          supabaseAdmin
            .from("tokens")
            .update({
              current_price: spot,
              market_cap: mcapUsdByMint[mint],
              updated_at: new Date().toISOString(),
            })
            .eq("mint", mint)
            .then(({ error }) => {
              if (error) {
                console.warn("[directory/spots] price persist failed", mint, error.message);
              }
            })
        )
      ).catch(() => {});
    }

    return {
      byMint,
      mcapUsdByMint,
      solUsd,
      graduated: targets.length,
      priced: Object.keys(byMint).length,
    };
  } catch (error) {
    return {
      error: "Failed to load directory spots",
      details: String(error),
      byMint: {},
    };
  }
}

export async function GET() {
  if (spotsCache && Date.now() - spotsCache.at < SPOTS_TTL_MS) {
    return Response.json(spotsCache.body, {
      headers: { "Cache-Control": publicCache(30, 60) },
    });
  }
  if (!spotsFlight) {
    spotsFlight = loadSpots().finally(() => {
      spotsFlight = null;
    });
  }
  const body = await spotsFlight;
  if (body && typeof body === "object" && !("error" in body)) {
    spotsCache = { at: Date.now(), body };
  }
  return Response.json(body, {
    headers: { "Cache-Control": publicCache(30, 60) },
  });
}
