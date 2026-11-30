import { Connection, PublicKey } from "@solana/web3.js";
import { fetchGraduatedOmnipairMintsFromChain } from "@/lib/program";
import { fetchOmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import { supabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

const SPOT_CONCURRENCY = 6;
const DEFAULT_PK = PublicKey.default.toBase58();

function rpcConnection(): Connection {
  const rpc =
    process.env.SOLANA_RPC_URL ||
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL ||
    "https://api.devnet.solana.com";
  return new Connection(rpc, "confirmed");
}

/**
 * GET /api/directory/spots
 * Live Omnipair/Dusk mid (SOL per UI token) for every graduated mint with a
 * real gamm_pool — combining current-program chain accounts AND Supabase rows
 * (so older deployments/curves also show live Omnipair market caps).
 */
export async function GET() {
  try {
    const connection = rpcConnection();
    const [chainGraduated, sbRes] = await Promise.all([
      fetchGraduatedOmnipairMintsFromChain(connection).catch(() => []),
      supabase
        .from("tokens")
        .select("mint, gamm_pool, phase")
        .eq("phase", "graduated")
        .not("gamm_pool", "is", null)
        .limit(200),
    ]);

    const poolByMint = new Map<string, string>();
    for (const row of sbRes.data ?? []) {
      const m = typeof row.mint === "string" ? row.mint.trim() : "";
      const p = typeof row.gamm_pool === "string" ? row.gamm_pool.trim() : "";
      if (m && p && p !== DEFAULT_PK) poolByMint.set(m, p);
    }
    for (const row of chainGraduated) {
      if (row.mint && row.gammPool && row.gammPool !== DEFAULT_PK) {
        poolByMint.set(row.mint, row.gammPool);
      }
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
