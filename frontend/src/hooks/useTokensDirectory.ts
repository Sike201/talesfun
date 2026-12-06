"use client";

import { useEffect, useMemo, useState } from "react";
import { applyTokenMarketCapUsd } from "@/lib/program";
import { enrichTokensWithMetadata } from "@/lib/metadata";
import { applySpotMapToTokens } from "@/lib/directoryTokens";
import {
  parseSolRaisedSol,
  parseTokenUiAmount,
  spotFromStoredMcap,
} from "@/lib/directoryMcap";
import { setExploreListCache, takeExploreListCacheIfFresh } from "@/lib/exploreListCache";
import { readLocalTradeActivity } from "@/lib/recentActivityLocal";
import { isDemoMarketMint } from "@/lib/demoMarket";
import { tokenListedForDirectory } from "@/lib/launchAllowlist";
import { FIXED_SUPPLY, GRADUATION_SOL, type Token } from "@/types";

export type DirectoryTab =
  | "trending"
  | "new"
  | "near"
  | "graduated"
  | "mcap";

function bondingProgressPct(t: Token): number {
  if (t.phase === "ready_to_graduate" || t.phase === "graduated") return 100;
  if (!(t.targetSOL > 0)) return 0;
  return (t.solRaised / t.targetSOL) * 100;
}

const DEFAULT_POOL = "11111111111111111111111111111111";

function hasLinkedPool(token: Token): boolean {
  const pool = token.gammPool?.trim();
  return !!pool && pool !== DEFAULT_POOL;
}

/**
 * Live spots replace the card price. A graduated token with no pool address
 * and no live spot must not keep the frozen bonding price.
 */
function applyDirectorySpots(
  tokens: Token[],
  spotByMint: Record<string, number>,
  su: number | undefined
): Token[] {
  return applySpotMapToTokens(tokens, spotByMint, su).map((token) => {
    const live = spotByMint[token.mint];
    if (live != null && live > 0) return token;
    if (token.phase === "graduated" && !hasLinkedPool(token)) {
      return applyTokenMarketCapUsd({ ...token, currentPrice: 0 }, su);
    }
    return token;
  });
}

function lastTradeMs(
  mint: string,
  lastTradeByMint: Record<string, { timestamp: string }>
): number {
  const ts = lastTradeByMint[mint]?.timestamp;
  if (!ts) return 0;
  const n = new Date(ts).getTime();
  return Number.isFinite(n) ? n : 0;
}

/**
 * Token stubs for the landing grid.
 * Graduated rows with a linked pool do not trust `current_price` — that column
 * often still holds the bonding-curve mid. Live Omnipair spots overwrite it.
 */
