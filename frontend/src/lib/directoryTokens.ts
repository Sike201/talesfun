import type { Connection } from "@solana/web3.js";
import { FIXED_SUPPLY, type Token } from "@/types";
import {
  applyTokenMarketCapUsd,
  hasRealOmnipairPoolOnChain,
} from "./program";
import { fetchOmnipairPoolSnapshotCached } from "./omnipairPoolState";
import {
  mergeTokenMetadataFromSupabaseRow,
  type SupabaseTokenRow,
} from "./metadata";

/** Prefer post-burn circulating over chain launch 1B for graduated mcap. */
function circulatingSupplyUi(a: Token, b?: Token): number {
  const candidates = [a.totalSupply, b?.totalSupply].filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0
  );
  const postBurn = candidates.find(n => n < FIXED_SUPPLY * 0.99);
  if (postBurn != null) return postBurn;
  return candidates[0] ?? FIXED_SUPPLY;
}

function phaseRank(phase: Token["phase"]): number {
  if (phase === "graduated") return 2;
  if (phase === "ready_to_graduate") return 1;
  return 0;
}

function preferLabel(a: string | undefined, b: string | undefined, weak: string[]): string {
  const aa = (a ?? "").trim();
  const bb = (b ?? "").trim();
  if (aa && !weak.includes(aa)) return aa;
  if (bb && !weak.includes(bb)) return bb;
  return aa || bb || "";
}

/** Fill metadata gaps without clobbering stronger on-chain market fields. */
function mergeWeakerIntoStronger(stronger: Token, weaker: Token): Token {
  return {
    ...stronger,
    name: preferLabel(stronger.name, weaker.name, ["Token"]),
    ticker: preferLabel(stronger.ticker, weaker.ticker, ["???", "TKN"]),
    imageUrl: stronger.imageUrl?.trim() || weaker.imageUrl || "",
    description: stronger.description?.trim() || weaker.description || "",
    about: stronger.about?.trim() || weaker.about || stronger.about,
    metadataUri: stronger.metadataUri?.trim() || weaker.metadataUri,
    twitter: stronger.twitter || weaker.twitter,
    telegram: stronger.telegram || weaker.telegram,
    website: stronger.website || weaker.website,
    gammPool: stronger.gammPool || weaker.gammPool,
    phase:
      phaseRank(weaker.phase) > phaseRank(stronger.phase)
        ? weaker.phase
        : stronger.phase,
    currentPrice:
      stronger.currentPrice > 0 ? stronger.currentPrice : weaker.currentPrice,
    solRaised: Math.max(stronger.solRaised || 0, weaker.solRaised || 0),
  };
}

/**
 * Build the landing directory list as the union of chain + Supabase tokens.
 *
 * Shows all tokens (including older curves/deployments in Supabase) rather than
 * hiding non-current-program mints. When a mint exists on-chain, chain wins
 * market fields and Supabase enriches metadata.
 */
export function unionDirectoryTokens(params: {
  chain: Token[];
  supabase: Token[];
  previous?: Token[] | null;
  byMintSb: Map<string, SupabaseTokenRow>;
  solUsd?: number | null;
}): Token[] {
  const { chain, supabase, previous, byMintSb, solUsd } = params;
  const map = new Map<string, Token>();

  for (const t of previous ?? []) {
    if (!t?.mint) continue;
    map.set(t.mint, t);
  }

  for (const t of supabase) {
    if (!t?.mint) continue;
    const existing = map.get(t.mint);
    map.set(t.mint, existing ? mergeWeakerIntoStronger(existing, t) : t);
  }

  for (const t of chain) {
    if (!t?.mint) continue;
    const withMeta = mergeTokenMetadataFromSupabaseRow(t, byMintSb.get(t.mint));
    const existing = map.get(t.mint);
    const merged = existing
      ? {
          ...withMeta,
          name: preferLabel(withMeta.name, existing.name, ["Token"]),
          ticker: preferLabel(withMeta.ticker, existing.ticker, ["???", "TKN"]),
          imageUrl: withMeta.imageUrl?.trim() || existing.imageUrl || "",
          description: withMeta.description?.trim() || existing.description || "",
          about: withMeta.about?.trim() || existing.about || withMeta.about,
          metadataUri: withMeta.metadataUri?.trim() || existing.metadataUri,
          twitter: withMeta.twitter || existing.twitter,
          telegram: withMeta.telegram || existing.telegram,
          website: withMeta.website || existing.website,
          // Chain token_state.totalSupply stays at launch 1B; keep circulating
          // from Supabase post-burn so landing mcap matches the token page.
          totalSupply: circulatingSupplyUi(existing, withMeta),
        }
      : withMeta;
    map.set(t.mint, applyTokenMarketCapUsd(merged, solUsd));
  }

  for (const [mint, t] of map) {
    map.set(mint, applyTokenMarketCapUsd(t, solUsd));
  }

  const out = Array.from(map.values());
  out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return out;
}

