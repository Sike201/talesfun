import { supabaseAdmin } from "@/lib/supabase-server";
import { upsertLocalTrade } from "@/lib/localTradeStore";

/** Row shape for POST /api/trades and the Omnipair chain indexer (same upsert). */
export type CanonicalTradeSide =
  | "buy"
  | "sell"
  | "long"
  | "short"
  | "borrow"
  | "close_long"
  | "close_short"
  | "close_borrow"
  | "repay"
  | "liquidate";

export const CANONICAL_TRADE_SIDES: readonly CanonicalTradeSide[] = [
  "buy",
  "sell",
  "long",
  "short",
  "borrow",
  "close_long",
  "close_short",
  "close_borrow",
  "repay",
  "liquidate",
] as const;

export function isCanonicalTradeSide(side: string): side is CanonicalTradeSide {
  return (CANONICAL_TRADE_SIDES as readonly string[]).includes(side);
}

/** Persist any Omnipair Activity row (swaps, borrow, leverage, close, liquidate). */
export async function persistOmnipairActivity(
  row: Omit<CanonicalTradeRow, "source"> & { source?: "bonding" | "omnipair" }
): Promise<{ ok: true; id?: string } | { ok: false; error: string }> {
  return upsertCanonicalTrade({
    ...row,
    source: row.source ?? "omnipair",
  });
}

export type CanonicalTradeRow = {
  mint: string;
  signature: string;
  side: CanonicalTradeSide;
  sol_amount_raw: string;
  token_amount_raw: string;
  timestamp: string;
  wallet: string;
  price_sol: number;
  source: "bonding" | "omnipair";
};

export async function upsertCanonicalTrade(
  row: CanonicalTradeRow,
  opts?: { ignoreDuplicates?: boolean }
): Promise<{ ok: true; id?: string } | { ok: false; error: string }> {
  // Always journal locally so charts work even when Supabase is down.
  try {
    upsertLocalTrade(row);
  } catch (e) {
    console.warn("[trades] local journal failed", e);
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("trades")
      .upsert(row, {
        onConflict: "signature",
        ignoreDuplicates: opts?.ignoreDuplicates ?? false,
      })
      .select("id")
      .maybeSingle();

    if (error) {
      // Local copy already saved — treat as soft failure for callers that only care about persistence.
      console.warn("[trades] supabase upsert failed; kept local copy", error.message);
      return { ok: true, id: undefined };
    }
    return { ok: true, id: data?.id as string | undefined };
  } catch (e) {
    console.warn("[trades] supabase unreachable; kept local copy", e);
    return { ok: true, id: undefined };
  }
}
