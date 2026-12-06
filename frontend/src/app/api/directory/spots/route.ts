import { PublicKey } from "@solana/web3.js";
import { readDirectoryChainRows } from "@/lib/curveSpots";
import { fetchOmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import { supabase } from "@/lib/supabase";
import { supabaseAdmin } from "@/lib/supabase-server";
import { getServerConnection } from "@/lib/serverConnection";
import { publicCache } from "@/lib/readCache";
import { fetchSolUsdFromDexscreener } from "@/lib/dexscreener-sol-usd";
import { fdvUsd, headlineSpotSol } from "@/lib/directoryMcap";

export const dynamic = "force-dynamic";

/** A few at a time. The RPC gateway still serializes the upstream calls. */
const SPOT_CONCURRENCY = 3;
const DEFAULT_PK = PublicKey.default.toBase58();
/** Same window as the homepage token list. */
const MAX_SPOTS = 200;
/** Keep spots fresh — stale bonding prices on the homepage came from a long TTL. */
const SPOTS_TTL_MS = 15_000;

let spotsCache: { at: number; body: unknown } | null = null;
let spotsFlight: Promise<unknown> | null = null;

function rpcConnection() {
  return getServerConnection();
}

/**
 * GET /api/directory/spots
 * Live headline spot for every directory mint.
 * Pool addresses are read from the token account. Supabase `gamm_pool` is
 * often still null after graduation, and the stored price is the old curve.
 */
async function loadSpots() {
  try {
    const connection = rpcConnection();
    const sbRes = await supabase
      .from("tokens")
      .select("mint, gamm_pool, phase")
      .order("created_at", { ascending: false })
      .limit(MAX_SPOTS);

    const dbPoolByMint = new Map<string, string>();
    const mints: string[] = [];
    for (const row of sbRes.data ?? []) {
      const m = typeof row.mint === "string" ? row.mint.trim() : "";
      if (!m) continue;
      mints.push(m);
      const p = typeof row.gamm_pool === "string" ? row.gamm_pool.trim() : "";
      if (p && p !== DEFAULT_PK) dbPoolByMint.set(m, p);
    }

    let chainRows: Awaited<ReturnType<typeof readDirectoryChainRows>> = [];
    try {
      chainRows = await readDirectoryChainRows(mints);
    } catch (chainError) {
      console.error("[directory/spots] chain read failed", chainError);
    }
    const chainByMint = new Map(chainRows.map((row) => [row.mint, row]));

    const poolTargets: { mint: string; gammPool: string }[] = [];
    const byMint: Record<string, number> = {};
    for (const mint of mints) {
      const chain = chainByMint.get(mint);
      const pool = chain?.gammPool || dbPoolByMint.get(mint) || "";
      const graduated = chain ? chain.phase === "graduated" : !!pool;
      if (graduated && pool) {
        poolTargets.push({ mint, gammPool: pool });
        continue;
      }
      if (chain && chain.curveSpot > 0) byMint[mint] = chain.curveSpot;
    }

    let cursor = 0;

    async function worker() {
      while (cursor < poolTargets.length) {
        const idx = cursor++;
        const row = poolTargets[idx]!;
        try {
          const res = await fetchOmnipairPoolSnapshot(
            connection,
            row.gammPool,
            row.mint,
            null
          );
          const spot = res.ok ? headlineSpotSol(res.data) : 0;
          if (spot > 0) byMint[row.mint] = spot;
        } catch {
          // skip mint
        }
      }
    }

    await Promise.all(
      Array.from(
        { length: Math.min(SPOT_CONCURRENCY, Math.max(poolTargets.length, 1)) },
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
