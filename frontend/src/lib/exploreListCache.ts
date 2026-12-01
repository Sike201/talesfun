import type { Token } from "@/types";

export type ExploreLastTradeByMint = Record<
  string,
  { timestamp: string; signature?: string; side?: string }
>;

/** In-memory list for fast Home → Explore client navigation (not SSR). */
export type ExploreListCache = {
  tokens: Token[];
  vol24hLamportsByMint: Record<string, string>;
  /** Required for trending/TOP TOKENS — without it, cache paint sorts by mcap and flashes wrong order. */
  lastTradeByMint: ExploreLastTradeByMint;
  solUsd: number | null;
  updatedAt: number;
  /** Only chain-backed snapshots are safe to flash before a refetch. */
  chainBacked: boolean;
};

const TTL_MS = 120_000;

let cache: ExploreListCache | null = null;

export function setExploreListCache(entry: {
  tokens: Token[];
  vol24hLamportsByMint: Record<string, string>;
  lastTradeByMint: ExploreLastTradeByMint;
  solUsd: number | null;
  chainBacked?: boolean;
}): void {
  cache = {
    tokens: entry.tokens,
    vol24hLamportsByMint: entry.vol24hLamportsByMint,
    lastTradeByMint: entry.lastTradeByMint,
    solUsd: entry.solUsd,
    updatedAt: Date.now(),
    chainBacked: entry.chainBacked ?? false,
  };
}

/**
 * Fresh-enough snapshot for instant Explore paint after visiting Home.
 * Requires lastTradeByMint so TOP TOKENS / trending don't flash mcap order first.
 */
export function takeExploreListCacheIfFresh(): ExploreListCache | null {
  if (!cache) return null;
  if (Date.now() - cache.updatedAt > TTL_MS) return null;
  if (!cache.chainBacked) return null;
  if (!cache.lastTradeByMint || typeof cache.lastTradeByMint !== "object") {
    return null;
  }
  return cache;
}
