import { PublicKey } from "@solana/web3.js";
import {
  chainPhaseLabelFromTokenState,
  getReadOnlyProgram,
  getTokenStatePDA,
} from "@/lib/program";
import { getServerConnection } from "@/lib/serverConnection";
import { spotFromVirtualReserves } from "@/lib/directoryMcap";

/**
 * Live bonding-curve spot (SOL per UI token) for a set of mints.
 * One batched account read. Graduated accounts are skipped — those
 * market caps come from the Omnipair/Dusk pool, not the frozen curve.
 */
export async function curveSpotsForMints(
  mints: string[]
): Promise<Map<string, number>> {
  const unique = [...new Set(mints.map((m) => m.trim()).filter(Boolean))];
  const out = new Map<string, number>();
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
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const state = (program.coder.accounts as any).decode(
        "tokenState",
        info.data
      );
      if (chainPhaseLabelFromTokenState(state) === "graduated") return;
      const spot = spotFromVirtualReserves(
        state.virtualSolReserve?.toString?.() ?? state.virtualSolReserve,
        state.virtualTokenReserve?.toString?.() ?? state.virtualTokenReserve
      );
      if (spot > 0) out.set(pairs[idx]!.mint, spot);
    } catch (error) {
      console.warn("[curve-spots] decode failed", pairs[idx]?.mint, error);
    }
  });
  return out;
}
