"use client";

import { use, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useSearchParams } from "next/navigation";
import Image from "next/image";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { DEMO_TOKEN, isDemoMarketMint } from "@/lib/demoMarket";
import { tokenMediaSrc } from "@/lib/tokenMedia";
import { readCachedToken, writeCachedToken } from "@/lib/viewCache";
import {
  formatUSD, formatNumber, shortenAddress, calcBondingCurveProgress,
  formatSolPerTokenPrice,
  formatTokenPriceUsd,
} from "@/lib/utils";
import {
  applyTokenMarketCapUsd,
  getReadOnlyProgram,
  getSolVaultPDA,
  getTokenStatePDA,
  tokenStateToToken,
  hasRealOmnipairPoolOnChain,
} from "@/lib/program";
import {
  enrichTokenWithFetchedMetadata,
  mergeTokenMetadataFromSupabaseRow,
  needsRemoteMetadataFetch,
  type SupabaseTokenRow,
} from "@/lib/metadata";
import { useSolUsd } from "@/hooks/useSolUsd";
import { useWalletBalances } from "@/hooks/useWalletBalances";
import { useMintHolderCount } from "@/hooks/useMintHolderCount";
import { useOmnipairPoolState } from "@/hooks/useOmnipairPoolState";
import { lamportsStrToSol, volume24hUsdFormatted } from "@/lib/volume24h";
import {
  requestTokenGraduationSync,
  requestTokenPhaseSync,
} from "@/lib/requestTokenPhaseSync";
import TokenCandlestickChart from "@/components/ui/TokenCandlestickChart";
import TradingInterface from "@/components/ui/TradingInterface";
import TokenGraduatedFeed from "@/components/token/TokenGraduatedFeed";
import TokenGraduatedInfo from "@/components/token/TokenGraduatedInfo";
import TokenPositionsList from "@/components/token/TokenPositionsList";
import { listOpenPositions } from "@/lib/openPositions";
import { Token, Trade, TOKEN_DECIMALS, TOKEN_RAW_PER_UI } from "@/types";
import { Copy, CheckCircle2 } from "lucide-react";
import toast from "react-hot-toast";
import { logTokenStateChainVsSupabase } from "@/lib/debugChainVsSupabase";
import { logBondingPanelDebug } from "@/lib/bondingCurveQuote";
import {
  bondingLiquidityUsd,
  graduatedLiquidityUsd,
  isThinLiquidity,
  launchpadMarketCapUsd,
  launchpadMcapSupplyUi,
} from "@/lib/marketStats";
import { getTokenSupplyCached } from "@/lib/rpcClientCache";
import { readLocalTradeHistory } from "@/lib/recentActivityLocal";
import { fetchNewChainTrades } from "@/lib/liveChainTrades";
import { persistLaunchpadTrade } from "@/lib/persistLaunchpadTrade";

/** Row shape from Supabase / GET /api/tokens/[mint]/trades */
type TradeHistoryRow = {
  id?: string;
  mint: string;
  signature: string;
  side: string;
  wallet?: string | null;
  sol_amount_raw?: string | null;
  token_amount_raw?: string | null;
  price_sol?: number | null;
  timestamp: string;
  source?: string | null;
};

function activityTypeFromSide(side: string | null | undefined): Trade["type"] {
  if (
    side === "sell" ||
    side === "long" ||
    side === "short" ||
    side === "borrow" ||
    side === "close_long" ||
    side === "close_short" ||
    side === "close_borrow" ||
    side === "repay" ||
    side === "liquidate"
  ) {
    return side;
  }
  return "buy";
}

function tradesFromLocalHistory(mint: string): Trade[] {
  return readLocalTradeHistory(mint).map((row, i) => {
    const solRaw = Number(row.sol_amount_raw ?? 0);
    const tokenRaw = Number(row.token_amount_raw ?? 0);
    let solAmount = Number.isFinite(solRaw) ? solRaw / 1e9 : 0;
    const tokenAmount = Number.isFinite(tokenRaw)
      ? tokenRaw / TOKEN_RAW_PER_UI
      : 0;
    let price =
      typeof row.price_sol === "number" && row.price_sol > 0
        ? row.price_sol
        : tokenAmount > 0 && solAmount >= 1e-6
          ? solAmount / tokenAmount
          : 0;
    // Dust sol invents junk unit prices — clear so UI can use live spot.
    if (solAmount > 0 && solAmount < 1e-6) {
      price = 0;
    } else if (solAmount < 1e-8 && tokenAmount > 0 && price > 1e-14) {
      solAmount = tokenAmount * price;
    }
    return {
      id: row.signature || `local-${i}`,
      tokenMint: mint,
      trader: row.wallet ?? "",
      type: activityTypeFromSide(row.side),
      solAmount,
      tokenAmount,
      price,
      timestamp: new Date(row.timestamp),
      txSignature: row.signature,
      source: "omnipair",
    } satisfies Trade;
  });
}

function tradeRowRichness(t: Trade): number {
  let score = 0;
  if (t.trader) score += 2;
  if (t.solAmount > 0) score += 2;
  if (t.tokenAmount > 0) score += 2;
  if (t.price > 0) score += 1;
  return score;
}

