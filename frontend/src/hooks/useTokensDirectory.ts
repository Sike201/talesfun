"use client";

import { useConnection } from "@solana/wallet-adapter-react";
import { useEffect, useMemo, useState } from "react";
import {
  applyTokenMarketCapUsd,
  fetchAllTokenStatesAsTokens,
} from "@/lib/program";
import {
  enrichTokensWithMetadata,
  supabaseTokensByMint,
} from "@/lib/metadata";
import {
  applySpotMapToTokens,
  fetchDirectoryOmnipairSpots,
  unionDirectoryTokens,
} from "@/lib/directoryTokens";
import { setExploreListCache, takeExploreListCacheIfFresh } from "@/lib/exploreListCache";
import { readLocalTradeActivity } from "@/lib/recentActivityLocal";
import { isDemoMarketMint } from "@/lib/demoMarket";
import { tokenListedForDirectory } from "@/lib/launchAllowlist";
import {
  FIXED_SUPPLY,
  GRADUATION_SOL,
  TOKEN_RAW_PER_UI,
  type Token,
} from "@/types";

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

function lastTradeMs(
  mint: string,
  lastTradeByMint: Record<string, { timestamp: string }>
): number {
  const ts = lastTradeByMint[mint]?.timestamp;
  if (!ts) return 0;
  const n = new Date(ts).getTime();
  return Number.isFinite(n) ? n : 0;
}

/** Best-effort Token stubs from Supabase `select *` for first paint. */
function supabaseRowsToTokens(sbRows: unknown[], su: number | undefined): Token[] {
  const out: Token[] = [];
  for (const raw of sbRows) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const mint = typeof r.mint === "string" ? r.mint : "";
    if (!mint || isDemoMarketMint(mint)) continue;

    const solRaisedLamports = Number(r.sol_raised ?? 0);
    const solRaised =
      Number.isFinite(solRaisedLamports) && solRaisedLamports > 1e6
        ? solRaisedLamports / 1e9
        : Number.isFinite(solRaisedLamports)
          ? solRaisedLamports
          : 0;
    const phaseRaw = typeof r.phase === "string" ? r.phase : "bonding";
    const phase =
      phaseRaw === "graduated" || phaseRaw === "ready_to_graduate"
        ? phaseRaw
        : "bonding";
    // Headline market cap is FDV (spot × 1B). Post-burn float is only used to
    // recover a spot from a legacy circulating market_cap when price is missing.
    const postGradRaw = Number(r.post_graduation_supply_raw ?? 0);
    const totalSupplyRaw = Number(r.total_supply ?? 0);
    const rawToUi = (raw: number) => {
      if (!(Number.isFinite(raw) && raw > 0)) return null;
      // 9-dec: 10M+ UI is >= 1e16 (1B = 1e18, post-burn ~2.8e17).
      if (raw >= 1e16) return raw / TOKEN_RAW_PER_UI;
      // 6-dec: full 1B = 1e15, post-burn ~2.8e14 (down to ~1e13).
      // Dividing these by 1e9 showed ~$0.17 instead of ~$170.
      if (raw >= 1e13) return raw / 1e6;
      // Already UI (1B stored as 1_000_000_000).
      if (raw >= FIXED_SUPPLY * 0.5 && raw < 1e12) return raw;
      if (raw >= TOKEN_RAW_PER_UI) return raw / TOKEN_RAW_PER_UI;
      if (raw >= 1e6) return raw / 1e6;
      return raw;
    };
    const circulatingUi =
      phase === "graduated"
        ? rawToUi(postGradRaw) ?? rawToUi(totalSupplyRaw)
        : null;
    const totalSupply = FIXED_SUPPLY;
    let currentPrice =
      typeof r.current_price === "number" &&
      Number.isFinite(r.current_price) &&
      r.current_price > 0
        ? r.current_price
        : 0;
    // Derive spot from stored USD mcap when price is missing so first paint
    // isn't $0 before chain / Omnipair enrichment lands.
    const storedMcap =
      typeof r.market_cap === "number" && Number.isFinite(r.market_cap)
        ? r.market_cap
        : 0;
    if (
      !(currentPrice > 0) &&
      storedMcap > 0 &&
      su != null &&
      Number.isFinite(su) &&
      su > 0 &&
      totalSupply > 0
    ) {
      const basis =
        circulatingUi != null && circulatingUi > 0 ? circulatingUi : totalSupply;
      currentPrice = storedMcap / (basis * su);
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
      tokensSold: rawToUi(Number(r.tokens_sold ?? 0)) ?? 0,
      totalSupply,
      currentPrice,
      marketCap: storedMcap,
      launchPrice: 0,
      funders: typeof r.funders === "number" ? r.funders : 0,
      gammPool:
        typeof r.gamm_pool === "string" && r.gamm_pool ? r.gamm_pool : undefined,
    };
    out.push(applyTokenMarketCapUsd(stub, su));
  }
  return out;
}

