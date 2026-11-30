import type { Connection } from "@solana/web3.js";
import type { Token } from "@/types";
import {
  applyTokenMarketCapUsd,
  hasRealOmnipairPoolOnChain,
} from "./program";
import { fetchOmnipairPoolSnapshotCached } from "./omnipairPoolState";
import {
  mergeTokenMetadataFromSupabaseRow,
  type SupabaseTokenRow,
} from "./metadata";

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
 * Build the landing directory list.
 *
 * When `chain` is non-empty it is the mint source of truth — Supabase only
 * supplies metadata. That prevents ancient DB stubs (test4, tarikcoin, …)
 * from flashing / lingering beside live program accounts.
 *
 * When chain GPA fails (empty), fall back to Supabase (+ optional previous).
 */
export function unionDirectoryTokens(params: {
  chain: Token[];
  supabase: Token[];
  previous?: Token[] | null;
  byMintSb: Map<string, SupabaseTokenRow>;
  solUsd?: number | null;
}): Token[] {
  const { chain, supabase, previous, byMintSb, solUsd } = params;

  if (chain.length > 0) {
    const sbTokByMint = new Map(supabase.map(t => [t.mint, t]));
    const out = chain.map(t => {
      const withMeta = mergeTokenMetadataFromSupabaseRow(t, byMintSb.get(t.mint));
      const sbTok = sbTokByMint.get(t.mint);
      const merged = sbTok
        ? {
            ...withMeta,
            name: preferLabel(withMeta.name, sbTok.name, ["Token"]),
            ticker: preferLabel(withMeta.ticker, sbTok.ticker, ["???", "TKN"]),
            imageUrl: withMeta.imageUrl?.trim() || sbTok.imageUrl || "",
            description: withMeta.description?.trim() || sbTok.description || "",
            about: withMeta.about?.trim() || sbTok.about || withMeta.about,
            metadataUri: withMeta.metadataUri?.trim() || sbTok.metadataUri,
            twitter: withMeta.twitter || sbTok.twitter,
            telegram: withMeta.telegram || sbTok.telegram,
            website: withMeta.website || sbTok.website,
          }
        : withMeta;
      return applyTokenMarketCapUsd(merged, solUsd);
    });
    out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return out;
  }

  // Chain unavailable — keep prior paint if any, else Supabase stubs.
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
  const out = Array.from(map.values()).map(t =>
    applyTokenMarketCapUsd(t, solUsd)
  );
  out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return out;
}

const SPOT_CONCURRENCY = 5;
const DIRECTORY_SPOT_TTL_MS = 30_000;

/**
 * Bonding-curve virtuals freeze at graduation and diverge from Omnipair mid.
 * Zero them so the grid never shows a fake FDV while we wait for live spot.
 */
export function stripGraduatedCurvePricing(token: Token): Token {
  if (token.phase !== "graduated") return token;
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
      return t.phase === "graduated" ? stripGraduatedCurvePricing(t) : t;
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
