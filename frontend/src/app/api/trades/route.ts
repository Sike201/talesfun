import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 30;
import { upsertCanonicalTrade } from "@/lib/persistCanonicalTrade";
import { getIndexerRpcConnection } from "@/lib/omnipairIndexer";
import { verifySubmittedTrade } from "@/lib/verifySubmittedTrade";

type TradeBody = {
  mint?: string;
  signature?: string;
  side?: string;
  sol_amount_raw?: string;
  token_amount_raw?: string;
  timestamp?: string;
  wallet?: string;
  price_sol?: number;
  /** bonding | omnipair — column must exist: ALTER TABLE trades ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'bonding'; */
  source?: string;
};

// POST /api/trades — idempotent trade row (unique `signature`).
// Bonding: primary writer is still the client. Omnipair: canonical rows come from
// GET/POST /api/cron/omnipair-trades (chain indexer); client POST is optional dedupe.
export async function POST(request: NextRequest) {
  console.log("[higher.run] FRONTEND /api/trades POST handler invoked");
  console.log("[higher.run] /api/trades: request received");
  try {
    const body = (await request.json()) as TradeBody;
    const mint = typeof body.mint === "string" ? body.mint.trim() : "";
    const signature = typeof body.signature === "string" ? body.signature.trim() : "";
    const side = typeof body.side === "string" ? body.side.trim() : "";
    const sol_amount_raw =
      typeof body.sol_amount_raw === "string" ? body.sol_amount_raw.trim() : "";
    const token_amount_raw =
      typeof body.token_amount_raw === "string" ? body.token_amount_raw.trim() : "";
    const wallet = typeof body.wallet === "string" ? body.wallet.trim() : "";
    const price_sol =
      typeof body.price_sol === "number" && Number.isFinite(body.price_sol)
        ? body.price_sol
        : Number(body.price_sol);
    const source = body.source === "omnipair" ? "omnipair" : "bonding";

    if (!mint || !signature || !side || !sol_amount_raw || !token_amount_raw || !wallet) {
      return Response.json({ error: "Invalid trade payload" }, { status: 400 });
    }

    const verified = await verifySubmittedTrade(getIndexerRpcConnection(), {
      mint,
      signature,
      side,
      sol_amount_raw,
      token_amount_raw,
      timestamp: body.timestamp || new Date().toISOString(),
      wallet,
      price_sol: Number.isFinite(price_sol) ? price_sol : 0,
      source,
    });
    if (!verified.ok) {
      console.warn("[higher.run] /api/trades: rejected", verified.error);
      return Response.json({ error: verified.error }, { status: verified.status });
    }

    const row = verified.row;
    console.log("[higher.run] /api/trades: verified row", {
      mint: row.mint,
      side: row.side,
      signature: `${row.signature.slice(0, 8)}…`,
    });

    const up = await upsertCanonicalTrade(row, {
      ignoreDuplicates: !verified.overwrite,
    });
    if (!up.ok) {
      console.error("[higher.run] /api/trades: Supabase upsert error:", up.error);
      return Response.json({ error: up.error }, { status: 500 });
    }

    console.log("[higher.run] /api/trades: Supabase upsert ok, id:", up.id ?? "(no id)");
    console.log(
      "[trade-history] write mint:",
      mint,
      "side:",
      side,
      "signature:",
      `${signature.slice(0, 8)}…`
    );
    return Response.json({ id: up.id, ...row }, { status: 201 });
  } catch (error) {
    console.error("[higher.run] /api/trades: handler error:", error);
    return Response.json({ error: "Failed to persist trade" }, { status: 500 });
  }
}