function supabaseRowsToTokens(sbRows: unknown[], su: number | undefined): Token[] {
  const out: Token[] = [];
  for (const raw of sbRows) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const mint = typeof r.mint === "string" ? r.mint : "";
    if (!mint || isDemoMarketMint(mint)) continue;

    const solRaised = parseSolRaisedSol(r.sol_raised);
    const phaseRaw = typeof r.phase === "string" ? r.phase : "bonding";
    const phase =
      phaseRaw === "graduated" || phaseRaw === "ready_to_graduate"
        ? phaseRaw
        : "bonding";
    const gammPool =
      typeof r.gamm_pool === "string" && r.gamm_pool.trim()
        ? r.gamm_pool.trim()
        : undefined;
    const linkedPool =
      !!gammPool && gammPool !== "11111111111111111111111111111111";

    const curvePrice =
      typeof r.curve_price === "number" &&
      Number.isFinite(r.curve_price) &&
      r.curve_price > 0
        ? r.curve_price
        : 0;
    const storedPrice =
      typeof r.current_price === "number" &&
      Number.isFinite(r.current_price) &&
      r.current_price > 0
        ? r.current_price
        : 0;
    const storedMcap =
      typeof r.market_cap === "number" && Number.isFinite(r.market_cap)
        ? r.market_cap
        : 0;

    let currentPrice = 0;
    if (phase === "graduated" && linkedPool) {
      // Pool mid overwrites this. Do not use frozen bonding virtuals.
      currentPrice = storedPrice;
    } else if (curvePrice > 0) {
      // Live token-account virtuals. Same ratio as the token page.
      currentPrice = curvePrice;
    } else if (storedPrice > 0) {
      currentPrice = storedPrice;
    } else if (storedMcap > 0 && su != null && su > 0) {
      currentPrice = spotFromStoredMcap(storedMcap, su);
    }

    const stub: Token = {
      id: mint,
      mint,
      name: typeof r.name === "string" && r.name ? r.name : "Token",
      ticker: typeof r.symbol === "string" && r.symbol ? r.symbol : "???",
      description: typeof r.description === "string" ? r.description : "",
      about: typeof r.about === "string" ? r.about : undefined,
      imageUrl: typeof r.image_url === "string" ? r.image_url : "",
      creator: typeof r.creator === "string" ? r.creator : "",
      creatorFeeRecipient:
        typeof r.creator_fee_recipient === "string" && r.creator_fee_recipient
          ? r.creator_fee_recipient
          : typeof r.creator === "string"
            ? r.creator
            : "",
      twitter: typeof r.twitter === "string" ? r.twitter : undefined,
      telegram: typeof r.telegram === "string" ? r.telegram : undefined,
      website: typeof r.website === "string" ? r.website : undefined,
      metadataUri: typeof r.uri === "string" ? r.uri : undefined,
      createdAt:
        typeof r.created_at === "string" ? new Date(r.created_at) : new Date(),
      phase,
      solRaised,
      targetSOL: GRADUATION_SOL,
      tokensSold: parseTokenUiAmount(r.tokens_sold) ?? 0,
      totalSupply: FIXED_SUPPLY,
      currentPrice,
      marketCap: 0,
      launchPrice: 0,
      funders: typeof r.funders === "number" ? r.funders : 0,
      gammPool,
    };
    out.push(applyTokenMarketCapUsd(stub, su));
  }
  return out;
}

