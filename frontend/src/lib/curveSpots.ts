import { PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import {
  chainPhaseLabelFromTokenState,
  getReadOnlyProgram,
  getTokenStatePDA,
} from "@/lib/program";
import { getServerConnection } from "@/lib/serverConnection";
import { spotFromVirtualReserves } from "@/lib/directoryMcap";
import { duskProgramPubkey } from "@/lib/duskProgramId";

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
const RESERVE_VAULT_SEED = Buffer.from("market_reserve");

function reserveVault(market: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [RESERVE_VAULT_SEED, market.toBuffer(), mint.toBuffer()],
    duskProgramPubkey()
  )[0];
}

function readU64LE(data: Uint8Array, offset: number): bigint {
  let value = BigInt(0);
  for (let i = 7; i >= 0; i--) {
    value = value * BigInt(256) + BigInt(data[offset + i] ?? 0);
  }
  return value;
}

/**
 * Vault spot for graduated markets. One batched account read.
 * Both reserves are 9-decimal, so raw SOL / raw token is SOL per UI token.
 * This is the same ratio as the pool snapshot's vault price, without the
 * market decode and mark preview that were making the homepage wait.
 */
export async function directoryVaultSpots(
  targets: { mint: string; gammPool: string }[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const rows: { mint: string; solVault: PublicKey; tokVault: PublicKey }[] = [];
  for (const target of targets) {
    try {
      const market = new PublicKey(target.gammPool);
      const project = new PublicKey(target.mint);
      rows.push({
        mint: target.mint,
        solVault: reserveVault(market, NATIVE_MINT),
        tokVault: reserveVault(market, project),
      });
    } catch {
      /* skip a bad address */
    }
  }
  if (rows.length === 0) return out;

  const connection = getServerConnection();
  const keys = rows.flatMap((row) => [row.solVault, row.tokVault]);
  const infos: Awaited<ReturnType<typeof connection.getMultipleAccountsInfo>> = [];
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = await connection.getMultipleAccountsInfo(keys.slice(i, i + 100));
    infos.push(...chunk);
  }

  rows.forEach((row, i) => {
    const solInfo = infos[i * 2]?.data;
    const tokInfo = infos[i * 2 + 1]?.data;
    if (!solInfo || solInfo.length < 72 || !tokInfo || tokInfo.length < 72) return;
    const sol = readU64LE(solInfo, 64);
    const tok = readU64LE(tokInfo, 64);
    if (sol <= BigInt(0) || tok <= BigInt(0)) return;
    const spot = Number(sol) / Number(tok);
    if (Number.isFinite(spot) && spot > 0) out.set(row.mint, spot);
  });
  return out;
}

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
