import { NextRequest } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";
import { syncGraduationMetricsForMint } from "@/lib/graduationMetrics";

/**
 * POST /api/tokens/[mint]/sync-graduation
 * Persists burn metadata for graduated tokens:
 * pre_supply_raw, post_supply_raw, tokens_burned_raw, synced_at, bootstrap_signature.
 */
export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ mint: string }> }
) {
  const { mint: rawMint } = await ctx.params;
  const mintStr = rawMint?.trim();
  if (!mintStr) {
    return Response.json({ error: "Missing mint" }, { status: 400 });
  }

  let mint: PublicKey;
  try {
    mint = new PublicKey(mintStr);
  } catch {
    return Response.json({ error: "Invalid mint" }, { status: 400 });
  }

  const rpc =
    process.env.SOLANA_RPC_URL ||
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL ||
    "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");

  let bootstrapSignature: string | null = null;
  try {
    const body = (await request.json().catch(() => ({}))) as {
      bootstrapSignature?: string;
    };
    bootstrapSignature = body?.bootstrapSignature?.trim() || null;
  } catch {
    bootstrapSignature = null;
  }

  try {
    const result = await syncGraduationMetricsForMint({
      connection,
      mint,
      bootstrapSignature,
    });
    return Response.json({ ok: true, ...result });
  } catch (e) {
    return Response.json(
      { error: "sync_failed", details: e instanceof Error ? e.message : String(e) },
      { status: 500 }
    );
  }
}