const SPOT_CONCURRENCY = 5;
const DIRECTORY_SPOT_TTL_MS = 30_000;

/**
 * Only strip bonding-curve pricing for graduated tokens that actually have a
 * live Omnipair pool we can price from — older tokens without a pool keep
 * their stored Supabase mcap instead of showing "$—".
 */
export function stripGraduatedCurvePricing(token: Token): Token {
  if (token.phase !== "graduated") return token;
  if (!hasRealOmnipairPoolOnChain(token)) return token;
  return { ...token, currentPrice: 0, marketCap: 0 };
}

export function applySpotMapToTokens(
  tokens: Token[],
  spotByMint: Map<string, number> | Record<string, number>,
  solUsd?: number | null
): Token[] {
  const get =
    spotByMint instanceof Map
      ? (mint: string) => spotByMint.get(mint)
      : (mint: string) => spotByMint[mint];
  return tokens.map(t => {
    const spot = get(t.mint);
    if (spot == null || !(spot > 0)) {
      return t.phase === "graduated" && hasRealOmnipairPoolOnChain(t)
        ? stripGraduatedCurvePricing(t)
        : t;
    }
    return applyTokenMarketCapUsd({ ...t, currentPrice: spot }, solUsd);
  });
}

/**
 * Live Omnipair/Dusk mid (SOL per UI token) for graduated directory rows.
 * Landing mcap should use these — not frozen bonding-curve virtuals.
 */
export async function fetchDirectoryOmnipairSpots(
  connection: Connection,
  tokens: Token[]
): Promise<Map<string, number>> {
  const targets = tokens.filter(t => hasRealOmnipairPoolOnChain(t));
  const spotByMint = new Map<string, number>();
  if (!targets.length) return spotByMint;

  let cursor = 0;

  async function worker() {
    while (cursor < targets.length) {
      const idx = cursor++;
      const t = targets[idx]!;
      const pair = t.gammPool?.trim();
      if (!pair) continue;
      try {
        const res = await fetchOmnipairPoolSnapshotCached(
          connection,
          pair,
          t.mint,
          null,
          DIRECTORY_SPOT_TTL_MS
        );
        if (res.ok && res.data.spotPriceSol > 0) {
          spotByMint.set(t.mint, res.data.spotPriceSol);
        }
      } catch {
        // Keep bonding-curve fallback for this mint.
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(SPOT_CONCURRENCY, targets.length) },
    () => worker()
  );
  await Promise.all(workers);
  return spotByMint;
}

/** Apply {@link fetchDirectoryOmnipairSpots} onto a token list (FDV mcap). */
export async function enrichDirectoryOmnipairSpots(
  connection: Connection,
  tokens: Token[],
  solUsd?: number | null
): Promise<Token[]> {
  const spotByMint = await fetchDirectoryOmnipairSpots(connection, tokens);
  if (!spotByMint.size) return tokens;
  return tokens.map(t => {
    const spot = spotByMint.get(t.mint);
    if (spot == null) return t;
    return applyTokenMarketCapUsd({ ...t, currentPrice: spot }, solUsd);
  });
}
