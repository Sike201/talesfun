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
  /** Mid price in SOL per whole project token. Dusk uses the marginal spot. */
  spotPriceSol: number;
  /** Dusk risk EMA, SOL per token. Leverage admission marks collateral here. */
  emaPriceSol?: number;
  /** Dusk settlement divergence, bps. Added to initial margin on a new open. */
  settlementDivergenceBps?: number;
  /** Vault price in SOL per token. Moves on the swap itself, ahead of the mark. */
  vaultPriceSol?: number;
  token0Decimals: number;
  token1Decimals: number;
  /** GAMM virtual reserve (cash + debt), project side (smallest units). */
  virtualReserveProjectRaw?: string;
  /** GAMM virtual reserve (cash + debt), SOL side (smallest units). */
  virtualReserveSolRaw?: string;
  /** GAMM available cash reserve, project side (smallest units). */
  cashReserveProjectRaw?: string;
  /** GAMM available cash reserve, SOL side (smallest units). */
  cashReserveSolRaw?: string;
  /** Total borrowed debt (public + isolated), project side (smallest units). */
  totalDebtProjectRaw?: string;
  /** Total borrowed debt (public + isolated), SOL side (smallest units). */
  totalDebtSolRaw?: string;
  /** Public-borrow debt only, project side (excludes isolated leverage). */
  publicDebtProjectRaw?: string;
  /** Public-borrow debt only, SOL side (excludes isolated leverage). */
  publicDebtSolRaw?: string;
  /** On-chain AMM swap fee in bps (typically 30 = 0.30%). */
  swapFeeBps?: number;
  /** Fixed CF override in bps if configured, else null (dynamic CF). */
  fixedCfBps?: number | null;
  /** SOL side utilization: totalDebtSol / virtualReserveSol in [0, 1]. */
  utilizationSol?: number;
  /** Project side utilization: totalDebtProject / virtualReserveProject in [0, 1]. */
  utilizationProject?: number;
  /** On-chain program that owns this market account. */
  protocol?: "dusk" | "v1";
  /**
   * Gross leverage collateral on the quote (SOL) side — crowding book E for longs.
   * SOL UI units. Dusk markets only.
   */
  leverageQuoteCollateralSol?: number;
  /**
   * Gross leverage collateral on the base (project) side — crowding book E for shorts.
   * SOL-notional UI units. Dusk markets only.
   */
  leverageBaseCollateralSol?: number;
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
    const c0 = pair.cashReserve0 != null ? bnToBigInt(pair.cashReserve0) : r0;
    const c1 = pair.cashReserve1 != null ? bnToBigInt(pair.cashReserve1) : r1;
    const debt0 = pair.totalDebt0 != null ? bnToBigInt(pair.totalDebt0) : BigInt(0);
    const debt1 = pair.totalDebt1 != null ? bnToBigInt(pair.totalDebt1) : BigInt(0);
    const swapFeeBps =
      typeof pair.swapFeeBps === "number" && Number.isFinite(pair.swapFeeBps)
        ? pair.swapFeeBps
        : 30;
    const fixedCfBps =
      typeof pair.fixedCfBps === "number" && Number.isFinite(pair.fixedCfBps)
        ? pair.fixedCfBps
        : null;

    const virtualReserveProjectRaw = (projectSide === 0 ? r0 : r1).toString();
    const virtualReserveSolRaw = (solSide === 0 ? r0 : r1).toString();
    const cashReserveProjectRaw = (projectSide === 0 ? c0 : c1).toString();
    const cashReserveSolRaw = (solSide === 0 ? c0 : c1).toString();
    const totalDebtProjectRaw = (projectSide === 0 ? debt0 : debt1).toString();
    const totalDebtSolRaw = (solSide === 0 ? debt0 : debt1).toString();

    const vSolNum = Number(virtualReserveSolRaw);
    const vProjNum = Number(virtualReserveProjectRaw);
    const utilizationSol =
      vSolNum > 0
        ? Math.min(1, Math.max(0, Number(totalDebtSolRaw) / vSolNum))
        : 0;
    const utilizationProject =
      vProjNum > 0
        ? Math.min(1, Math.max(0, Number(totalDebtProjectRaw) / vProjNum))
        : 0;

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
    // Use GAMM virtual reserves for mid price when positive (matches xy=k invariant even under debt).
    const midProjRaw =
      BigInt(virtualReserveProjectRaw) > BigInt(0)
        ? virtualReserveProjectRaw
        : reserveProjectRaw;
    const midSolRaw =
      BigInt(virtualReserveSolRaw) > BigInt(0)
        ? virtualReserveSolRaw
        : reserveSolRaw;
    const projUi = Number(midProjRaw) / 10 ** projectTokenDecimals;
    const solUi = Number(midSolRaw) / 10 ** solDecimals;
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
        virtualReserveProjectRaw,
        virtualReserveSolRaw,
        cashReserveProjectRaw,
        cashReserveSolRaw,
        totalDebtProjectRaw,
        totalDebtSolRaw,
        swapFeeBps,
        fixedCfBps,
        utilizationSol,
        utilizationProject,
        protocol: "v1",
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

  // The old path asked the RPC whether the Dusk program exists before reading
  // the market. On this deployment Dusk is the market, so that round trip
  // only delayed the first paint.
  const requireDusk = process.env.NEXT_PUBLIC_REQUIRE_DUSK === "1";
  try {
    const { fetchDuskPoolSnapshot } = await import("./duskMarket");
    const duskRes = await fetchDuskPoolSnapshot(
      connection,
      pairAddress,
      projectMintAddress,
      walletPubkey
    );
    if (duskRes.ok) return duskRes;
    if (requireDusk) return duskRes;
  } catch (e) {
    if (requireDusk) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, message: msg || "Failed to load Dusk market" };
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