export function useTokensDirectory() {
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [solUsd, setSolUsd] = useState<number | null>(null);
  const [vol24hLamportsByMint, setVol24hLamportsByMint] = useState<
    Record<string, string>
  >({});
  const [lastTradeByMint, setLastTradeByMint] = useState<
    Record<string, { timestamp: string; signature?: string; side?: string }>
  >({});
  /** False until recent-activity (or a cache that includes it) is ready — avoids mcap flash. */
  const [rankingReady, setRankingReady] = useState(false);

  useEffect(() => {
    const cached = takeExploreListCacheIfFresh();
    if (cached) {
      const cleaned = cached.tokens
        .filter(t => !isDemoMarketMint(t.mint))
        .map(t =>
          t.currentPrice > 0
            ? applyTokenMarketCapUsd(t, cached.solUsd)
            : t
        );
      setTokens(cleaned);
      setSolUsd(cached.solUsd);
      setVol24hLamportsByMint(cached.vol24hLamportsByMint);
      setLastTradeByMint(cached.lastTradeByMint);
      setRankingReady(true);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        // Paint Supabase. The homepage does not scan every token account on chain.
        const sbPromise = fetch("/api/tokens?limit=200")
          .then(r => r.json())
          .catch(() => []);
        const solUsdPromise = fetch("/api/sol-usd")
          .then(r => r.json())
          .catch(() => ({}));
        const spotsPromise = fetch("/api/directory/spots")
          .then(r => r.json())
          .catch(() => ({ byMint: {} }));
        const recentPromise = fetch("/api/trades/recent-activity")
          .then(r => r.json())
          .catch(() => ({ byMint: {} }));
        const network = (process.env.NEXT_PUBLIC_NETWORK || "mainnet").toLowerCase();
        const devRecentPromise =
          network === "devnet" || network === "testnet"
            ? fetch("/dev-recent-activity.json")
                .then(r => (r.ok ? r.json() : {}))
                .catch(() => ({}))
            : Promise.resolve({});
        // Paint the index as soon as the token list is back. Live vault
        // spots fill in after that — they used to hold the whole grid.
        const [solUsdJson, sbJson] = await Promise.all([solUsdPromise, sbPromise]);
        if (cancelled) return;

        let su: number | undefined;
        if (typeof solUsdJson.solUsd === "number" && solUsdJson.solUsd > 0) {
          su = solUsdJson.solUsd;
        }
        setSolUsd(su ?? null);

        const sbRows = Array.isArray(sbJson) ? sbJson : [];
        const quick = supabaseRowsToTokens(sbRows, su).filter(
          t => !isDemoMarketMint(t.mint) && tokenListedForDirectory(t.creator)
        );
        const firstPaint = applyDirectorySpots(quick, {}, su);

        const localRecent = readLocalTradeActivity();
        const mergedRecent: Record<string, { timestamp: string }> = {};
        for (const [m, row] of Object.entries(localRecent)) {
          if (isDemoMarketMint(m)) continue;
          const prev = mergedRecent[m];
          if (
            !prev ||
            new Date(row.timestamp).getTime() > new Date(prev.timestamp).getTime()
          ) {
            mergedRecent[m] = { timestamp: row.timestamp };
          }
        }
        setLastTradeByMint(mergedRecent);
        void Promise.all([recentPromise, devRecentPromise]).then(
          ([recentJson, devRecentJson]) => {
            if (cancelled) return;
            const apiRecent =
              recentJson?.byMint && typeof recentJson.byMint === "object"
                ? (recentJson.byMint as Record<string, { timestamp: string }>)
                : {};
            const devRecent =
              devRecentJson && typeof devRecentJson === "object"
                ? (devRecentJson as Record<string, { timestamp: string }>)
                : {};
            setLastTradeByMint(prev => {
              const next: Record<string, { timestamp: string }> = {
                ...devRecent,
                ...apiRecent,
                ...prev,
              };
              return next;
            });
          }
        );

        let volCache: Record<string, string> = {};
        let chainBacked = false;
        const writeCache = (toks: Token[], vol?: Record<string, string>) => {
          if (vol) volCache = vol;
          setExploreListCache({
            tokens: toks,
            vol24hLamportsByMint: volCache,
            lastTradeByMint: mergedRecent,
            solUsd: su ?? null,
            chainBacked,
          });
        };
        let merged = firstPaint;
        setTokens(firstPaint);
        setRankingReady(true);
        writeCache(firstPaint);

        const spotsJson = await spotsPromise;
        if (cancelled) return;
        if (
          !(su != null && su > 0) &&
          typeof spotsJson?.solUsd === "number" &&
          spotsJson.solUsd > 0
        ) {
          su = spotsJson.solUsd;
          setSolUsd(spotsJson.solUsd);
        }
        const serverSpotByMint =
          spotsJson?.byMint && typeof spotsJson.byMint === "object"
            ? (spotsJson.byMint as Record<string, number>)
            : {};
        chainBacked = Object.keys(serverSpotByMint).length > 0;
        setTokens(prev => {
          const base = prev?.length ? prev : firstPaint;
          merged = applyDirectorySpots(base, serverSpotByMint, su);
          writeCache(merged);
          return merged;
        });

        void enrichTokensWithMetadata(merged, null)
          .then(withMeta => {
            if (cancelled) return;
            const metaByMint = new Map(
              withMeta
                .filter(t => !isDemoMarketMint(t.mint))
                .map(t => [t.mint, t] as const)
            );
            setTokens(prev => {
              const base = prev?.length ? prev : merged;
              merged = base.map(t => {
                const e = metaByMint.get(t.mint);
                if (!e) return t;
                // Metadata only — keep live Omnipair spot / mcap on `t`.
                return {
                  ...t,
                  name: e.name || t.name,
                  ticker: e.ticker || t.ticker,
                  imageUrl: e.imageUrl || t.imageUrl,
                  description: e.description || t.description,
                  about: e.about || t.about,
                  metadataUri: e.metadataUri || t.metadataUri,
                  twitter: e.twitter || t.twitter,
                  telegram: e.telegram || t.telegram,
                  website: e.website || t.website,
                };
              });
              writeCache(merged);
              return merged;
            });
          })
          .catch(() => {});

        // Volumes never block the grid.
        void fetch("/api/trades/volume-24h")
          .then(r => r.json())
          .then(volJson => {
            if (cancelled) return;
            const vj = volJson as { byMint?: Record<string, string> };
            const by = vj.byMint && typeof vj.byMint === "object" ? vj.byMint : {};
            setVol24hLamportsByMint(by);
            writeCache(merged, by);
          })
          .catch(() => {});
      } catch {
        if (!cancelled) {
          setTokens(prev => prev ?? []);
          setRankingReady(true);
        }
      }
    })();

    const onRecent = () => {
      const localRecent = readLocalTradeActivity();
      setLastTradeByMint(prev => {
        const next = { ...prev };
        for (const [m, row] of Object.entries(localRecent)) {
          if (isDemoMarketMint(m)) continue;
          const p = next[m];
          if (
            !p ||
            new Date(row.timestamp).getTime() > new Date(p.timestamp).getTime()
          ) {
            next[m] = { timestamp: row.timestamp };
          }
        }
        return next;
      });
    };
    window.addEventListener("tales:recent-activity", onRecent);
    return () => {
      cancelled = true;
      window.removeEventListener("tales:recent-activity", onRecent);
    };
  }, []);

  const volLamports = (mint: string) => BigInt(vol24hLamportsByMint[mint] ?? "0");

  const sortedTrending = useMemo(() => {
    const list = [...(tokens ?? [])].filter(t => !isDemoMarketMint(t.mint));
    list.sort((a, b) => {
      const ta = lastTradeMs(a.mint, lastTradeByMint);
      const tb = lastTradeMs(b.mint, lastTradeByMint);
      if (ta !== tb) return tb - ta;
      const va = volLamports(a.mint);
      const vb = volLamports(b.mint);
      if (va !== vb) return va > vb ? -1 : 1;
      return b.marketCap - a.marketCap;
    });
    return list;
  }, [tokens, lastTradeByMint, vol24hLamportsByMint]);

  const sortedNew = useMemo(() => {
    const list = [...(tokens ?? [])].filter(t => !isDemoMarketMint(t.mint));
    list.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return list;
  }, [tokens]);

  const sortedByMcap = useMemo(() => {
    const list = [...(tokens ?? [])].filter(t => !isDemoMarketMint(t.mint));
    list.sort((a, b) => b.marketCap - a.marketCap);
    return list;
  }, [tokens]);

  function filterByTab(tab: DirectoryTab, query: string): Token[] {
    const q = query.trim().toLowerCase();
    if (q) {
      const list = [...(tokens ?? [])].filter(t => !isDemoMarketMint(t.mint));
      const matched = list.filter(
        t =>
          t.name.toLowerCase().includes(q) ||
          t.ticker.toLowerCase().includes(q) ||
          t.mint.toLowerCase().includes(q)
      );
      matched.sort((a, b) => {
        const aExact = a.mint.toLowerCase() === q ? 1 : 0;
        const bExact = b.mint.toLowerCase() === q ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
        const aPref =
          a.mint.toLowerCase().startsWith(q) ||
          a.ticker.toLowerCase().startsWith(q) ||
          a.name.toLowerCase().startsWith(q)
            ? 1
            : 0;
        const bPref =
          b.mint.toLowerCase().startsWith(q) ||
          b.ticker.toLowerCase().startsWith(q) ||
          b.name.toLowerCase().startsWith(q)
            ? 1
            : 0;
        if (aPref !== bPref) return bPref - aPref;
        return b.marketCap - a.marketCap;
      });
      return matched;
    }

    switch (tab) {
      case "trending":
        return sortedTrending;
      case "new":
        return sortedNew;
      case "near":
        return sortedNew.filter(t => {
          if (t.phase === "graduated") return false;
          if (t.phase === "ready_to_graduate") return true;
          return bondingProgressPct(t) >= 75;
        });
      case "graduated":
        return sortedTrending.filter(t => t.phase === "graduated");
      case "mcap":
        return sortedByMcap;
      default:
        return sortedTrending;
    }
  }

  return {
    tokens,
    solUsd,
    vol24hLamportsByMint,
    lastTradeByMint,
    sortedTrending,
    sortedNew,
    sortedByMcap,
    filterByTab,
    loading: tokens === null || !rankingReady,
    rankingReady,
  };
}
