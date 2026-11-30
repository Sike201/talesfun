import { Connection } from "@solana/web3.js";
import { fetchGraduatedOmnipairMintsFromChain } from "@/lib/program";
import { fetchOmnipairPoolSnapshot } from "@/lib/omnipairPoolState";

export const dynamic = "force-dynamic";

const SPOT_CONCURRENCY = 6;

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
 * real gamm_pool on-chain. Landing uses this so mcap isn't stuck on bonding
 * virtuals when client RPC/metadata work flakes.
 */
export async function GET() {
  try {
    const connection = rpcConnection();
    const graduated = await fetchGraduatedOmnipairMintsFromChain(connection);
    const byMint: Record<string, number> = {};
    let cursor = 0;

    async function worker() {
      while (cursor < graduated.length) {
        const idx = cursor++;
        const row = graduated[idx]!;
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
        { length: Math.min(SPOT_CONCURRENCY, Math.max(graduated.length, 1)) },
        () => worker()
      )
    );

    return Response.json({
      byMint,
      graduated: graduated.length,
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