const PUBKEY_FIELDS = [
  "pair",
  "token0",
  "token1",
  "lpMint",
  "projectMint",
  "vaultProject",
  "vaultSol",
] as const;

/** Plain JSON for the shared pool route. Bigints and pubkeys are strings. */
export function snapshotToJson(snapshot: OmnipairPoolSnapshot) {
  const out: Record<string, unknown> = { ...snapshot };
  for (const field of PUBKEY_FIELDS) {
    out[field] = snapshot[field].toBase58();
  }
  out.pairReserve0 = snapshot.pairReserve0.toString();
  out.pairReserve1 = snapshot.pairReserve1.toString();
  return out;
}

export function snapshotFromJson(raw: Record<string, unknown>): OmnipairPoolSnapshot {
  const pk = (field: string) => new PublicKey(String(raw[field] ?? ""));
  return {
    ...(raw as unknown as OmnipairPoolSnapshot),
    pair: pk("pair"),
    token0: pk("token0"),
    token1: pk("token1"),
    lpMint: pk("lpMint"),
    projectMint: pk("projectMint"),
    vaultProject: pk("vaultProject"),
    vaultSol: pk("vaultSol"),
    projectSide: raw.projectSide === 1 ? 1 : 0,
    pairReserve0: BigInt(String(raw.pairReserve0 ?? "0")),
    pairReserve1: BigInt(String(raw.pairReserve1 ?? "0")),
    reserveProjectRaw: String(raw.reserveProjectRaw ?? "0"),
    reserveSolRaw: String(raw.reserveSolRaw ?? "0"),
    spotPriceSol: Number(raw.spotPriceSol ?? 0),
    vaultPriceSol: Number(raw.vaultPriceSol ?? 0),
    walletLpBalanceRaw: String(raw.walletLpBalanceRaw ?? "0"),
    lpMintSupplyRaw: String(raw.lpMintSupplyRaw ?? "0"),
  };
}
