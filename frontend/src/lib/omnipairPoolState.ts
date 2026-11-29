import { Program, AnchorProvider, BN } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { IDL as OmnipairIdl } from "@omnipair/program-interface";
import type { Omnipair } from "@omnipair/program-interface";
import {
  OMNIPAIR_PROGRAM_ID,
  deriveOmnipairReserveVault,
} from "./omnipairProgram";

export type OmnipairPoolSnapshot = {
  pair: PublicKey;
  token0: PublicKey;
  token1: PublicKey;
  lpMint: PublicKey;
  projectMint: PublicKey;
  /** 0 = project is token0, 1 = project is token1 */
  projectSide: 0 | 1;
  vaultProject: PublicKey;
  vaultSol: PublicKey;
  /** Reserve vault balance, project mint (smallest units) */
  reserveProjectRaw: string;
  /** WSOL vault balance (smallest units, 9 decimals) */
  reserveSolRaw: string;
  projectTokenDecimals: number;
  solDecimals: number;
  pairReserve0: bigint;
  pairReserve1: bigint;
  lpMintSupplyRaw: string;
  lpDecimals: number;
  walletLpBalanceRaw: string;
  /** Mid price in SOL per whole project token (vault ratio). */
  spotPriceSol: number;
  token0Decimals: number;
  token1Decimals: number;
};

export type FetchOmnipairPoolSnapshotResult =
  | { ok: true; data: OmnipairPoolSnapshot }
  | { ok: false; message: string };

type SnapshotCacheEntry = {
  expiresAt: number;
  value: FetchOmnipairPoolSnapshotResult;
};

const snapshotCache = new Map<string, SnapshotCacheEntry>();
const snapshotInFlight = new Map<string, Promise<FetchOmnipairPoolSnapshotResult>>();

function snapshotKey(
  connection: Connection,
  pairAddress: string,
  projectMintAddress: string,
  walletPubkey: PublicKey | null
): string {
  return [
    (connection.rpcEndpoint || "rpc").toLowerCase(),
    pairAddress.trim(),
    projectMintAddress.trim(),
    walletPubkey?.toBase58() || "",
  ].join("|");
}

function getReadOnlyOmnipairProgram(connection: Connection): Program<Omnipair> {
  const dummyWallet = {
    publicKey: PublicKey.default,
    signTransaction: async <T,>(tx: T) => tx,
    signAllTransactions: async <T,>(txs: T[]) => txs,
  } as AnchorWallet;
  const omnipairIdlForCluster = {
    ...OmnipairIdl,
    address: OMNIPAIR_PROGRAM_ID.toBase58(),
  };
  return new Program(
    omnipairIdlForCluster as Omnipair,
    new AnchorProvider(connection, dummyWallet, { commitment: "confirmed" })
  );
}

function bnToBigInt(v: BN | bigint | number | { toString: () => string }): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  return BigInt(v.toString());
}