export function useTokensDirectory() {
  const { connection } = useConnection();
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
        const fetchChainWithSu = (su: number | undefined) =>
          fetchAllTokenStatesAsTokens(connection, su).catch(() => [] as Token[]);

        // Paint Supabase first so new launches show up without waiting on GPA.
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
        // Kick chain GPA in parallel — don't block first paint on it.
        const chainPromise = fetchChainWithSu(undefined);

        // Fast path (~300–500ms): Supabase + ranking only.
        // Paint FDV from the stored spot immediately. Live Omnipair spots
        // replace that price in the background when they arrive.
        const [solUsdJson, sbJson, recentJson, devRecentJson] =
          await Promise.all([
            solUsdPromise,
            sbPromise,
            recentPromise,
            devRecentPromise,
          ]);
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
        const byMint = supabaseTokensByMint(sbRows);

        const apiRecent =
          recentJson?.byMint && typeof recentJson.byMint === "object"
            ? (recentJson.byMint as Record<string, { timestamp: string }>)
            : {};
        const devRecent =
          devRecentJson && typeof devRecentJson === "object"
            ? (devRecentJson as Record<string, { timestamp: string }>)
            : {};
        const localRecent = readLocalTradeActivity();
        const mergedRecent: Record<string, { timestamp: string }> = {
          ...devRecent,
          ...apiRecent,
        };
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

        const quickStripped = quick;
        let volCache: Record<string, string> = {};
        let chainBacked = false;
        let serverSpotByMint: Record<string, number> = {};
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
        let merged = quickStripped;
        if (quickStripped.length > 0) {
          setTokens(quickStripped);
          setRankingReady(true);
          writeCache(quickStripped);
        }

        // Spots fill graduated mcaps without blocking first paint.
        void spotsPromise.then(serverSpotsJson => {
          if (cancelled) return;
          serverSpotByMint =
            serverSpotsJson?.byMint &&
            typeof serverSpotsJson.byMint === "object"
              ? (serverSpotsJson.byMint as Record<string, number>)
              : {};
          if (!Object.keys(serverSpotByMint).length) return;
          setTokens(prev => {
            const base = prev?.length ? prev : merged;
            merged = applySpotMapToTokens(base, serverSpotByMint, su);
            writeCache(merged);
            return merged;
          });
        });

        const chainFirst = await chainPromise;
        if (cancelled) return;
        let chainRaw =
          chainFirst.length > 0 ? chainFirst : await fetchChainWithSu(su);
        if (cancelled) return;

        const chainList = chainRaw.filter(
          t => !isDemoMarketMint(t.mint) && tokenListedForDirectory(t.creator)
        );
        chainBacked = chainList.length > 0;
        const chainMints = new Set(chainList.map(t => t.mint));

        const unioned = chainList.length
          ? unionDirectoryTokens({
              chain: chainList,
              supabase: quick.filter(t => chainMints.has(t.mint)),
              previous: null,
              byMintSb: byMint,
              solUsd: su,
            })
          : quick;
        merged = applySpotMapToTokens(unioned, serverSpotByMint, su);
        setTokens(merged);
        setRankingReady(true);
        writeCache(merged);

        // Client-side spot fill for any graduated mint the server missed
        // (runs in parallel with metadata — never gated on IPFS).
        void (async () => {
          const clientSpots = await fetchDirectoryOmnipairSpots(
            connection,
            merged
          ).catch(() => new Map<string, number>());
          if (cancelled || !clientSpots.size) return;
          const combined: Record<string, number> = { ...serverSpotByMint };
          for (const [mint, spot] of clientSpots) {
            if (spot > 0) combined[mint] = spot;
          }
          setTokens(prev => {
            const base = prev?.length ? prev : merged;
            merged = applySpotMapToTokens(base, combined, su);
            writeCache(merged);
            return merged;
          });
        })();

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
  }, [connection]);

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
