import { NextRequest } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  chainPhaseLabelFromTokenState,
  getReadOnlyProgram,
  getTokenStatePDA,
} from "@/lib/program";
import { supabaseAdmin } from "@/lib/supabase-server";
import { syncGraduationMetricsForMint } from "@/lib/graduationMetrics";
import {
  loadBootstrapKeeperKeypair,
  runOmnipairBootstrapKeeperCycle,
} from "@/lib/omnipairBootstrapKeeper";

const bootstrapAttemptByMint = new Map<string, number>();
const AUTO_BOOTSTRAP_COOLDOWN_MS = 30_000;

/**
 * POST /api/tokens/[mint]/sync-phase
 * Reads on-chain `token_state` (source of truth), updates Supabase `tokens.phase` if it differs.
 * Does not sync reserves or `sol_raised` — those are indexer/backend concerns; the UI must read RPC.
 * No wallet signature — safe to call after trades or page load.
 */
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ mint: string }> }
) {
  const { mint: rawMint } = await ctx.params;
  const mint = rawMint?.trim();
  if (!mint) {
    return Response.json({ error: "Missing mint" }, { status: 400 });
  }

  const rpc =
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";

  try {
    const mintPk = new PublicKey(mint);
    const connection = new Connection(rpc, "confirmed");
    const program = getReadOnlyProgram(connection);
    const [pda] = getTokenStatePDA(mintPk);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = await (program.account as any).tokenState.fetch(pda);
    const chainPhase = chainPhaseLabelFromTokenState(state);

    const { data: row, error: selErr } = await supabaseAdmin
      .from("tokens")
      .select("mint, phase")
      .eq("mint", mint)
      .maybeSingle();

    if (selErr) {
      return Response.json({ error: selErr.message }, { status: 500 });
    }

    if (!row) {
      return Response.json({
        ok: true,
        skipped: true,
        reason: "no_supabase_row",
        chainPhase,
      });
    }

    const autoBootstrap =
      req.nextUrl.searchParams.get("bootstrap") !== "0" &&
      req.headers.get("x-auto-bootstrap") !== "0";

    const gammPk = state.gammPool as PublicKey;
    const gammIsDefault = gammPk.equals(PublicKey.default);
    const gammPool = gammIsDefault ? null : gammPk.toBase58();

    const shouldAttemptBootstrapNow = () => {
      const now = Date.now();
      const last = bootstrapAttemptByMint.get(mint) ?? 0;
      if (now - last < AUTO_BOOTSTRAP_COOLDOWN_MS) return false;
      bootstrapAttemptByMint.set(mint, now);
      return true;
    };

    const patchRow = async (fields: Record<string, unknown>) => {
      const { error: upErr } = await supabaseAdmin
        .from("tokens")
        .update(fields)
        .eq("mint", mint);
      return upErr;
    };

    if (row.phase === chainPhase) {
      const out: Record<string, unknown> = {
        ok: true,
        synced: false,
        phase: chainPhase,
      };
      // Keep gamm_pool fresh even when phase already matches (Dusk link often lands later).
      if (gammPool) {
        const gammErr = await patchRow({ gamm_pool: gammPool });
        if (gammErr) {
          out.gammPoolSyncError = gammErr.message;
        } else {
          out.gammPool = gammPool;
        }
      }
      if (chainPhase === "graduated") {
        try {
          out.graduation = await syncGraduationMetricsForMint({
            connection,
            mint: mintPk,
          });
        } catch (e) {
          out.graduationSyncError = e instanceof Error ? e.message : String(e);
        }
      }
      if (chainPhase === "graduated" && gammIsDefault && autoBootstrap) {
        if (shouldAttemptBootstrapNow()) {
          const keeper = loadBootstrapKeeperKeypair();
          if (keeper) {
            try {
              out.bootstrap = await runOmnipairBootstrapKeeperCycle({ maxMints: 1 });
            } catch (e) {
              out.bootstrapError = e instanceof Error ? e.message : String(e);
            }
          } else {
            out.bootstrapSkipped = "keeper_not_configured";
          }
        } else {
          out.bootstrapSkipped = "cooldown";
        }
      }
      return Response.json({
        ...out,
      });
    }

    const { error: upErr } = await supabaseAdmin
      .from("tokens")
      .update({
        phase: chainPhase,
        ...(gammPool ? { gamm_pool: gammPool } : {}),
      })
      .eq("mint", mint);

    if (upErr) {
      return Response.json({ error: upErr.message }, { status: 500 });
    }

    const out: Record<string, unknown> = {
      ok: true,
      synced: true,
      phase: chainPhase,
      previousPhase: row.phase,
    };

    if (chainPhase === "graduated") {
      try {
        out.graduation = await syncGraduationMetricsForMint({
          connection,
          mint: mintPk,
        });
      } catch (e) {
        out.graduationSyncError = e instanceof Error ? e.message : String(e);
      }
    }

    if (chainPhase === "graduated" && gammIsDefault && autoBootstrap) {
      if (shouldAttemptBootstrapNow()) {
        const keeper = loadBootstrapKeeperKeypair();
        if (keeper) {
          try {
            out.bootstrap = await runOmnipairBootstrapKeeperCycle({ maxMints: 1 });
          } catch (e) {
            out.bootstrapError = e instanceof Error ? e.message : String(e);
          }
        } else {
          out.bootstrapSkipped = "keeper_not_configured";
        }
      } else {
        out.bootstrapSkipped = "cooldown";
      }
    }

    return Response.json(out);
  } catch (e) {
    console.error("[sync-phase]", mint, e);
    return Response.json(
      { error: "sync_failed", details: String(e) },
      { status: 500 }
    );
  }
}