async function fetchOmnipairV1PoolSnapshot(
  connection: Connection,
  pairAddress: string,
  projectMintAddress: string,
  walletPubkey: PublicKey | null
): Promise<FetchOmnipairPoolSnapshotResult> {
  let pairPk: PublicKey;
  let projectPk: PublicKey;
  try {
    pairPk = new PublicKey(pairAddress);
    projectPk = new PublicKey(projectMintAddress);
  } catch {
    return { ok: false, message: "Invalid pair or mint address" };
  }

  try {
    const program = getReadOnlyOmnipairProgram(connection);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pair = await (program.account as any).pair.fetch(pairPk);

    const token0 = pair.token0 as PublicKey;
    const token1 = pair.token1 as PublicKey;
    const lpMint = pair.lpMint as PublicKey;
    const d0 = Number(pair.token0Decimals);
    const d1 = Number(pair.token1Decimals);

    const isProj0 = token0.equals(projectPk);
    const isProj1 = token1.equals(projectPk);
    if (!isProj0 && !isProj1) {
      return { ok: false, message: "Pair does not include this token mint" };
    }

    const isSol0 = token0.equals(NATIVE_MINT);
    const isSol1 = token1.equals(NATIVE_MINT);
    if (!isSol0 && !isSol1) {
      return { ok: false, message: "Pair is not a SOL (WSOL) market" };
    }

    const projectSide: 0 | 1 = isProj0 ? 0 : 1;
    const solSide: 0 | 1 = isSol0 ? 0 : 1;

    const [vault0] = deriveOmnipairReserveVault(pairPk, token0);
    const [vault1] = deriveOmnipairReserveVault(pairPk, token1);

    const [bal0, bal1] = await Promise.all([
      connection.getTokenAccountBalance(vault0, "confirmed").catch(() => null),
      connection.getTokenAccountBalance(vault1, "confirmed").catch(() => null),
    ]);

    if (!bal0?.value || !bal1?.value) {
      return {
        ok: false,
        message: "Could not read reserve vault token balances",
      };
    }

    const reserveProjectRaw =
      projectSide === 0 ? bal0.value.amount : bal1.value.amount;
    const reserveSolRaw = solSide === 0 ? bal0.value.amount : bal1.value.amount;

    const r0 = bnToBigInt(pair.reserve0);
    const r1 = bnToBigInt(pair.reserve1);

    let lpSupply = "0";
    let lpDecimals = 6;
    try {
      const sup = await connection.getTokenSupply(lpMint, "confirmed");
      lpSupply = sup.value.amount;
      lpDecimals = sup.value.decimals;
    } catch {
      lpSupply = "0";
      lpDecimals = 6;
    }

    let walletLp = "0";
    if (walletPubkey) {
      const lpAta = getAssociatedTokenAddressSync(
        lpMint,
        walletPubkey,
        false,
        TOKEN_PROGRAM_ID
      );
      try {
        const w = await connection.getTokenAccountBalance(lpAta, "confirmed");
        walletLp = w.value.amount;
      } catch {
        walletLp = "0";
      }
    }

    const projectTokenDecimals = projectSide === 0 ? d0 : d1;
    const solDecimals = solSide === 0 ? d0 : d1;
    const projUi = Number(reserveProjectRaw) / 10 ** projectTokenDecimals;
    const solUi = Number(reserveSolRaw) / 10 ** solDecimals;
    const spotPriceSol =
      projUi > 0 && Number.isFinite(solUi / projUi) ? solUi / projUi : 0;

    return {
      ok: true,
      data: {
        pair: pairPk,
        token0,
        token1,
        lpMint,
        projectMint: projectPk,
        projectSide,
        vaultProject: projectSide === 0 ? vault0 : vault1,
        vaultSol: solSide === 0 ? vault0 : vault1,
        reserveProjectRaw,
        reserveSolRaw,
        projectTokenDecimals,
        solDecimals,
        pairReserve0: r0,
        pairReserve1: r1,
        lpMintSupplyRaw: lpSupply,
        lpDecimals,
        walletLpBalanceRaw: walletLp,
        spotPriceSol,
        token0Decimals: d0,
        token1Decimals: d1,
      },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      message: msg || "Failed to load Omnipair pair",
    };
  }
}

/**
 * Read Pair + reserve vault balances + LP supply + optional wallet LP balance.
 * Prefers Dusk when that program is deployed; otherwise Omnipair V1 (devnet).
 */
export async function fetchOmnipairPoolSnapshot(
  connection: Connection,
  pairAddress: string,
  projectMintAddress: string,
  walletPubkey: PublicKey | null
): Promise<FetchOmnipairPoolSnapshotResult> {
  try {
    // eslint-disable-next-line no-new
    new PublicKey(pairAddress);
    // eslint-disable-next-line no-new
    new PublicKey(projectMintAddress);
  } catch {
    return { ok: false, message: "Invalid pair or mint address" };
  }

  const duskProgramId = new PublicKey(
    process.env.NEXT_PUBLIC_DUSK_PROGRAM_ID ||
      "DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj"
  );
  const duskDeployed = await connection.getAccountInfo(duskProgramId, "confirmed");
  if (duskDeployed?.executable) {
    try {
      const { fetchDuskPoolSnapshot } = await import("./duskMarket");
      return await fetchDuskPoolSnapshot(
        connection,
        pairAddress,
        projectMintAddress,
        walletPubkey
      );
    } catch (error: unknown) {
      return {
        ok: false,
        message:
          error instanceof Error ? error.message : "Could not read the Dusk market",
      };
    }
  }

  return fetchOmnipairV1PoolSnapshot(
    connection,
    pairAddress,
    projectMintAddress,
    walletPubkey
  );
}

export async function fetchOmnipairPoolSnapshotCached(
  connection: Connection,
  pairAddress: string,
  projectMintAddress: string,
  walletPubkey: PublicKey | null,
  ttlMs = 5_000
): Promise<FetchOmnipairPoolSnapshotResult> {
  const key = snapshotKey(connection, pairAddress, projectMintAddress, walletPubkey);
  const now = Date.now();
  const cached = snapshotCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;

  const inFlight = snapshotInFlight.get(key);
  if (inFlight) return inFlight;

  const req = fetchOmnipairPoolSnapshot(
    connection,
    pairAddress,
    projectMintAddress,
    walletPubkey
  )
    .then((res) => {
      snapshotCache.set(key, { value: res, expiresAt: Date.now() + ttlMs });
      snapshotInFlight.delete(key);
      return res;
    })
    .catch((e) => {
      snapshotInFlight.delete(key);
      throw e;
    });

  snapshotInFlight.set(key, req);
  return req;
}
