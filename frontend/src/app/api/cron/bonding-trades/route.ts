import { NextRequest } from "next/server";
import { getIndexerRpcConnection } from "@/lib/omnipairIndexer";
import { indexBondingTradesForMint } from "@/lib/bondingIndexer";

/**
 * POST/GET /api/cron/bonding-trades?mint=<pubkey>&limit=120
 * Secured with Authorization: Bearer <CRON_SECRET> or x-cron-secret.
 *
 * Runs bonding-curve backfill off the request critical path and persists into `trades`.
 */
export async function POST(request: NextRequest) {
  return handle(request);
}

export async function GET(request: NextRequest) {
  return handle(request);
}

function authorize(request: NextRequest): boolean {
  const secret =
    process.env.CRON_SECRET?.trim() ||
    process.env.INDEXER_SECRET?.trim() ||
    "";
  if (!secret) return false;
  if (request.headers.get("authorization") === `Bearer ${secret}`) return true;
  if (request.headers.get("x-cron-secret") === secret) return true;
  return false;
}

async function handle(request: NextRequest) {
  if (!authorize(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const mint = request.nextUrl.searchParams.get("mint")?.trim();
  if (!mint) {
    return Response.json(
      { error: "Missing mint query param" },
      { status: 400 }
    );
  }

  const limitRaw = request.nextUrl.searchParams.get("limit");
  const limitParsed = limitRaw ? parseInt(limitRaw, 10) : 120;
  const limit =
    Number.isFinite(limitParsed) && limitParsed > 0
      ? Math.min(limitParsed, 300)
      : 120;

  try {
    const connection = getIndexerRpcConnection();
    const started = Date.now();
    const result = await indexBondingTradesForMint(connection, mint, {
      limit,
      persist: true,
      deadlineMs: Date.now() + 25_000,
    });
    const ms = Date.now() - started;

    return Response.json({
      ok: true,
      mint,
      limit,
      ms,
      signaturesFetched: result.signaturesFetched,
      tradesIndexed: result.tradesIndexed,
      inMemoryRows: result.trades.length,
    });
  } catch (e) {
    return Response.json(
      { error: "bonding_index_failed", details: e instanceof Error ? e.message : String(e) },
      { status: 500 }
    );
  }
}
