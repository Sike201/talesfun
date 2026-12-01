import { Connection, PublicKey } from "@solana/web3.js";
import { getReadOnlyProgram, getTokenStatePDA } from "@/lib/program";
import { supabaseAdmin } from "@/lib/supabase-server";

export type GraduationSyncResult = {
  mint: string;
  phase: "bonding" | "ready_to_graduate" | "graduated";
  synced: boolean;
  reason?: string;
  preSupplyRaw?: string;
  postSupplyRaw?: string;
  tokensBurnedRaw?: string;
};

function toBigIntSafe(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (v && typeof v === "object" && "toString" in v) {
    return BigInt((v as { toString: () => string }).toString());
  }
  throw new Error("Cannot convert value to bigint");
}

function phaseFromState(state: unknown): "bonding" | "ready_to_graduate" | "graduated" {
  const s = state as { phase?: { graduated?: unknown; readyToGraduate?: unknown } };
  if (s?.phase?.graduated != null) return "graduated";
  if (s?.phase?.readyToGraduate != null) return "ready_to_graduate";
  return "bonding";
}

/**
 * Sync exact post-graduation burn metadata into Supabase `tokens`.
 * Uses on-chain token_state + SPL mint supply as source of truth.
 */
export async function syncGraduationMetricsForMint(params: {
  connection: Connection;
  mint: PublicKey;
  bootstrapSignature?: string | null;
}): Promise<GraduationSyncResult> {
  const { connection, mint, bootstrapSignature } = params;
  const mintStr = mint.toBase58();
  const program = getReadOnlyProgram(connection);
  const [pda] = getTokenStatePDA(mint);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await (program.account as any).tokenState.fetch(pda);
  const phase = phaseFromState(state);

  if (phase !== "graduated") {
    return {
      mint: mintStr,
      phase,
      synced: false,
      reason: "not_graduated",
    };
  }

  const supply = await connection.getTokenSupply(mint, "confirmed");
  const postSupplyRaw = BigInt(supply.value.amount);
  const preSupplyRaw = toBigIntSafe(state.totalSupply);
  const burned = preSupplyRaw > postSupplyRaw ? preSupplyRaw - postSupplyRaw : BigInt(0);

  // Persist circulating (post-burn) as `total_supply` so headline mcap =
  // spot × circulating lands in the ~4–8× mcap/liq band. Launch/pre-burn
  // and burn amounts stay in dedicated columns.
  const update: Record<string, unknown> = {
    pre_graduation_supply_raw: preSupplyRaw.toString(),
    post_graduation_supply_raw: postSupplyRaw.toString(),
    tokens_burned_raw: burned.toString(),
    total_supply: postSupplyRaw.toString(),
    graduation_synced_at: new Date().toISOString(),
  };
  if (bootstrapSignature && bootstrapSignature.trim()) {
    update.bootstrap_signature = bootstrapSignature.trim();
  }

  const { error } = await supabaseAdmin.from("tokens").update(update).eq("mint", mintStr);
  if (error) {
    throw new Error(`supabase_update_failed: ${error.message}`);
  }

  return {
    mint: mintStr,
    phase,
    synced: true,
    preSupplyRaw: preSupplyRaw.toString(),
    postSupplyRaw: postSupplyRaw.toString(),
    tokensBurnedRaw: burned.toString(),
  };
}
