import { PublicKey } from "@solana/web3.js";
import {
  chainPhaseLabelFromTokenState,
  getReadOnlyProgram,
  getTokenStatePDA,
} from "@/lib/program";
import { getServerConnection } from "@/lib/serverConnection";
import { spotFromVirtualReserves } from "@/lib/directoryMcap";

const DEFAULT_POOL = PublicKey.default.toBase58();

export type DirectoryChainRow = {
  mint: string;
  phase: "bonding" | "ready_to_graduate" | "graduated";
  /** On-chain Dusk/Omnipair market. Null until the pool is linked. */
  gammPool: string | null;
  /** Bonding-curve spot. Frozen after graduation — do not use it as the headline. */
  curveSpot: number;
};

/**
 * One batched read of launchpad token accounts.
 * Phase and pool address come from chain, not from Supabase. A missing
 * `gamm_pool` column was leaving graduated cards on the old curve price.
 */
export async function readDirectoryChainRows(
  mints: string[]
): Promise<DirectoryChainRow[]> {
  const unique = [...new Set(mints.map((m) => m.trim()).filter(Boolean))];
  const out: DirectoryChainRow[] = [];
  if (unique.length === 0) return out;

  const pairs: { mint: string; pda: PublicKey }[] = [];
  for (const mint of unique) {
    try {
      pairs.push({ mint, pda: getTokenStatePDA(new PublicKey(mint))[0] });
    } catch {
      /* skip */
    }
  }
  if (pairs.length === 0) return out;

  const connection = getServerConnection();
  const program = getReadOnlyProgram(connection);
  const infos = await connection.getMultipleAccountsInfo(
    pairs.map((row) => row.pda)
  );

  infos.forEach((info, idx) => {
    if (!info) return;
    const mint = pairs[idx]!.mint;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const state = (program.coder.accounts as any).decode(
        "tokenState",
        info.data
      );
      const gamm =
        typeof state.gammPool?.toBase58 === "function"
          ? state.gammPool.toBase58()
          : "";
      const spot = spotFromVirtualReserves(
        state.virtualSolReserve?.toString?.() ?? state.virtualSolReserve,
        state.virtualTokenReserve?.toString?.() ?? state.virtualTokenReserve
      );
      out.push({
        mint,
        phase: chainPhaseLabelFromTokenState(state),
        gammPool: gamm && gamm !== DEFAULT_POOL ? gamm : null,
        curveSpot: spot,
      });
    } catch (error) {
      console.warn("[curve-spots] decode failed", mint, error);
    }
  });
  return out;
}

/**
 * Live bonding-curve spot (SOL per UI token) for a set of mints.
 * Graduated accounts are skipped — those market caps come from the pool.
 */
export async function curveSpotsForMints(
  mints: string[]
): Promise<Map<string, number>> {
  const rows = await readDirectoryChainRows(mints);
  const out = new Map<string, number>();
  for (const row of rows) {
    if (row.phase === "graduated") continue;
    if (row.curveSpot > 0) out.set(row.mint, row.curveSpot);
  }
  return out;
}