function mergeTradeLists(lists: Trade[][]): Trade[] {
  const bySig = new Map<string, Trade>();
  for (const list of lists) {
    for (const trade of list) {
      const key = trade.txSignature || trade.id;
      const prev = bySig.get(key);
      if (!prev || tradeRowRichness(trade) >= tradeRowRichness(prev)) {
        bySig.set(key, trade);
      }
    }
  }
  return [...bySig.values()].sort((a, b) => {
    const ta =
      a.timestamp instanceof Date
        ? a.timestamp.getTime()
        : new Date(a.timestamp).getTime();
    const tb =
      b.timestamp instanceof Date
        ? b.timestamp.getTime()
        : new Date(b.timestamp).getTime();
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
}

function mergeApiAndLocalTrades(apiRows: Trade[], mint: string): Trade[] {
  const local = tradesFromLocalHistory(mint);
  const bySig = new Map<string, Trade>();
  // Prefer the richer row for a signature (never let sparse local clobber API).
  for (const t of [...local, ...apiRows]) {
    const key = t.txSignature || t.id;
    const prev = bySig.get(key);
    if (!prev || tradeRowRichness(t) >= tradeRowRichness(prev)) {
      bySig.set(key, t);
    }
  }
  return [...bySig.values()].sort((a, b) => {
    const ta =
      a.timestamp instanceof Date
        ? a.timestamp.getTime()
        : new Date(a.timestamp).getTime();
    const tb =
      b.timestamp instanceof Date
        ? b.timestamp.getTime()
        : new Date(b.timestamp).getTime();
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
}

function mapTradeHistoryRow(row: TradeHistoryRow): Trade {
  const tokenDecimals = TOKEN_DECIMALS;
  const solRaw = Number(row.sol_amount_raw ?? 0);
  const tokenRaw = Number(row.token_amount_raw ?? 0);
  const dec = Math.max(0, Math.min(12, tokenDecimals || TOKEN_DECIMALS));
  const scale = 10 ** dec;
  let solAmount = Number.isFinite(solRaw) ? solRaw / 1e9 : 0;
  let tokenAmount = Number.isFinite(tokenRaw) ? tokenRaw / scale : 0;
  // If raw looks like it was already UI-scaled (absurd vs sol notional), rescaling once.
  if (
    tokenAmount > 1e11 &&
    solAmount >= 1e-6 &&
    Number.isFinite(Number(row.price_sol)) &&
    Number(row.price_sol) > 0
  ) {
    const implied = solAmount / Number(row.price_sol);
    if (implied > 0 && tokenAmount / implied > 1e5) {
      tokenAmount = implied;
    }
  }
  let priceSol =
    typeof row.price_sol === "number" && Number.isFinite(row.price_sol)
      ? row.price_sol
      : Number(row.price_sol);
  if (!(Number.isFinite(priceSol) && priceSol > 0)) {
    priceSol =
      tokenAmount > 0 && solAmount >= 1e-6 ? solAmount / tokenAmount : 0;
  }
  // Dust SOL (e.g. 1 lamport) invents junk unit prices — clear so UI uses spot.
  if (solAmount > 0 && solAmount < 1e-6) {
    priceSol = 0;
  } else if (solAmount < 1e-8 && tokenAmount > 0 && priceSol > 1e-14) {
    solAmount = tokenAmount * priceSol;
  }
  const src =
    row.source === "omnipair"
      ? "omnipair"
      : row.source === "bonding"
        ? "bonding"
        : undefined;
  return {
    id: typeof row.id === "string" && row.id ? row.id : row.signature,
    tokenMint: row.mint,
    trader: row.wallet ?? "",
    type: activityTypeFromSide(row.side),
    solAmount,
    tokenAmount,
    price: Number.isFinite(priceSol) ? priceSol : 0,
    timestamp: new Date(row.timestamp),
    txSignature: row.signature,
    ...(src ? { source: src } : {}),
  };
}

/** Prefer on-chain `tokenState.mint` so reads match POST /api/trades (canonical base58). */
function canonicalMintFromTokenState(state: unknown, fallback: string): string {
  const s = state as { mint?: { toBase58?: () => string } };
  if (s?.mint && typeof s.mint.toBase58 === "function") {
    return s.mint.toBase58();
  }
  return fallback;
}

function TokenWalletBalancesRow({ mint, ticker }: { mint: string; ticker: string }) {
  const { connected } = useWallet();
  const { solBalanceDisplay, tokenBalanceDisplay, loading } = useWalletBalances(mint);
  if (!connected) return null;
  return (
    <div className="mb-4 flex flex-wrap gap-8 rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3 text-sm">
      <div>
        <span className="mb-0.5 block text-[10px] font-semibold uppercase tracking-wider text-white/40">
          Wallet SOL
        </span>
        <span className="font-semibold tabular-nums text-white">
          {loading ? "…" : `${solBalanceDisplay} SOL`}
        </span>
      </div>
      <div>
        <span className="mb-0.5 block text-[10px] font-semibold uppercase tracking-wider text-white/40">
          Wallet {ticker}
        </span>
        <span className="font-semibold tabular-nums text-white">
          {loading ? "…" : tokenBalanceDisplay}
        </span>
      </div>
    </div>
  );
}

export default function TokenPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const searchParams = useSearchParams();
  const leverageParam = searchParams.get("leverage");
  const feedSectionParam = searchParams.get("section");
  const feedInitialSection =
    feedSectionParam === "holders" || feedSectionParam === "liquidity"
      ? ("holders" as const)
      : undefined;
  const [railView, setRailView] = useState<"trade" | "positions">(
    feedSectionParam === "positions" ? "positions" : "trade"
  );
  const [openPositionsCount, setOpenPositionsCount] = useState(0);
  /** Activity → Positions close handoff (position id from tales:request-close-position). */
  const [pendingClosePositionId, setPendingClosePositionId] = useState<
    string | null
  >(null);
  const tradingInitialMode =
    leverageParam === "long" || leverageParam === "short" ? ("leverage" as const) : undefined;
  const tradingLeverageDir =
    leverageParam === "long" || leverageParam === "short" ? leverageParam : undefined;
  const { connection } = useConnection();
  const walletAdapter = useWallet();
  const connectedWallet = walletAdapter.publicKey;
  const { solUsd } = useSolUsd();
  /** Latest SOL/USD for post-trade token merge without re-subscribing trade-history on every tick. */
  const solUsdRef = useRef(solUsd);
  solUsdRef.current = solUsd;
  /** For debug logs only — do not put `connectedWallet` in trade-history effect deps (wallet switches must not reset listener). */
  const walletLogRef = useRef<string | null>(null);
  walletLogRef.current = connectedWallet?.toBase58() ?? null;
  const [token, setToken] = useState<Token | null>(null);

  useLayoutEffect(() => {
    const cached = readCachedToken(id);
    if (cached) setToken(cached);
  }, [id]);

  useEffect(() => {
    if (token) writeCachedToken(token);
  }, [token]);

  useEffect(() => {
    const onRequestClose = (ev: Event) => {
      const detail = (ev as CustomEvent<{ mint?: string; positionId?: string }>)
        .detail;
      if (!detail?.positionId) return;
      if (detail.mint && token?.mint && detail.mint !== token.mint) return;
      setPendingClosePositionId(detail.positionId);
      setRailView("positions");
    };
    window.addEventListener("tales:request-close-position", onRequestClose);
    return () =>
      window.removeEventListener(
        "tales:request-close-position",
        onRequestClose
      );
  }, [token?.mint]);
  useEffect(() => {
    if (!token?.mint || token.phase !== "graduated") {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const supply = await getTokenSupplyCached(
          connection,
          new PublicKey(token.mint)
        );
        if (cancelled) return;
        const ui =
          supply.value.uiAmount != null && Number.isFinite(supply.value.uiAmount)
            ? supply.value.uiAmount
            : Number(supply.value.amount) / 10 ** supply.value.decimals;
        if (ui > 0) {
          setToken(prev =>
            prev && prev.mint === token.mint
              ? {
                  ...prev,
                  totalSupply: ui,
                }
              : prev
          );
        }
      } catch {
        /* keep prior */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connection, token?.mint, token?.phase]);

  useEffect(() => {
    const mintKey = token?.mint;
    const walletKey = connectedWallet?.toBase58();
    if (!mintKey || !walletKey) {
      setOpenPositionsCount(0);
      return;
    }
    const sync = () => {
      const mine = listOpenPositions(mintKey).filter(
        p => p.wallet === walletKey
      );
      setOpenPositionsCount(mine.length);
    };
    sync();
    const onUpdate = () => sync();
    window.addEventListener("storage", onUpdate);
    window.addEventListener("tales:positions-updated", onUpdate);
    const id = window.setInterval(sync, 2500);
    return () => {
      window.removeEventListener("storage", onUpdate);
      window.removeEventListener("tales:positions-updated", onUpdate);
      window.clearInterval(id);
    };
  }, [token?.mint, connectedWallet]);

  const [marketOpen, setMarketOpen] = useState<{
    status: "idle" | "opening" | "failed";
    error: string | null;
  }>({ status: "idle", error: null });
  const [marketOpenAttempt, setMarketOpenAttempt] = useState(0);

  useEffect(() => {
    if (!token?.mint || token.phase !== "graduated") return;
    if (hasRealOmnipairPoolOnChain(token)) return;
    const mint = token.mint;
    let cancelled = false;

    const pullChain = async () => {
      const program = getReadOnlyProgram(connection);
      const [pda] = getTokenStatePDA(new PublicKey(mint));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stateRes = await (program.account as any).tokenState.fetch(pda);
      const su = solUsdRef.current;
      const next = tokenStateToToken(stateRes, mint, { solUsd: su });
      if (cancelled) return next;
      if (hasRealOmnipairPoolOnChain(next)) {
        requestTokenPhaseSync(mint);
        setToken(prev => {
          if (!prev || prev.mint !== mint) return prev;
          return applyTokenMarketCapUsd(
            {
              ...prev,
              phase: next.phase,
              gammPool: next.gammPool,
              currentPrice: next.currentPrice,
              marketCap: next.marketCap,
              solRaised: next.solRaised,
            },
            su
          );
        });
      }
      return next;
    };

    setMarketOpen({ status: "opening", error: null });
    const timer = window.setInterval(() => {
      void pullChain().catch(() => {});
    }, 4000);

    void (async () => {
      try {
        const res = await fetch(
          `/api/tokens/${encodeURIComponent(mint)}/sync-phase`,
          { method: "POST" }
        );
        const body = (await res.json().catch(() => ({}))) as {
          bootstrapSkipped?: string;
          bootstrapError?: string;
          bootstrap?: { failed?: { error?: string }[]; skipped?: string[] };
        };
        const next = await pullChain().catch(() => null);
        if (cancelled) return;
        if (next && hasRealOmnipairPoolOnChain(next)) {
          setMarketOpen({ status: "idle", error: null });
          return;
        }
        const inFlight = (body.bootstrap?.skipped ?? []).some(s =>
          s.endsWith(":in_flight")
        );
        if (inFlight) return;
        const failed = body.bootstrap?.failed?.[0]?.error || body.bootstrapError;
        if (failed || body.bootstrapSkipped === "keeper_not_configured") {
          setMarketOpen({
            status: "failed",
            error:
              failed ||
              "The platform keeper is not configured on this server.",
          });
        }
      } catch (e) {
        if (!cancelled) {
          setMarketOpen({
            status: "failed",
            error: e instanceof Error ? e.message : "Could not open the market",
          });
        }
      }
    })();

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // marketOpenAttempt retries the same mint. gammPool ends the loop once the pool exists.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, token?.mint, token?.phase, token?.gammPool, marketOpenAttempt]);

  // Bonding pages otherwise stay frozen until a manual reload, so a curve that
  // fills while you are sitting on it never swaps the trade panel.
  useEffect(() => {
    if (!token?.mint) return;
    if (token.phase === "graduated" && hasRealOmnipairPoolOnChain(token)) return;
    const mint = token.mint;
    let cancelled = false;

    const pullChain = async () => {
      const program = getReadOnlyProgram(connection);
      const [pda] = getTokenStatePDA(new PublicKey(mint));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stateRes = await (program.account as any).tokenState.fetch(pda);
      if (cancelled) return;
      const su = solUsdRef.current;
      const next = tokenStateToToken(stateRes, mint, { solUsd: su });
      let becameGraduated = false;
      setToken(prev => {
        if (!prev || prev.mint !== mint) return prev;
        becameGraduated =
          prev.phase !== "graduated" && next.phase === "graduated";
        const same =
          prev.phase === next.phase &&
          (prev.gammPool ?? "") === (next.gammPool ?? "") &&
          Math.abs(prev.solRaised - next.solRaised) < 1e-6 &&
          Math.abs(prev.currentPrice - next.currentPrice) < 1e-12 &&
          prev.chainRealSolReserveLamports === next.chainRealSolReserveLamports &&
          prev.chainRealTokenReserveRaw === next.chainRealTokenReserveRaw;
        if (same) return prev;
        return applyTokenMarketCapUsd(
          {
            ...prev,
            phase: next.phase,
            gammPool: next.gammPool,
            currentPrice: next.currentPrice,
            marketCap: next.marketCap,
            solRaised: next.solRaised,
            tokensSold: next.tokensSold,
            totalSupply: next.totalSupply,
            chainRealSolReserveSol: next.chainRealSolReserveSol,
            chainRealSolReserveLamports: next.chainRealSolReserveLamports,
            chainRealTokenReserveRaw: next.chainRealTokenReserveRaw,
            chainVirtualSolLamports: next.chainVirtualSolLamports,
            chainVirtualTokenReserveRaw: next.chainVirtualTokenReserveRaw,
            creatorFeesEarned: next.creatorFeesEarned,
          },
          su
        );
      });
      if (becameGraduated) {
        requestTokenPhaseSync(mint);
        requestTokenGraduationSync(mint);
      }
    };

    void pullChain().catch(() => {});
    const timer = window.setInterval(() => {
      void pullChain().catch(() => {});
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connection, token?.mint, token?.phase, token?.gammPool]);

  const [trades, setTrades] = useState<Trade[]>([]);
  /** True until first trades API response lands (avoids false "no activity" while volume was slow). */
  const [tradesLoading, setTradesLoading] = useState(true);
  /** Summed lamports in last 24h for this mint (from Supabase). */
  const [volume24hLamportsStr, setVolume24hLamportsStr] = useState("0");
  const [postTradeSyncing, setPostTradeSyncing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [metadataPending, setMetadataPending] = useState(false);
  const { count: holderCount, loading: holderLoading } = useMintHolderCount(
    token?.mint,
    true,
    token?.gammPool ? [token.gammPool] : []
  );
  const omnipairPoolLiveForHook = useMemo(
    () => (token ? hasRealOmnipairPoolOnChain(token) : false),
    [token]
  );
  const {
    snapshot: omnipairSnapshot,
    error: omnipairPoolError,
  } = useOmnipairPoolState({
    pairAddress: token?.gammPool,
    projectMint: token?.mint,
    enabled: token?.phase === "graduated" && omnipairPoolLiveForHook,
  });

  const validMintPk = useMemo(() => {
    try {
      return new PublicKey(id);
    } catch {
      return null;
    }
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    const perfStart = performance.now();
    const timings: { name: string; ms: number }[] = [];

    async function timed<T>(name: string, p: Promise<T>): Promise<T> {
      const t0 = performance.now();
      const v = await p;
      timings.push({ name, ms: performance.now() - t0 });
      return v;
    }

    async function load() {
      setMetadataPending(false);
      if (isDemoMarketMint(id) || id === DEMO_TOKEN.id) {
        if (!cancelled) {
          setToken(DEMO_TOKEN);
          setMetadataPending(false);
          setTrades([]);
          setTradesLoading(false);
          setVolume24hLamportsStr("120000000000");
        }
        return;
      }
      try {
        const mint = new PublicKey(id);
        const mintFromUrl = mint.toBase58();
        const program = getReadOnlyProgram(connection);
        const [pda] = getTokenStatePDA(mint);

        const stateRes = await timed(
          "chain_tokenState",
          (program.account as any).tokenState.fetch(pda)
        );

        const canonicalMint = canonicalMintFromTokenState(stateRes, mintFromUrl);
        if (canonicalMint !== mintFromUrl) {
          console.warn(
            "[trade-history] route id mint !== on-chain tokenState.mint (using on-chain for reads)",
            mintFromUrl,
            canonicalMint
          );
        }

        const early = tokenStateToToken(stateRes, canonicalMint);
        if (!cancelled) {
          setToken(early);
          setTradesLoading(true);
          setTrades(prev =>
            prev.length > 0 ? prev : mergeApiAndLocalTrades([], canonicalMint)
          );
        }

        const gammQ = early.gammPool
          ? `&gammPool=${encodeURIComponent(early.gammPool)}`
          : "";

        // Fast path: Supabase-only (skipChain) so Activity paints in <1s.
        // Background sync fills any missing chain rows without blocking UI.
        const applyTradesBody = (
          trWrap: { ok: boolean; status: number; body: unknown },
          label: string
        ) => {
          if (cancelled) return;
          const walletAtQuery = walletLogRef.current;
          if (trWrap.ok && Array.isArray(trWrap.body)) {
            const trData = trWrap.body as TradeHistoryRow[];
            console.log(`[trade-history] ${label}`, {
              mintQueried: canonicalMint,
              walletAtQuery,
              rowCount: trData.length,
            });
            setTrades(prev =>
              mergeTradeLists([
                prev,
                mergeApiAndLocalTrades(
                  trData.map((row) => mapTradeHistoryRow(row)),
                  canonicalMint
                ),
              ])
            );
          } else {
            console.warn(`[trade-history] ${label} failed`, {
              mintQueried: canonicalMint,
              walletAtQuery,
              httpStatus: trWrap.status,
              body: trWrap.body,
            });
            const local = tradesFromLocalHistory(canonicalMint);
            if (local.length) setTrades(local);
          }
          setTradesLoading(false);
        };

        const tradesPromise = timed(
          "supabase_trades",
          fetch(
            `/api/tokens/${encodeURIComponent(canonicalMint)}/trades?limit=200&skipChain=1${gammQ}`
          ).then(async r => {
            const j = await r.json();
            return { ok: r.ok, status: r.status, body: j };
          })
        ).then(trWrap => {
          applyTradesBody(trWrap, "initial load OK");
          // Background chain sync — do not await.
          void fetch(
            `/api/tokens/${encodeURIComponent(canonicalMint)}/trades?limit=200&sync=1${gammQ}`
          )
            .then(async r => {
              const j = await r.json();
              return { ok: r.ok, status: r.status, body: j };
            })
            .then(bg => applyTradesBody(bg, "background sync"))
            .catch(e =>
              console.warn("[trade-history] background sync failed", e)
            );
          return trWrap;
        });

        const volPromise = timed(
          "volume_24h",
          fetch(
            `/api/trades/volume-24h?mint=${encodeURIComponent(canonicalMint)}&skipBonding=1`
          ).then(r => r.json())
        ).then(volRes => {
          if (cancelled) return volRes;
          const volData = volRes as {
            byMint?: Record<string, string>;
            error?: string;
          };
          if (volData && !volData.error && volData.byMint) {
            const lamports = volData.byMint[canonicalMint] ?? "0";
            setVolume24hLamportsStr(lamports);
            console.log(
              "[volume24h client] mint",
              canonicalMint,
              "raw 24h lamports sum",
              lamports,
              "sol",
              lamportsStrToSol(lamports)
            );
          }
          return volRes;
        });

        const [sbRes, , , solUsdJson] = await Promise.all([
          timed(
            "supabase_token_row",
            fetch(`/api/tokens/${encodeURIComponent(canonicalMint)}`).then(
              async r => {
                const j = await r.json();
                if (!r.ok) return null;
                if (
                  j &&
                  typeof j === "object" &&
                  "error" in j &&
                  !("mint" in j)
                ) {
                  return null;
                }
                return j as SupabaseTokenRow;
              }
            )
          ),
          tradesPromise,
          volPromise,
          timed("sol_usd", fetch("/api/sol-usd").then(r => r.json())),
        ]);

        if (cancelled) return;

        let su: number | undefined;
        if (
          typeof solUsdJson.solUsd === "number" &&
          solUsdJson.solUsd > 0
        ) {
          su = solUsdJson.solUsd;
        }

        let next = tokenStateToToken(stateRes, canonicalMint, { solUsd: su });
        const sbRow =
          sbRes &&
          typeof sbRes === "object" &&
          "mint" in sbRes &&
          typeof (sbRes as { mint: unknown }).mint === "string"
            ? (sbRes as SupabaseTokenRow)
            : null;
        logTokenStateChainVsSupabase(
          canonicalMint.slice(0, 8) + "…",
          next,
          sbRow != null ? (sbRes as Record<string, unknown>) : null
        );
        next = mergeTokenMetadataFromSupabaseRow(next, sbRow);
        next = applyTokenMarketCapUsd(next, su);
        if (sbRow?.image_url || sbRow?.description || sbRow?.about) {
          console.log(
            "[metadata] token page: image/about from Supabase",
            canonicalMint.slice(0, 8) + "…"
          );
        }

        setToken(next);
        requestTokenPhaseSync(canonicalMint);
        if (next.phase === "graduated") {
          requestTokenGraduationSync(canonicalMint);
        }

        const slowest = timings.reduce(
          (a, b) => (a.ms >= b.ms ? a : b),
          timings[0] ?? { name: "none", ms: 0 }
        );
        console.log(
          "[perf:token] requests:",
          timings.length,
          "slowest:",
          slowest.name,
          `${slowest.ms.toFixed(0)}ms`,
          "parallel block:",
          `${(performance.now() - perfStart).toFixed(0)}ms`
        );

        if (needsRemoteMetadataFetch(next)) {
          setMetadataPending(true);
          try {
            const enriched = await enrichTokenWithFetchedMetadata(next);
            if (!cancelled) setToken(applyTokenMarketCapUsd(enriched, su));
          } finally {
            if (!cancelled) setMetadataPending(false);
          }
        } else {
          console.log("[metadata] token page: no remote URI fetch needed");
        }
      } catch (e) {
        // Never fall back to unrelated mock tokens (was showing Cosmic Vibes).
        console.error("[token-page] load failed", id, e);
        if (!cancelled) {
          setMetadataPending(false);
          setTradesLoading(false);
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [id, connection]);

  useEffect(() => {
    if (!token?.mint) return;
    const mintAddress = token.mint;
    let cancelled = false;

    async function refetchTradesAndVol(apiMint: string) {
      const walletAtQuery = walletLogRef.current;
      console.log("[trade-history] refetch start (token-wide)", {
        mintQueried: apiMint,
        walletAtQuery,
      });
      try {
        const gammQ = token?.gammPool
          ? `&gammPool=${encodeURIComponent(token.gammPool)}`
          : "";
        const [tradesWrap, volRes] = await Promise.all([
          fetch(
            `/api/tokens/${encodeURIComponent(apiMint)}/trades?limit=5000${gammQ}`
          ).then(async r => ({
            ok: r.ok,
            status: r.status,
            body: await r.json(),
          })),
          fetch(
            `/api/trades/volume-24h?mint=${encodeURIComponent(apiMint)}`
          ).then(r => r.json()),
        ]);
        const wouldBeRows =
          tradesWrap.ok && Array.isArray(tradesWrap.body)
            ? (tradesWrap.body as TradeHistoryRow[]).length
            : null;
        if (cancelled) {
          console.log("[trade-history] refetch ignored (stale: effect cancelled)", {
            mintQueried: apiMint,
            walletAtQuery,
            wouldBeRowCount: wouldBeRows,
            reason: "mint_or_connection_changed_or_unmount",
          });
          return;
        }
        if (tradesWrap.ok && Array.isArray(tradesWrap.body)) {
          const trData = tradesWrap.body as TradeHistoryRow[];
          console.log("[trade-history] refetch OK", {
            mintQueried: apiMint,
            walletAtQuery,
            rowCount: trData.length,
          });
          setTrades(prev =>
            mergeTradeLists([
              prev,
              mergeApiAndLocalTrades(
                trData.map((row) => mapTradeHistoryRow(row)),
                apiMint
              ),
            ])
          );
        } else {
          const local = tradesFromLocalHistory(apiMint);
          if (local.length) setTrades(local);
          console.warn(
            "[trade-history] refetch trades HTTP/error — keeping existing Trade History rows",
            {
              mintQueried: apiMint,
              walletAtQuery,
              httpStatus: tradesWrap.status,
              body: tradesWrap.body,
            }
          );
        }
        const volData = volRes as {
          byMint?: Record<string, string>;
          error?: string;
        };
        if (volData && !volData.error && volData.byMint) {
          setVolume24hLamportsStr(volData.byMint[apiMint] ?? "0");
        } else {
          console.warn("[trade-history] volume-24h refetch unusable — leaving prior value", {
            mintQueried: apiMint,
            walletAtQuery,
            volRes,
          });
        }
      } catch (e) {
        if (cancelled) {
          console.log("[trade-history] refetch catch ignored (cancelled)", {
            mintQueried: apiMint,
            walletAtQuery,
          });
          return;
        }
        console.warn(
          "[trade-history] refetch threw — keeping existing Trade History rows",
          { mintQueried: apiMint, walletAtQuery, error: e }
        );
      }
    }

    async function refreshAfterTradeComplete() {
      setPostTradeSyncing(true);
      try {
        const mintPk = new PublicKey(mintAddress);
        const program = getReadOnlyProgram(connection);
        const [pda] = getTokenStatePDA(mintPk);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const stateRes = await (program.account as any).tokenState.fetch(pda);
        if (cancelled) return;
        const canonicalMint = canonicalMintFromTokenState(stateRes, mintAddress);

        await Promise.all([
          (async () => {
            const sbRes = await fetch(
              `/api/tokens/${encodeURIComponent(canonicalMint)}`
            ).then(async r => {
              const j = await r.json();
              if (!r.ok) return null;
              if (
                j &&
                typeof j === "object" &&
                "error" in j &&
                !("mint" in j)
              ) {
                return null;
              }
              return j as SupabaseTokenRow;
            });
            if (cancelled) return;
            const su = solUsdRef.current;
            let next = tokenStateToToken(stateRes, canonicalMint, { solUsd: su });
            const sbRow =
              sbRes &&
              typeof sbRes === "object" &&
              "mint" in sbRes &&
              typeof (sbRes as { mint: unknown }).mint === "string"
                ? (sbRes as SupabaseTokenRow)
                : null;
            logTokenStateChainVsSupabase(
              canonicalMint.slice(0, 8) + "…",
              next,
              sbRow != null ? (sbRes as Record<string, unknown>) : null
            );
            next = mergeTokenMetadataFromSupabaseRow(next, sbRow);
            next = applyTokenMarketCapUsd(next, su);
            setToken(next);
            requestTokenPhaseSync(canonicalMint);
            if (next.phase === "graduated") {
              requestTokenGraduationSync(canonicalMint);
            }
          })(),
          refetchTradesAndVol(canonicalMint),
        ]);
      } catch (e) {
        console.warn("[trade-history] post-trade token refresh failed:", e);
        if (!cancelled) await refetchTradesAndVol(mintAddress);
      } finally {
        if (!cancelled) setPostTradeSyncing(false);
      }
    }

    const onTradeComplete = (e: Event) => {
      const detail = (e as CustomEvent<{ mint?: string }>).detail;
      if (detail?.mint === mintAddress) void refreshAfterTradeComplete();
    };
    window.addEventListener("tales:trade-complete", onTradeComplete);
    return () => {
      cancelled = true;
      window.removeEventListener("tales:trade-complete", onTradeComplete);
    };
    // Trade History + listener: mint + RPC only — not `solUsd` or wallet (see `solUsdRef` / `walletLogRef`).
  }, [token?.mint, connection]);

  // Confirmed signatures on the curve vault (and the Dusk market, once linked).
  // This is what makes other people's fills show up without waiting on the indexer.
  useEffect(() => {
    if (!token?.mint || isDemoMarketMint(token.mint)) return;
    const mint = token.mint;
    const market = token.gammPool;
    let cancelled = false;
    let busy = false;
    const known = new Set<string>();
    const queued: string[] = [];

    const tick = async (hint?: string) => {
      if (cancelled) return;
      if (hint) queued.push(hint);
      if (busy) return;
      busy = true;
      try {
        const hints = queued.splice(0, queued.length);
        const rows = await fetchNewChainTrades(
          connection,
          mint,
          market,
          known,
          known.size === 0 ? 25 : 8,
          hints
        );
        if (cancelled || rows.length === 0) return;
        for (const row of rows) known.add(row.signature);
        setTrades(prev =>
          mergeTradeLists([
            prev,
            rows.map(row =>
              mapTradeHistoryRow({
                mint,
                signature: row.signature,
                side: row.side,
                wallet: row.wallet,
                sol_amount_raw: row.sol_amount_raw,
                token_amount_raw: row.token_amount_raw,
                price_sol: row.price_sol,
                timestamp: row.timestamp,
                source: row.source,
              })
            ),
          ])
        );
        setTradesLoading(false);
        for (const row of rows) {
          window.dispatchEvent(
            new CustomEvent("tales:live-trade", { detail: row })
          );
          void persistLaunchpadTrade({
            mint,
            signature: row.signature,
            side: row.side as
              | "buy"
              | "sell"
              | "long"
              | "short"
              | "borrow"
              | "close_long"
              | "close_short"
              | "close_borrow"
              | "repay"
              | "liquidate",
            sol_amount_raw: row.sol_amount_raw,
            token_amount_raw: row.token_amount_raw,
            timestamp: row.timestamp,
            wallet: row.wallet,
            price_sol: row.price_sol ?? 0,
            source: row.source,
          });
        }
      } catch {
        /* the next tick retries */
      } finally {
        busy = false;
        if (!cancelled && queued.length > 0) void tick();
      }
    };

    void tick();
    const timer = window.setInterval(() => {
      void tick();
    }, 1000);

    const logsSubs: number[] = [];
    const watch = (address: PublicKey) => {
      try {
        logsSubs.push(
          connection.onLogs(
            address,
            (info) => {
              if (info.err) return;
              void tick(info.signature);
            },
            "confirmed"
          )
        );
      } catch {
        /* HTTP poll above still runs if the websocket is down */
      }
    };
    const [vault] = getSolVaultPDA(new PublicKey(mint));
    watch(vault);
    if (market && market !== PublicKey.default.toBase58()) {
      try {
        watch(new PublicKey(market));
      } catch {
        /* a bad pool id still leaves the vault subscription and the poll */
      }
    }

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      for (const sub of logsSubs) {
        void connection.removeOnLogsListener(sub);
      }
    };
  }, [connection, token?.mint, token?.gammPool]);

  useEffect(() => {
    if (!token?.mint) return;
    console.log(
      "[volume24h client] formatted USD volume",
      volume24hUsdFormatted(volume24hLamportsStr, solUsd)
    );
  }, [token?.mint, volume24hLamportsStr, solUsd]);

  if (!token) {
    return validMintPk ? (
      <div data-tales-page className="min-h-screen bg-[#0a0a0a] px-6 py-8 max-w-6xl mx-auto">
        <div className="mb-6 flex gap-4 animate-pulse">
          <div className="h-12 w-12 rounded-lg bg-white/[0.08]" />
          <div className="flex-1 space-y-2 pt-1">
            <div className="h-5 w-48 rounded bg-white/[0.08]" />
            <div className="h-3 w-32 rounded bg-white/[0.05]" />
          </div>
        </div>
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-4 lg:col-span-2">
            <div className="h-36 rounded-2xl bg-white/[0.06] ring-1 ring-white/[0.06]" />
            <div className="h-52 rounded-2xl bg-white/[0.05] ring-1 ring-white/[0.05]" />
          </div>
          <div className="h-80 rounded-2xl bg-white/[0.06] ring-1 ring-white/[0.06]" />
        </div>
        <p className="mt-6 text-center text-xs text-white/35">Loading token…</p>
      </div>
    ) : (
      <div
        data-tales-page
        className="flex min-h-[60vh] items-center justify-center bg-[#0a0a0a]"
      >
        <p className="animate-pulse text-sm text-white/40">Loading token…</p>
      </div>
    );
  }

  const progress = calcBondingCurveProgress(token.solRaised, token.targetSOL);
  const graduated = token.phase === "graduated";
  const raiseGoal =
    solUsd != null ? formatUSD(token.targetSOL * solUsd) : `${token.targetSOL} SOL`;
  const omnipairPoolLive = hasRealOmnipairPoolOnChain(token);
  const omnipairSpotLive =
    graduated &&
    omnipairPoolLive &&
    omnipairSnapshot != null &&
    omnipairSnapshot.spotPriceSol > 0;
  // Last known spot until the live pool price arrives, then that price.
  const displayPriceSol = omnipairSpotLive
    ? omnipairSnapshot!.spotPriceSol
    : token.currentPrice > 0
      ? token.currentPrice
      : 0;
  const priceUSD = solUsd != null ? displayPriceSol * solUsd : null;
  // Market cap is FDV: spot × 1B launch supply.
  const displaySupplyUi = launchpadMcapSupplyUi(token.phase);
  const displayMarketCapUsd =
    solUsd != null && displayPriceSol > 0
      ? launchpadMarketCapUsd({
          spotSol: displayPriceSol,
          solUsd,
          phase: token.phase,
        })
      : 0;
  const poolReserveSolUi =
    omnipairSpotLive && omnipairSnapshot
      ? Number(omnipairSnapshot.reserveSolRaw) /
        10 ** omnipairSnapshot.solDecimals
      : null;
  const displayLiqUsd =
    solUsd == null
      ? null
      : omnipairSpotLive && poolReserveSolUi != null
        ? graduatedLiquidityUsd({
            reserveSol: poolReserveSolUi,
            solUsd,
          })
        : bondingLiquidityUsd({ solRaised: token.solRaised, solUsd });
  const thinLiquidity =
    displayLiqUsd != null && isThinLiquidity(displayMarketCapUsd, displayLiqUsd);

  const volume24hUsdLabel = volume24hUsdFormatted(volume24hLamportsStr, solUsd);

  const copyMint = () => {
    navigator.clipboard.writeText(token.mint);
    setCopied(true);
    toast.success("Copied");
    setTimeout(() => setCopied(false), 2000);
  };

  if (!graduated) {
    return (
      <BondingPhasePage
        token={token}
        trades={trades}
        tradesLoading={tradesLoading}
        volume24hUsdLabel={volume24hUsdLabel}
        holderCount={holderCount}
        holderLoading={holderLoading}
        progress={progress}
        raiseGoal={raiseGoal}
        solUsd={solUsd}
        copied={copied}
        copyMint={copyMint}
        metadataPending={metadataPending}
        displayLiqUsd={displayLiqUsd}
        feedInitialSection={feedInitialSection}
      />
    );
  }

  return (
    <div data-tales-page className="min-h-screen">
      <div className="token-page">

        <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex gap-3.5">
            <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-full bg-white/[0.06]">
              {metadataPending && !tokenMediaSrc(token.imageUrl) ? (
                <div className="absolute inset-0 animate-pulse bg-zinc-800/80" aria-hidden />
              ) : tokenMediaSrc(token.imageUrl) ? (
                <Image src={tokenMediaSrc(token.imageUrl)!} alt={token.name} fill className="object-cover" unoptimized />
              ) : (
                <div className="absolute inset-0 flex items-center justify-center text-lg font-semibold text-white/45">
                  {token.ticker.slice(0, 2).toUpperCase()}
                </div>
              )}
            </div>
            <div className="min-w-0 pt-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[1.65rem] font-semibold tracking-tight text-white">
                  {token.name}
                </h1>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] font-medium text-white/55">
                  ${token.ticker}
                </span>
                {isDemoMarketMint(token.mint) ? (
                  <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] font-medium text-white/45">
                    Demo
                  </span>
                ) : omnipairPoolLive ? (
                  <span className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] font-medium text-white/55">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src="/icons/omnipair/favicon.svg"
                      alt=""
                      className="h-3.5 w-3.5"
                    />
                    Omnipair
                  </span>
                ) : (
                  <span className="rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-200/80">
                    Pool pending
                  </span>
                )}
                <button
                  type="button"
                  onClick={copyMint}
                  className="ml-1 inline-flex items-center gap-1 font-mono text-[11px] text-white/35 transition-colors hover:text-white/65"
                >
                  {shortenAddress(token.mint, 4)}
                  {copied ? <CheckCircle2 size={12} className="text-emerald-400" /> : <Copy size={12} />}
                </button>
              </div>
            </div>
          </div>
        </header>

        <div className="token-stat-strip">
          <div>
            <p className="token-stat-label">Market cap</p>
            <p className="token-stat-value">
              {displaySupplyUi > 0 && displayMarketCapUsd > 0
                ? formatUSD(displayMarketCapUsd)
                : "…"}
            </p>
          </div>
          <div>
            <p className="token-stat-label">Price</p>
            <p className="token-stat-value tabular-nums">
              {priceUSD != null
                ? formatTokenPriceUsd(priceUSD)
                : formatSolPerTokenPrice(displayPriceSol)}
            </p>
          </div>
          <div>
            <p className="token-stat-label">24h volume</p>
            <p className="token-stat-value">{volume24hUsdLabel}</p>
          </div>
          <div>
            <p className="token-stat-label">Liquidity</p>
            <p className="token-stat-value inline-flex flex-wrap items-baseline gap-2">
              {displayLiqUsd != null ? formatUSD(displayLiqUsd) : "—"}
              {thinLiquidity ? (
                <span
                  className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300/90"
                  title="Small pool: prices move a lot on small trades"
                >
                  Thin
                </span>
              ) : null}
            </p>
          </div>
          <div>
            <p className="token-stat-label">Holders</p>
            <p className="token-stat-value">
              {holderLoading ? "…" : formatNumber(holderCount ?? 0)}
            </p>
          </div>
        </div>

        <div className="token-layout-main">
          <div className="token-layout-chart">
            <TokenCandlestickChart
              mint={token.mint}
              ticker={token.ticker}
              solUsd={solUsd}
              livePriceSol={displayPriceSol > 0 ? displayPriceSol : null}
              totalSupply={displaySupplyUi > 0 ? displaySupplyUi : null}
              liveMarketCapUsd={
                displayMarketCapUsd > 0 ? displayMarketCapUsd : null
              }
            />
          </div>

          <div className="token-layout-below">
            <TokenGraduatedFeed
              token={token}
              trades={trades}
              solUsd={solUsd}
              holderCount={holderCount}
              holderLoading={holderLoading}
              tradesLoading={tradesLoading}
              omnipairPoolSnapshot={
                omnipairPoolLive ? omnipairSnapshot ?? null : null
              }
              poolReady={Boolean(
                omnipairPoolLive &&
                  omnipairSnapshot &&
                  omnipairSnapshot.spotPriceSol > 0
              )}
              initialSection={feedInitialSection}
            />

            <TokenGraduatedInfo
              token={token}
              copied={copied}
              onCopyMint={copyMint}
              omnipairSnapshot={omnipairPoolLive ? omnipairSnapshot : null}
              solUsd={solUsd}
              creatorFeesSol={token.creatorFeesEarned}
              showCreatorFees={Boolean(
                connectedWallet &&
                  (connectedWallet.toBase58() === token.creator ||
                    connectedWallet.toBase58() === token.creatorFeeRecipient)
              )}
              metadataPending={metadataPending}
            />
          </div>

          <div className="token-layout-rail flex flex-col gap-3">
            {/* Subtle Trade / Positions tab bar sitting right on top of the trading panel */}
            <div
              className="flex items-center justify-between px-1"
              role="tablist"
              aria-label="Trading panel view"
            >
              <div className="inline-flex items-center gap-1 rounded-lg bg-white/[0.03] p-0.5 border border-white/[0.06]">
                <button
                  type="button"
                  role="tab"
                  aria-selected={railView === "trade"}
                  onClick={() => setRailView("trade")}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    railView === "trade"
                      ? "bg-white/[0.1] text-white"
                      : "text-white/45 hover:text-white/75"
                  }`}
                >
                  Trade
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={railView === "positions"}
                  onClick={() => setRailView("positions")}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    railView === "positions"
                      ? "bg-white/[0.1] text-white"
                      : "text-white/45 hover:text-white/75"
                  }`}
                >
                  Positions
                  {openPositionsCount > 0 ? (
                    <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-emerald-400/15 px-1 text-[10px] font-semibold tabular-nums text-emerald-300">
                      {openPositionsCount}
                    </span>
                  ) : null}
                </button>
              </div>
            </div>

            <div className={railView === "trade" ? undefined : "hidden"}>
              <TradingInterface
                token={token}
                spotPriceSol={
                  omnipairPoolLive &&
                  omnipairSnapshot &&
                  omnipairSnapshot.spotPriceSol > 0
                    ? omnipairSnapshot.spotPriceSol
                    : null
                }
                omnipairPoolSnapshot={
                  omnipairPoolLive ? omnipairSnapshot ?? null : null
                }
                poolResolving={omnipairPoolLive && !omnipairSpotLive}
                initialMode={tradingInitialMode}
                initialLeverageDirection={tradingLeverageDir}
              />
            </div>
            <div
              className={
                railView === "positions"
                  ? "rounded-2xl border border-white/[0.08] bg-[#111111] p-3.5"
                  : "hidden"
              }
            >
              <TokenPositionsList
                mint={token.mint}
                ticker={token.ticker}
                imageUrl={tokenMediaSrc(token.imageUrl) ?? token.imageUrl}
                totalSupply={displaySupplyUi}
                trades={trades}
                spotSol={
                  omnipairPoolLive &&
                  omnipairSnapshot &&
                  omnipairSnapshot.spotPriceSol > 0
                    ? omnipairSnapshot.spotPriceSol
                    : displayPriceSol
                }
                solUsd={solUsd}
                connectedWallet={connectedWallet?.toBase58() ?? null}
                omnipairPoolSnapshot={
                  omnipairPoolLive ? omnipairSnapshot ?? null : null
                }
                onCountChange={setOpenPositionsCount}
                pendingClosePositionId={pendingClosePositionId}
                onPendingCloseConsumed={() => setPendingClosePositionId(null)}
              />
            </div>

            {/* Wallet balance strip removed — balances are shown inline inside Swap/Borrow/Leverage */}

            {!omnipairPoolLive && !isDemoMarketMint(token.mint) ? (
              <div className="rounded-xl bg-white/[0.04] px-3 py-3 text-xs leading-relaxed text-white/55">
                <p className="mb-1 font-semibold text-white/90">
                  {marketOpen.status === "failed"
                    ? "Omnipair market did not open"
                    : "Opening the Omnipair market"}
                </p>
                <p>
                  The curve is finished. Tales opens the market from the curve reserves, paid by the platform keeper.
                </p>
                {marketOpen.status === "failed" && marketOpen.error ? (
                  <p className="mt-2 text-amber-200/80">{marketOpen.error}</p>
                ) : (
                  <p className="mt-2 text-white/40">This usually takes about a minute.</p>
                )}
                {marketOpen.status === "failed" ? (
                  <button
                    type="button"
                    onClick={() => setMarketOpenAttempt(n => n + 1)}
                    className="tales-trade-cta mt-3 !rounded-lg !py-2.5 !text-xs"
                  >
                    Retry opening market
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─── Bonding Phase (non-graduated) ─────────────────────────────────── */

function BondingPhasePage({
  token,
  trades,
  tradesLoading,
  volume24hUsdLabel,
  holderCount,
  holderLoading,
  progress,
  raiseGoal,
  solUsd,
  copied,
  copyMint,
  metadataPending,
  displayLiqUsd,
  feedInitialSection,
}: {
  token: Token;
  trades: Trade[];
  tradesLoading: boolean;
  volume24hUsdLabel: string;
  holderCount: number | null;
  holderLoading: boolean;
  progress: number;
  raiseGoal: string;
  solUsd: number | null;
  copied: boolean;
  copyMint: () => void;
  metadataPending: boolean;
  displayLiqUsd: number | null;
  feedInitialSection?: "activity" | "holders" | "positions";
}) {
  const safeProgress = Number.isFinite(progress)
    ? Math.min(Math.max(0, progress), 100)
    : 0;
  const displayMcapUsd =
    solUsd != null &&
    solUsd > 0 &&
    Number.isFinite(token.currentPrice) &&
    token.currentPrice > 0
      ? launchpadMarketCapUsd({
          spotSol: token.currentPrice,
          solUsd,
          phase: token.phase,
        })
      : token.marketCap;
  const priceUSD =
    solUsd != null && token.currentPrice > 0
      ? token.currentPrice * solUsd
      : null;

  useEffect(() => {
    logBondingPanelDebug(token, solUsd);
  }, [
    token.mint,
    token.currentPrice,
    token.marketCap,
    token.totalSupply,
    token.solRaised,
    token.targetSOL,
    token.chainVirtualSolLamports,
    token.chainVirtualTokenReserveRaw,
    token.chainRealTokenReserveRaw,
    token.chainRealSolReserveLamports,
    solUsd,
  ]);

  return (
    <div data-tales-page className="min-h-screen">
      <div className="token-page">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex gap-3.5">
            <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-full bg-white/[0.06]">
              {metadataPending && !tokenMediaSrc(token.imageUrl) ? (
                <div className="absolute inset-0 animate-pulse bg-zinc-800/80" aria-hidden />
              ) : tokenMediaSrc(token.imageUrl) ? (
                <Image src={tokenMediaSrc(token.imageUrl)!} alt={token.name} fill className="object-cover" unoptimized />
              ) : (
                <div className="absolute inset-0 flex items-center justify-center text-lg font-semibold text-white/45">
                  {token.ticker.slice(0, 2).toUpperCase()}
                </div>
              )}
            </div>
            <div className="min-w-0 pt-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[1.65rem] font-semibold tracking-tight text-white">
                  {token.name}
                </h1>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[11px] font-medium text-white/55">
                  ${token.ticker}
                </span>
                <span className="rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-200/80">
                  Bonding
                </span>
                <button
                  type="button"
                  onClick={copyMint}
                  className="ml-1 inline-flex items-center gap-1 font-mono text-[11px] text-white/35 transition-colors hover:text-white/65"
                >
                  {shortenAddress(token.mint, 4)}
                  {copied ? <CheckCircle2 size={12} className="text-emerald-400" /> : <Copy size={12} />}
                </button>
              </div>
            </div>
          </div>
        </header>

        <div className="mt-4 mb-1">
          <div className="mb-1.5 flex items-center justify-between text-[11px]">
            <span className="font-medium text-white/55">
              {solUsd != null
                ? formatUSD(token.solRaised * solUsd)
                : `${token.solRaised.toFixed(2)} SOL`}{" "}
              raised
            </span>
            <span className="tabular-nums text-white/40">
              {safeProgress.toFixed(0)}% · {raiseGoal} goal
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full rounded-full bg-emerald-500/90 transition-all"
              style={{ width: `${safeProgress}%` }}
            />
          </div>
        </div>

        <div className="token-stat-strip">
          <div>
            <p className="token-stat-label">Market cap</p>
            <p className="token-stat-value">
              {displayMcapUsd > 0 ? formatUSD(displayMcapUsd) : "…"}
            </p>
          </div>
          <div>
            <p className="token-stat-label">Price</p>
            <p className="token-stat-value tabular-nums">
              {priceUSD != null
                ? formatTokenPriceUsd(priceUSD)
                : formatSolPerTokenPrice(token.currentPrice)}
            </p>
          </div>
          <div>
            <p className="token-stat-label">24h volume</p>
            <p className="token-stat-value">{volume24hUsdLabel}</p>
          </div>
          <div>
            <p className="token-stat-label">Liquidity</p>
            <p className="token-stat-value">
              {displayLiqUsd != null ? formatUSD(displayLiqUsd) : "—"}
            </p>
          </div>
          <div>
            <p className="token-stat-label">Holders</p>
            <p className="token-stat-value">
              {holderLoading ? "…" : formatNumber(holderCount ?? 0)}
            </p>
          </div>
        </div>

        <div className="token-layout-main">
          <div className="token-layout-chart">
            <TokenCandlestickChart
              mint={token.mint}
              ticker={token.ticker}
              solUsd={solUsd}
              livePriceSol={token.currentPrice > 0 ? token.currentPrice : null}
              totalSupply={launchpadMcapSupplyUi(token.phase)}
              liveMarketCapUsd={
                Number.isFinite(displayMcapUsd) && displayMcapUsd > 0
                  ? displayMcapUsd
                  : null
              }
            />
          </div>

          <div className="token-layout-below">
            <TokenGraduatedFeed
              token={token}
              trades={trades}
              solUsd={solUsd}
              holderCount={holderCount}
              holderLoading={holderLoading}
              tradesLoading={tradesLoading}
              omnipairPoolSnapshot={null}
              poolReady={false}
              initialSection={
                feedInitialSection === "holders" ? "holders" : "activity"
              }
              hidePositions
            />

            <TokenGraduatedInfo
              token={token}
              copied={copied}
              onCopyMint={copyMint}
              omnipairSnapshot={null}
              solUsd={solUsd}
              metadataPending={metadataPending}
            />
          </div>

          <div className="token-layout-rail flex flex-col gap-4">
            <TradingInterface token={token} modes={["swap"]} />
          </div>
        </div>
      </div>
    </div>
  );
}
