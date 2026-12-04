import { PublicKey } from "@solana/web3.js";
import type { Token } from "@/types";
import type { OmnipairPoolSnapshot } from "@/lib/omnipairPoolState";

const TOKEN_PREFIX = "tales:view:token:";
const POOL_PREFIX = "tales:view:pool:";

/** Last painted token, so a refresh does not wait on the account fetch. */
export function readCachedToken(mint: string): Token | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(TOKEN_PREFIX + mint);
    if (!raw) return null;
    const token = JSON.parse(raw) as Token;
    if (!token || token.mint !== mint || !token.name) return null;
    token.createdAt = new Date(token.createdAt);
    return token;
  } catch {
    return null;
  }
}

export function writeCachedToken(token: Token): void {
  if (typeof window === "undefined" || !token.mint) return;
  try {
    sessionStorage.setItem(TOKEN_PREFIX + token.mint, JSON.stringify(token));
  } catch {
    /* private mode or quota */
  }
}

type StoredSnapshot = Omit<
  OmnipairPoolSnapshot,
  | "pair"
  | "token0"
  | "token1"
  | "lpMint"
  | "projectMint"
  | "vaultProject"
  | "vaultSol"
  | "pairReserve0"
  | "pairReserve1"
> & {
  pair: string;
  token0: string;
  token1: string;
  lpMint: string;
  projectMint: string;
  vaultProject: string;
  vaultSol: string;
  pairReserve0: string;
  pairReserve1: string;
};

function keyOf(value: PublicKey | string): string {
  return typeof value === "string" ? value : value.toBase58();
}

export function readCachedPool(
  pairAddress: string,
  projectMint: string
): OmnipairPoolSnapshot | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(POOL_PREFIX + pairAddress);
    if (!raw) return null;
    const stored = JSON.parse(raw) as StoredSnapshot;
    if (stored.projectMint !== projectMint || !(stored.spotPriceSol > 0)) {
      return null;
    }
    return {
      ...stored,
      pair: new PublicKey(stored.pair),
      token0: new PublicKey(stored.token0),
      token1: new PublicKey(stored.token1),
      lpMint: new PublicKey(stored.lpMint),
      projectMint: new PublicKey(stored.projectMint),
      vaultProject: new PublicKey(stored.vaultProject),
      vaultSol: new PublicKey(stored.vaultSol),
      pairReserve0: BigInt(stored.pairReserve0),
      pairReserve1: BigInt(stored.pairReserve1),
    };
  } catch {
    return null;
  }
}

export function writeCachedPool(snapshot: OmnipairPoolSnapshot): void {
  if (typeof window === "undefined") return;
  try {
    const stored: StoredSnapshot = {
      ...snapshot,
      pair: keyOf(snapshot.pair),
      token0: keyOf(snapshot.token0),
      token1: keyOf(snapshot.token1),
      lpMint: keyOf(snapshot.lpMint),
      projectMint: keyOf(snapshot.projectMint),
      vaultProject: keyOf(snapshot.vaultProject),
      vaultSol: keyOf(snapshot.vaultSol),
      pairReserve0: snapshot.pairReserve0.toString(),
      pairReserve1: snapshot.pairReserve1.toString(),
    };
    sessionStorage.setItem(POOL_PREFIX + stored.pair, JSON.stringify(stored));
  } catch {
    /* private mode or quota */
  }
}
