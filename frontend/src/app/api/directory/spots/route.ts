import { PublicKey } from "@solana/web3.js";
import { directoryVaultSpots, readDirectoryChainRows } from "@/lib/curveSpots";
import { supabase } from "@/lib/supabase";
import { supabaseAdmin } from "@/lib/supabase-server";
import { publicCache } from "@/lib/readCache";
import { fetchSolUsdFromDexscreener } from "@/lib/dexscreener-sol-usd";
import { fdvUsd } from "@/lib/directoryMcap";

export const dynamic = "force-dynamic";

const DEFAULT_PK = PublicKey.default.toBase58();
/** Same window as the homepage token list. */
const MAX_SPOTS = 200;
/** Keep spots fresh — stale bonding prices on the homepage came from a long TTL. */
const SPOTS_TTL_MS = 15_000;

let spotsCache: { at: number; body: unknown } | null = null;
let spotsFlight: Promise<unknown> | null = null;

/**
 * GET /api/directory/spots
 * Live vault spot for directory mints. Pool addresses already stored in
 * Supabase skip the token-account scan. Vault balances are one batched read.
 */
async function loadSpots() {
  try {
    const solUsdPromise = fetchSolUsdFromDexscreener().catch(() => null);
    const sbRes = await supabase
      .from("tokens")
      .select("mint, gamm_pool, phase")
      .order("created_at", { ascending: false })
      .limit(MAX_SPOTS);

    const listed: { mint: string; gammPool: string; phase: string }[] = [];
    for (const row of sbRes.data ?? []) {
      const mint = typeof row.mint === "string" ? row.mint.trim() : "";
      if (!mint) continue;
      const pool = typeof row.gamm_pool === "string" ? row.gamm_pool.trim() : "";
      listed.push({
        mint,
        gammPool: pool && pool !== DEFAULT_PK ? pool : "",
        phase: typeof row.phase === "string" ? row.phase : "bonding",
      });
    }

    // Only accounts with no saved pool need a chain read. A saved pool is
    // enough to derive the vaults.
    const missingPool = listed.filter((row) => !row.gammPool).map((row) => row.mint);
    let chainRows: Awaited<ReturnType<typeof readDirectoryChainRows>> = [];
    if (missingPool.length > 0) {
      try {
        chainRows = await readDirectoryChainRows(missingPool);
      } catch (chainError) {
        console.error("[directory/spots] chain read failed", chainError);
      }
    }
    const chainByMint = new Map(chainRows.map((row) => [row.mint, row]));

    const poolTargets: { mint: string; gammPool: string }[] = [];
    const byMint: Record<string, number> = {};
    for (const row of listed) {
      const chain = chainByMint.get(row.mint);
      const pool = chain?.gammPool || row.gammPool;
      if (pool) {
        poolTargets.push({ mint: row.mint, gammPool: pool });
        continue;
      }
      if (chain && chain.phase !== "graduated" && chain.curveSpot > 0) {
        byMint[row.mint] = chain.curveSpot;
      }
    }

    let vaultSpots = new Map<string, number>();
    try {
      vaultSpots = await directoryVaultSpots(poolTargets);
    } catch (error) {
      console.error("[directory/spots] vault read failed", error);
    }
    for (const [mint, spot] of vaultSpots) byMint[mint] = spot;
    const solUsd = await solUsdPromise;
    const mcapUsdByMint: Record<string, number> = {};
    if (solUsd != null && solUsd > 0) {
      for (const [mint, spot] of Object.entries(byMint)) {
        mcapUsdByMint[mint] = fdvUsd(spot, solUsd);
      }
      // Persist so the next homepage paint is not stuck on bonding-curve prices.
      void Promise.all(
        Object.entries(byMint).map(([mint, spot]) => {
          const chain = chainByMint.get(mint);
          const patch: Record<string, unknown> = {
            current_price: spot,
            market_cap: mcapUsdByMint[mint],
            updated_at: new Date().toISOString(),
          };
          if (chain?.phase) patch.phase = chain.phase;
          if (chain?.gammPool) patch.gamm_pool = chain.gammPool;
          return supabaseAdmin
            .from("tokens")
            .update(patch)
            .eq("mint", mint)
            .then(({ error }) => {
              if (error) {
                console.warn("[directory/spots] price persist failed", mint, error.message);
              }
            });
        })
      ).catch(() => {});
    }

    return {
      byMint,
      mcapUsdByMint,
      solUsd,
      graduated: poolTargets.length,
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
