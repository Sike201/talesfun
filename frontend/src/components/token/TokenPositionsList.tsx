"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, type Transaction } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import { ChevronDown } from "lucide-react";
import toast from "react-hot-toast";
import type { Trade } from "@/types";
import { cn, formatNumber, formatUSD, shortenAddress, solscanTxUrl } from "@/lib/utils";
import { OmnipairSideCoin } from "@/components/ui/OmnipairSideIcons";
import {
  dismissOpenPosition,
  duskMarkLeverage,
  effectiveLeverageFromExposure,
  effectiveLeverageFromParts,
  listOpenPositions,
  upsertOpenPosition,
  type OpenLeveragePosition,
} from "@/lib/openPositions";
import type { OmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import {
  fetchOmnipairUserPosition,
  quoteOmnipairClosePosition,
  sendOmnipairAdjustPositionTx,
  sendOmnipairClosePositionTx,
  type OmnipairUserPositionView,
} from "@/lib/omnipairLending";
import {
  quoteDuskCloseFromPosition,
  fetchOwnerDuskLeveragePositions,
  quoteDuskCloseLive,
  type DuskCloseQuote,
  sendDuskCloseBorrowTx,
  sendDuskCloseLeverageTx,
} from "@/lib/duskMarket";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  executableTradePnlUsd,
  longMarginSolUi,
  riskFromOnChainPosition,
  tradeExposureUsd,
} from "@/lib/positionMetrics";
import {
  estimateLiquidationPriceUsd,
  isPastLiquidationMcap,
  leverageReferenceDepthSol,
  marginToExitLiquidation,
  sizeBasedMaintenanceMargin,
} from "@/lib/poolMaxLeverage";
import { FieldHint, LabelWithHint } from "@/components/ui/FieldHint";
import { persistLaunchpadTrade } from "@/lib/persistLaunchpadTrade";
import {
  isDustTrade,
  tradeValueSol,
  tradeValueUsd,
} from "@/lib/tradeActivityValue";
import ClosePositionModal, {
  formatCompactMcap,
} from "@/components/token/ClosePositionModal";

function formatClearMargin(n: number, unit: string): string {
  if (!(n > 0) || !Number.isFinite(n)) return "—";
  if (unit === "SOL") {
    if (n >= 1) return n.toFixed(4);
    const digits = Math.min(6, Math.max(4, Math.ceil(-Math.log10(n)) + 2));
    return n.toFixed(digits);
  }
  return formatNumber(n);
}

type Props = {
  mint: string;
  ticker?: string;
  imageUrl?: string | null;
  totalSupply?: number;
  trades?: Trade[];
  spotSol: number;
  solUsd: number | null;
  connectedWallet?: string | null;
  omnipairPoolSnapshot?: OmnipairPoolSnapshot | null;
  onCountChange?: (count: number) => void;
  /** From Activity close — open the Close modal for this local position id. */
  pendingClosePositionId?: string | null;
  onPendingCloseConsumed?: () => void;
};

const SOL_ICON = "/icons/sol.svg?v=3";

function ToLiqRing({ pct }: { pct: number }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, pct));
  const offset = c * (1 - clamped / 100);
  const tone =
    clamped < 15
      ? "stroke-red-400"
      : clamped < 40
        ? "stroke-amber-400"
        : "stroke-emerald-400";
  return (
    <span className="inline-flex items-center gap-1.5 tabular-nums">
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          stroke="rgba(255,255,255,0.08)"
          strokeWidth="2.5"
        />
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          className={tone}
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={offset}
          transform="rotate(-90 9 9)"
        />
      </svg>
      <span className="text-[12px] text-white/75">{clamped.toFixed(0)}%</span>
    </span>
  );
}

function TokenAvatar({
  src,
  fallback,
}: {
  src?: string | null;
  fallback: string;
}) {
  return (
    <span className="relative size-5 shrink-0 overflow-hidden rounded-full bg-white/10">
      {src?.trim() ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" width={20} height={20} className="size-5 object-cover" />
      ) : (
        <span className="flex size-5 items-center justify-center text-[8px] font-bold text-white/45">
          {fallback.slice(0, 2).toUpperCase()}
        </span>
      )}
    </span>
  );
}

function MetaCell({
  label,
  hint,
  value,
  title,
}: {
  label: string;
  hint?: string;
  value: ReactNode;
  title?: string;
}) {
  return (
    <div className="min-w-0" title={title}>
      <p className="mb-0.5 inline-flex items-center gap-1 text-[10px] text-white/30">
        {label}
        {hint ? <FieldHint text={hint} /> : null}
      </p>
      <p className="truncate text-[12px] tabular-nums text-white/80">{value}</p>
    </div>
  );
}

/**
 * Compact perp-style liquidation cushion bar showing Liq MC vs Entry MC vs Mark MC.
 */
function LiquidationBar({
  toLiqPct,
  liqMcapUsd,
  markMcapUsd,
  direction,
}: {
  toLiqPct: number;
  liqMcapUsd: number | null;
  markMcapUsd: number;
  direction: "long" | "short" | "borrow";
}) {
  const clamped = Math.max(0, Math.min(100, toLiqPct));
  const fillClass =
    clamped < 15
      ? "bg-red-400"
      : clamped < 40
        ? "bg-amber-400"
        : "bg-emerald-400";
  const pctFromMark =
    liqMcapUsd != null && markMcapUsd > 0
      ? ((liqMcapUsd - markMcapUsd) / markMcapUsd) * 100
      : null;
  // Longs liquidate below this cap. Shorts liquidate above it.
  const pastLiquidation = isPastLiquidationMcap({
    direction,
    markMcapUsd,
    liqMcapUsd,
  });

  return (
    <div className="rounded-lg bg-white/[0.02] px-2.5 py-2">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="text-white/45">
          Liq MC{" "}
          <span className="font-semibold tabular-nums text-red-400">
            {formatCompactMcap(liqMcapUsd)}
          </span>
          {pctFromMark != null && !pastLiquidation ? (
            <span className="ml-1 text-[10px] tabular-nums text-white/35">
              ({pctFromMark >= 0 ? "+" : ""}
              {pctFromMark.toFixed(0)}% from mark)
            </span>
          ) : null}
        </span>
        <span className="tabular-nums text-white/55">
          {pastLiquidation ? (
            <span className="font-medium text-red-400">Liquidatable</span>
          ) : (
            <>
              {direction === "short" ? "Safe below" : "Safe above"} ·{" "}
              <span className="font-medium text-white/80">
                {clamped.toFixed(0)}% buffer
              </span>
            </>
          )}
        </span>
      </div>
      {pastLiquidation ? (
        <p className="mt-1.5 text-[11px] leading-snug text-white/55">
          A keeper closes this. Add margin to keep it open.
        </p>
      ) : null}
      {pastLiquidation ? null : (
      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
        <div
          className={cn("h-full rounded-full transition-all", fillClass)}
          style={{ width: `${Math.max(4, clamped)}%` }}
        />
      </div>
      )}
    </div>
  );
}

export default function TokenPositionsList({
  mint,
  ticker = "TOKEN",
  imageUrl = null,
  totalSupply = 1_000_000_000,
  trades = [],
  spotSol,
  solUsd,
  connectedWallet,
  omnipairPoolSnapshot = null,
  onCountChange,
  pendingClosePositionId = null,
  onPendingCloseConsumed,
}: Props) {
  const { connection } = useConnection();
  const walletAdapter = useWallet();
  const [tradesOpen, setTradesOpen] = useState(true);
  const [local, setLocal] = useState<OpenLeveragePosition[]>([]);
  const [onChain, setOnChain] = useState<OmnipairUserPositionView | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [loadingChain, setLoadingChain] = useState(false);
  const [walletSolUi, setWalletSolUi] = useState(0);
  const [closeTarget, setCloseTarget] = useState<OpenLeveragePosition | null>(
    null
  );
  const [closeSlippage, setCloseSlippage] = useState(8);
  const [duskLiveQuote, setDuskLiveQuote] = useState<DuskCloseQuote | null>(
    null
  );
  /** Live PDA quotes keyed by position id — value/PnL/size match a Phantom close. */
  const [duskQuotes, setDuskQuotes] = useState<Record<string, DuskCloseQuote>>(
    {}
  );

  useEffect(() => {
    if (!pendingClosePositionId) return;
    const match =
      local.find(p => p.id === pendingClosePositionId) ??
      listOpenPositions(mint).find(p => p.id === pendingClosePositionId) ??
      null;
    if (match) {
      setCloseTarget(match);
      setTradesOpen(true);
      setExpandedId(match.id);
    }
    onPendingCloseConsumed?.();
  }, [pendingClosePositionId, local, mint, onPendingCloseConsumed]);

  const usd = solUsd ?? 140;
  const supply = totalSupply > 0 ? totalSupply : 1_000_000_000;

  // Authoritative Dusk close quote (previewSwap + live debt) when modal opens.
  useEffect(() => {
    if (
      !closeTarget ||
      closeTarget.kind !== "trade" ||
      !omnipairPoolSnapshot ||
      !(
        omnipairPoolSnapshot.protocol === "dusk" ||
        closeTarget.protocol === "dusk" ||
        Boolean(closeTarget.positionId)
      ) ||
      !closeTarget.positionId ||
      !connectedWallet
    ) {
      setDuskLiveQuote(null);
      return;
    }
    let cancelled = false;
    const owner = new PublicKey(connectedWallet);
    const anchorWallet = walletAdapter.publicKey
      ? ({
          publicKey: walletAdapter.publicKey,
          signTransaction: walletAdapter.signTransaction?.bind(walletAdapter),
          signAllTransactions:
            walletAdapter.signAllTransactions?.bind(walletAdapter),
        } as AnchorWallet)
      : null;
    void quoteDuskCloseLive({
      connection,
      wallet: anchorWallet,
      snapshot: omnipairPoolSnapshot,
      direction: closeTarget.direction,
      positionId: closeTarget.positionId,
      owner,
      marginUi: closeTarget.marginUi,
      leverage: closeTarget.leverage,
      entrySpotSol: closeTarget.entrySpotSol,
      slippagePercent: closeSlippage,
      solUsd: usd,
      totalSupply: supply,
      markSpotSol: spotSol,
      collateralRaw: closeTarget.collateralRaw,
      debtRaw: closeTarget.debtRaw,
    })
      .then(q => {
        if (!cancelled) setDuskLiveQuote(q);
      })
      .catch(() => {
        if (!cancelled) setDuskLiveQuote(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    closeTarget?.id,
    closeTarget?.positionId,
    closeSlippage,
    spotSol,
    omnipairPoolSnapshot?.pair?.toBase58?.(),
    connectedWallet,
    usd,
    supply,
  ]);
  const projectIcon = imageUrl?.trim() || null;

  const refresh = useCallback(async () => {
    if (!connectedWallet) {
      setLocal([]);
      setOnChain(null);
      onCountChange?.(0);
      return;
    }
    const mine = listOpenPositions(mint).filter(
      p => p.wallet.toLowerCase() === connectedWallet.toLowerCase()
    );
    // Repair corrupt long rows that stored token notional as SOL margin.
    const repaired = mine.map(p => {
      if (p.direction !== "long" || !(p.marginUi > 1_000)) return p;
      const sol = longMarginSolUi(p);
      if (!(sol > 0) || sol === p.marginUi) return p;
      return upsertOpenPosition({ ...p, marginUi: sol });
    });
    setLocal(repaired);

    if (
      omnipairPoolSnapshot &&
      walletAdapter.publicKey &&
      walletAdapter.signTransaction
    ) {
      setLoadingChain(true);
      try {
        const wallet = {
          publicKey: walletAdapter.publicKey,
          signTransaction: walletAdapter.signTransaction.bind(walletAdapter),
          signAllTransactions:
            walletAdapter.signAllTransactions?.bind(walletAdapter) ??
            (async (txs: Transaction[]) => {
              const out: Transaction[] = [];
              for (const t of txs) {
                out.push(await walletAdapter.signTransaction!(t));
              }
              return out;
            }),
        };
        const [pos, lamports] = await Promise.all([
          fetchOmnipairUserPosition({
            connection,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            wallet: wallet as any,
            snapshot: omnipairPoolSnapshot,
          }),
          connection.getBalance(walletAdapter.publicKey, "confirmed").catch(() => 0),
        ]);
        setWalletSolUi(lamports / 1e9);
        const live =
          pos &&
          (pos.collateral0 > BigInt(0) ||
            pos.collateral1 > BigInt(0) ||
            pos.debt0Raw > BigInt(0) ||
            pos.debt1Raw > BigInt(0))
            ? pos
            : null;
        setOnChain(live);
      } catch {
        setOnChain(null);
      } finally {
        setLoadingChain(false);
      }
    } else {
      setOnChain(null);
    }
  }, [
    connectedWallet,
    mint,
    omnipairPoolSnapshot,
    connection,
    walletAdapter,
    onCountChange,
  ]);

  useEffect(() => {
    void refresh();
    const onChange = () => void refresh();
    window.addEventListener("tales:positions-changed", onChange);
    window.addEventListener("storage", onChange);
    window.addEventListener("tales:trade-complete", onChange);
    return () => {
      window.removeEventListener("tales:positions-changed", onChange);
      window.removeEventListener("storage", onChange);
      window.removeEventListener("tales:trade-complete", onChange);
    };
  }, [refresh]);

  const tradeRows = useMemo(
    () => local.filter(p => (p.kind ?? "trade") === "trade"),
    [local]
  );
  const loanRows = useMemo(
    () => local.filter(p => p.kind === "loan"),
    [local]
  );

  // V1-only combined PDA risk. Never apply to Dusk rows — leverage and borrow
  // are isolated accounts (docs: leverage debt does not enter public market health).
  const v1SharedRisk = useMemo(() => {
    if (omnipairPoolSnapshot?.protocol === "dusk") return null;
    if (!onChain || !omnipairPoolSnapshot || !(spotSol > 0)) return null;
    return riskFromOnChainPosition({
      pos: onChain,
      projectMint: omnipairPoolSnapshot.projectMint,
      projectDecimals: omnipairPoolSnapshot.projectTokenDecimals,
      spotSol,
      solUsd: usd,
    });
  }, [onChain, omnipairPoolSnapshot, spotSol, usd]);
  /** @deprecated alias — prefer per-row isolation; kept for summary fallbacks */
  const risk = v1SharedRisk;

  const displayTrades = useMemo(() => {
    if (tradeRows.length > 0) return tradeRows;
    if (!onChain || !omnipairPoolSnapshot || !connectedWallet) return [];
    const projectIs0 = onChain.token0.equals(omnipairPoolSnapshot.projectMint);
    const debtProject = projectIs0 ? onChain.debt0Raw : onChain.debt1Raw;
    const isShort = debtProject > BigInt(0);
    // Never infer synthetic "long" from debt-only state. Borrow positions can carry
    // SOL debt and must not be rendered as leverage longs unless explicitly opened.
    if (!isShort) return [];
    const collSolRaw = NATIVE_MINT.equals(onChain.token0)
      ? onChain.collateral0
      : onChain.collateral1;
    // Prefer a historical short open from Activity for entry spot; else mark.
    const openShort = trades
      .filter(
        t =>
          t.type === "short" &&
          t.trader?.toLowerCase() === connectedWallet.toLowerCase() &&
          t.price > 0
      )
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())[0];
    const entrySpot = openShort?.price || spotSol;
    return [
      {
        id: "onchain-trade",
        mint,
        wallet: connectedWallet,
        kind: "trade" as const,
        direction: "short" as const,
        leverage: 0,
        // Synthetic short: margin is SOL collateral (not tokens). Stash as SOL
        // so longMargin-style paths don't apply; executable PnL uses on-chain
        // quote collateral when token margin is 0.
        marginUi: 0,
        entrySpotSol: entrySpot,
        entrySolUsd: usd,
        signature: openShort?.txSignature || "",
        openedAt: openShort?.timestamp?.toISOString?.() || new Date().toISOString(),
        // Hint for exposure / close sizing
        borrowSolUi: undefined,
        collateralRaw: collSolRaw.toString(),
        debtRaw: debtProject.toString(),
      },
    ];
  }, [
    trades,
    tradeRows,
    onChain,
    omnipairPoolSnapshot,
    connectedWallet,
    mint,
    spotSol,
    usd,
  ]);

  const duskPositionKey = displayTrades
    .filter(p => p.positionId)
    .map(p => `${p.id}:${p.positionId}:${p.marginUi}:${p.leverage}`)
    .join("|");

  useEffect(() => {
    const rows = displayTrades.filter(
      p =>
        Boolean(p.positionId) &&
        (p.protocol === "dusk" ||
          !p.protocol ||
          omnipairPoolSnapshot?.protocol === "dusk")
    );
    if (!rows.length || !omnipairPoolSnapshot || !connectedWallet) {
      setDuskQuotes({});
      return;
    }
    let cancelled = false;
    const owner = new PublicKey(connectedWallet);
    const anchorWallet = walletAdapter.publicKey
      ? ({
          publicKey: walletAdapter.publicKey,
          signTransaction: walletAdapter.signTransaction?.bind(walletAdapter),
          signAllTransactions:
            walletAdapter.signAllTransactions?.bind(walletAdapter),
        } as AnchorWallet)
      : null;
    void Promise.all(
      rows.map(async p => {
        const q = await quoteDuskCloseLive({
          connection,
          wallet: anchorWallet,
          snapshot: omnipairPoolSnapshot,
          direction: p.direction,
          positionId: p.positionId!,
          owner,
          marginUi: p.marginUi,
          leverage: p.leverage,
          entrySpotSol: p.entrySpotSol,
          slippagePercent: 8,
          solUsd: usd,
          totalSupply: supply,
          markSpotSol: spotSol,
          collateralRaw: p.collateralRaw,
          debtRaw: p.debtRaw,
        });
        return [p.id, q] as const;
      })
    )
      .then(pairs => {
        if (!cancelled) setDuskQuotes(Object.fromEntries(pairs));
      })
      .catch(() => {
        if (!cancelled) setDuskQuotes({});
      });
    return () => {
      cancelled = true;
    };
    // duskPositionKey captures the open Dusk rows; avoid wallet-adapter identity churn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    duskPositionKey,
    spotSol,
    usd,
    supply,
    connectedWallet,
    omnipairPoolSnapshot?.pair?.toBase58?.(),
    connection,
  ]);

  // Surface every on-chain Dusk PDA. A second long used to be deleted from
  // local storage, so the card priced only the first 0.1 SOL.
  useEffect(() => {
    if (
      !connectedWallet ||
      !omnipairPoolSnapshot ||
      omnipairPoolSnapshot.protocol !== "dusk"
    ) {
      return;
    }
    let cancelled = false;
    void fetchOwnerDuskLeveragePositions({
      connection,
      owner: new PublicKey(connectedWallet),
      snapshot: omnipairPoolSnapshot,
    })
      .then(result => {
        if (cancelled) return;
        const known = listOpenPositions(mint).filter(
          p => p.wallet === connectedWallet
        );
        for (const id of result.seizedPositionIds) {
          const stale = known.find(p => p.positionId === id);
          if (stale) dismissOpenPosition(stale.id);
        }
        for (const row of result.open) {
          const cur = known.find(p => p.positionId === row.positionId);
          const markLev = duskMarkLeverage({
            direction: row.direction,
            collateralRaw: row.collateralRaw,
            debtRaw: row.debtRaw,
            spotSol,
            projectDecimals: omnipairPoolSnapshot.projectTokenDecimals || 9,
          });
          const shownLev =
            markLev > 0
              ? Math.round(markLev * 10) / 10
              : cur
                ? cur.leverage
                : Math.round(row.leverage * 10) / 10;
          if (!cur) {
            upsertOpenPosition({
              mint,
              wallet: connectedWallet,
              kind: "trade",
              direction: row.direction,
              leverage: shownLev,
              marginUi: row.marginUi,
              entrySpotSol: spotSol > 0 ? spotSol : 0,
              entrySolUsd: usd,
              signature: row.positionId,
              positionId: row.positionId,
              protocol: "dusk",
              debtRaw: row.debtRaw,
              collateralRaw: row.collateralRaw,
            });
            continue;
          }
          // marginAmount and multiplierBps stay at the opening ticket.
          // A later 1x deposit only grows collateral, so keep the larger
          // local margin and the mark leverage from collateral / debt.
          const marginUi = Math.max(row.marginUi, cur.marginUi);
          const marginOff = Math.abs(marginUi - cur.marginUi) > 1e-6;
          const levOff = Math.abs(shownLev - cur.leverage) > 0.05;
          const bookOff =
            cur.debtRaw !== row.debtRaw ||
            cur.collateralRaw !== row.collateralRaw;
          if (marginOff || levOff || bookOff) {
            upsertOpenPosition({
              ...cur,
              leverage: shownLev,
              marginUi,
              debtRaw: row.debtRaw,
              collateralRaw: row.collateralRaw,
              protocol: "dusk",
            });
          }
        }
      })
      .catch(e => {
        console.warn("[dusk] hydrate leverage positions", e);
      });
    return () => {
      cancelled = true;
    };
    // Entry spot is only used when inserting a missing PDA.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectedWallet, mint, omnipairPoolSnapshot?.pair?.toBase58?.(), connection]);

  const displayLoans = useMemo(() => {
    if (loanRows.length > 0) return loanRows;
    if (!onChain || !omnipairPoolSnapshot || !connectedWallet) return [];
    if (tradeRows.length > 0) return [];
    const projectIs0 = onChain.token0.equals(omnipairPoolSnapshot.projectMint);
    const collProject = projectIs0 ? onChain.collateral0 : onChain.collateral1;
    const debtSol = NATIVE_MINT.equals(onChain.token0)
      ? onChain.debt0Raw
      : onChain.debt1Raw;
    const debtProject = projectIs0 ? onChain.debt0Raw : onChain.debt1Raw;
    if (!(collProject > BigInt(0) && debtSol > BigInt(0) && debtProject === BigInt(0))) {
      return [];
    }
    return [
      {
        id: "onchain-loan",
        mint,
        wallet: connectedWallet,
        kind: "loan" as const,
        direction: "long" as const,
        leverage: 0,
        marginUi:
          Number(collProject) /
          10 ** omnipairPoolSnapshot.projectTokenDecimals,
        entrySpotSol: spotSol,
        entrySolUsd: usd,
        signature: "",
        openedAt: new Date().toISOString(),
        borrowSolUi: Number(debtSol) / 1e9,
      },
    ];
  }, [
    loanRows,
    tradeRows.length,
    onChain,
    omnipairPoolSnapshot,
    connectedWallet,
    mint,
    spotSol,
    usd,
  ]);

  const openCount = displayTrades.length + displayLoans.length;

  useEffect(() => {
    onCountChange?.(openCount);
  }, [openCount, onCountChange]);

  const mySwaps = useMemo(() => {
    if (!connectedWallet) return [];
    return trades
      .filter(
        t =>
          t.trader?.toLowerCase() === connectedWallet.toLowerCase() &&
          (t.type === "buy" ||
            t.type === "sell" ||
            t.type === "long" ||
            t.type === "short" ||
            t.type === "borrow" ||
            t.type === "close_long" ||
            t.type === "close_short" ||
            t.type === "close_borrow" ||
            t.type === "repay" ||
            t.type === "liquidate") &&
          !isDustTrade(t)
      )
      .slice(0, 50);
  }, [trades, connectedWallet]);

  /**
   * Match a history open row to a still-open local position for Close.
   * Only by open-tx signature — never fall back to "any open long" (that made
   * already-closed history rows open the current position).
   */
  const closableFromHistory = useCallback(
    (t: Trade): OpenLeveragePosition | null => {
      if (!connectedWallet) return null;
      if (
        t.type !== "long" &&
        t.type !== "short" &&
        t.type !== "borrow"
      ) {
        return null;
      }
      const wallet = connectedWallet.toLowerCase();
      const open = [...displayTrades, ...displayLoans].filter(
        p => p.wallet.toLowerCase() === wallet
      );
      if (open.length === 0 || !t.txSignature) return null;
      return (
        open.find(p => p.signature && p.signature === t.txSignature) ?? null
      );
    },
    [connectedWallet, displayTrades, displayLoans]
  );

  const tradesSummary = useMemo(() => {
    let value = 0;
    let pnl = 0;
    let exposure = 0;
    let waiting = 0;
    let priced = 0;
    const duskMarket = omnipairPoolSnapshot?.protocol === "dusk";
    for (const p of displayTrades) {
      const duskRow = duskMarket || p.protocol === "dusk";
      const card = duskQuotes[p.id];
      if (duskRow) {
        if (!p.positionId) continue;
        if (card != null && card.quotedFrom === "pda") {
          const liveValueUsd = Math.max(
            0,
            card.receiveSymbol === "SOL"
              ? card.receiveUi * usd
              : card.receiveUi * spotSol * usd
          );
          const liveSizeUsd =
            card.collateralSymbol === "SOL"
              ? card.collateralUi * usd
              : card.collateralUi * spotSol * usd;
          value += liveValueUsd;
          pnl += card.realizedPnlUsd;
          exposure += liveSizeUsd > 0 ? liveSizeUsd : liveValueUsd;
          priced += 1;
          continue;
        }
        // Mark from collateral and debt now. The PDA quote replaces this.
        if (!(spotSol > 0) || !(p.collateralRaw || p.marginUi > 0)) {
          waiting += 1;
          continue;
        }
        const marked = executableTradePnlUsd({
          pos: p,
          onChain: null,
          snapshot: omnipairPoolSnapshot,
          spotSol,
          solUsd: usd,
          totalSupply: supply,
        });
        value += marked.markUsd;
        pnl += marked.pnlUsd;
        exposure += Math.max(marked.markUsd, tradeExposureUsd(p));
        priced += 1;
        continue;
      }
      const exec = executableTradePnlUsd({
        pos: p,
        onChain,
        snapshot: omnipairPoolSnapshot,
        spotSol,
        solUsd: usd,
        totalSupply: supply,
      });
      const rowRisk = risk;
      const collUsd =
        rowRisk?.collateralUsd != null && rowRisk.collateralUsd > 0
          ? rowRisk.collateralUsd
          : tradeExposureUsd(p);
      const debtUsd = rowRisk?.debtUsd != null ? Math.max(0, rowRisk.debtUsd) : 0;
      const equityUsd =
        rowRisk != null
          ? Math.max(0, collUsd - debtUsd)
          : Math.min(exec.markUsd, collUsd > 0 ? collUsd : exec.markUsd);
      const sizeUsd = Math.max(collUsd, equityUsd);
      value += equityUsd;
      pnl += rowRisk != null ? equityUsd - exec.entryUsd : exec.pnlUsd;
      exposure += sizeUsd;
      priced += 1;
    }
    for (const p of displayLoans) {
      const duskLoan = duskMarket || p.protocol === "dusk";
      const loanRisk = duskLoan ? null : risk;
      const coll =
        loanRisk?.collateralUsd ??
        p.marginUi * (p.entrySpotSol || spotSol) * usd;
      const debt =
        loanRisk?.debtUsd ??
        (p.borrowSolUi ??
          (p.debtRaw ? Number(BigInt(p.debtRaw)) / 1e9 : 0)) *
          usd;
      const equity = Math.max(0, coll - debt);
      value += equity;
      exposure += Math.max(coll, equity);
      priced += 1;
    }
    return { value, pnl, exposure, waiting, priced };
  }, [displayTrades, displayLoans, onChain, omnipairPoolSnapshot, spotSol, risk, usd, supply, duskQuotes]);

  const anchorWallet = () => {
    if (!walletAdapter.publicKey || !walletAdapter.signTransaction) return null;
    return {
      publicKey: walletAdapter.publicKey,
      signTransaction: walletAdapter.signTransaction.bind(walletAdapter),
      signAllTransactions:
        walletAdapter.signAllTransactions?.bind(walletAdapter) ??
        (async (txs: Transaction[]) => {
          const out: Transaction[] = [];
          for (const t of txs) {
            out.push(await walletAdapter.signTransaction!(t));
          }
          return out;
        }),
    };
  };

  const onClose = async (p: OpenLeveragePosition, slippagePercent = 8) => {
    if (!omnipairPoolSnapshot) {
      toast.error("Pool not ready");
      return;
    }
    const wallet = anchorWallet();
    if (!wallet) {
      toast.error("Connect a signing wallet");
      return;
    }
    setBusyId(p.id);
    try {
      // Isolate closes when Borrow + Long/Short share one Omnipair PDA.
      const sharesLongLeg =
        (p.kind === "loan" && displayTrades.some(t => t.direction === "long")) ||
        (p.kind === "trade" && p.direction === "long" && displayLoans.length > 0);
      // Short close must never withdraw Borrow's token collateral — direction
      // isolation in sendOmnipairClosePositionTx handles that; slice hints help longs.
      const targetCollateralRaw =
        sharesLongLeg && p.collateralRaw ? BigInt(p.collateralRaw) : undefined;
      const targetDebtRaw =
        sharesLongLeg && p.debtRaw ? BigInt(p.debtRaw) : undefined;

      const useDuskClose =
        (p.protocol === "dusk" || omnipairPoolSnapshot.protocol === "dusk") &&
        !!p.positionId;
      let result: {
        sigs: string[];
        alreadyClosed?: boolean;
        receivedSymbol?: "SOL" | "TOKEN";
        receivedUi?: number;
      };
      const pdaQuote = pdaCloseQuote(p.id);
      if (
        p.kind === "trade" &&
        pdaQuote &&
        pdaQuote.receiveUi < 0
      ) {
        toast(
          p.direction === "long"
            ? "This long is past liquidation. A keeper closes it. Add SOL margin in the trade box if you want to keep it open."
            : "This short is past liquidation. A keeper closes it. Add margin in the trade box if you want to keep it open."
        );
        return;
      }
      if (useDuskClose && p.positionId) {
        if (p.kind === "loan") {
          const debtFromRaw =
            p.debtRaw && BigInt(p.debtRaw) > BigInt(0)
              ? Number(BigInt(p.debtRaw)) / 1e9
              : undefined;
          const closed = await sendDuskCloseBorrowTx({
            connection,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            wallet: wallet as any,
            snapshot: omnipairPoolSnapshot,
            positionId: new PublicKey(p.positionId),
            debtSolUi:
              typeof p.borrowSolUi === "number" && p.borrowSolUi > 0
                ? p.borrowSolUi
                : debtFromRaw,
            debtRaw: p.debtRaw,
          });
          result = {
            sigs: [closed.signature],
            receivedSymbol: "TOKEN",
            receivedUi: p.marginUi,
          };
        } else {
          const closed = await sendDuskCloseLeverageTx({
            connection,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            wallet: wallet as any,
            snapshot: omnipairPoolSnapshot,
            direction: p.direction,
            positionId: new PublicKey(p.positionId),
            slippagePercent,
          });
          result = {
            sigs: [closed.signature],
            receivedSymbol:
              closed.receivedSymbol ??
              (p.direction === "short" ? "TOKEN" : "SOL"),
            receivedUi: closed.receivedUi,
          };
        }
      } else if (omnipairPoolSnapshot.protocol === "dusk") {
        throw new Error(
          p.kind === "loan"
            ? "Missing Dusk borrow position id — reopen or refresh before closing"
            : "Missing Dusk leverage position id — reopen or refresh before closing"
        );
      } else {
        result = await sendOmnipairClosePositionTx({
          connection,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          wallet: wallet as any,
          snapshot: omnipairPoolSnapshot,
          direction: p.kind === "loan" ? "borrow" : p.direction,
          slippagePercent,
          targetCollateralRaw,
          targetDebtRaw,
        });
      }
      if (result.alreadyClosed && result.sigs.length === 0) {
        // Stale local/UI row — nothing to sign on-chain.
        dismissOpenPosition(p.id);
        setCloseTarget(null);
        toast("Already closed on-chain — cleared from list");
        await refresh();
        return;
      }
      if (result.sigs.length === 0) {
        throw new Error("Close produced no transaction — nothing was signed");
      }
      dismissOpenPosition(p.id);
      setCloseTarget(null);
      const primarySig = result.sigs[result.sigs.length - 1] || result.sigs[0]!;
      const spot = omnipairPoolSnapshot.spotPriceSol;
      const dec = omnipairPoolSnapshot.projectTokenDecimals || 6;
      const receivedUi = Math.max(0, result.receivedUi ?? p.marginUi);
      const isShort = p.kind !== "loan" && p.direction === "short";
      const solRaw = BigInt(
        Math.floor(
          (result.receivedSymbol === "SOL" || !isShort
            ? receivedUi
            : receivedUi * Math.max(spot, 0)) *
            1e9
        )
      ).toString();
      const tokRaw = BigInt(
        Math.floor(
          (isShort && result.receivedSymbol === "TOKEN"
            ? receivedUi
            : p.marginUi * Math.max(p.leverage, 1)) *
            10 ** dec
        )
      ).toString();
      const closeSide =
        p.kind === "loan"
          ? "close_borrow"
          : isShort
            ? "close_short"
            : "close_long";
      void persistLaunchpadTrade({
        mint,
        signature: primarySig,
        side: closeSide,
        sol_amount_raw: solRaw,
        token_amount_raw: tokRaw,
        timestamp: new Date().toISOString(),
        wallet: wallet.publicKey.toBase58(),
        price_sol: spot,
        source: "omnipair",
      });
      toast.success(
        result.sigs.length === 1
          ? "Closed (1 signature)"
          : `Closed (${result.sigs.length} signatures)`
      );
      window.dispatchEvent(
        new CustomEvent("tales:trade-complete", {
          detail: {
            mint,
            source:
              p.kind === "loan"
                ? "omnipair-borrow-close"
                : "omnipair-leverage-close",
            side: closeSide,
            signature: primarySig,
          },
        })
      );
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Close failed");
    } finally {
      setBusyId(null);
    }
  };

  const onRepay = async (p: OpenLeveragePosition) => {
    if (!omnipairPoolSnapshot) return;
    if (
      p.protocol === "dusk" ||
      omnipairPoolSnapshot.protocol === "dusk"
    ) {
      // Isolated Dusk borrow/leverage: full close is repay+withdraw in one tx.
      await onClose(p);
      return;
    }
    const wallet = anchorWallet();
    if (!wallet) return;
    setBusyId(p.id);
    try {
      await sendOmnipairAdjustPositionTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: wallet as any,
        snapshot: omnipairPoolSnapshot,
        repayMint:
          p.direction === "short"
            ? omnipairPoolSnapshot.projectMint
            : NATIVE_MINT,
        repayAll: true,
      });
      toast.success("Debt repaid");
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Repay failed");
    } finally {
      setBusyId(null);
    }
  };

  const onWithdraw = async (p: OpenLeveragePosition) => {
    if (!omnipairPoolSnapshot) return;
    if (
      p.protocol === "dusk" ||
      omnipairPoolSnapshot.protocol === "dusk"
    ) {
      toast.error("Use Close — Dusk withdraws collateral only after debt is cleared");
      return;
    }
    const wallet = anchorWallet();
    if (!wallet) return;
    setBusyId(p.id);
    try {
      await sendOmnipairAdjustPositionTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: wallet as any,
        snapshot: omnipairPoolSnapshot,
        removeCollateralMint:
          p.direction === "short"
            ? NATIVE_MINT
            : omnipairPoolSnapshot.projectMint,
        removeAll: true,
      });
      dismissOpenPosition(p.id);
      toast.success("Collateral withdrawn");
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Withdraw failed");
    } finally {
      setBusyId(null);
    }
  };

  const pdaCloseQuote = (id: string): DuskCloseQuote | null => {
    if (closeTarget?.id === id && duskLiveQuote?.quotedFrom === "pda") {
      return duskLiveQuote;
    }
    const cached = duskQuotes[id];
    return cached?.quotedFrom === "pda" ? cached : null;
  };

  const quoteForTrade = (p: OpenLeveragePosition): DuskCloseQuote | null => {
    if (p.direction !== "long" && p.direction !== "short") return null;
    return (
      pdaCloseQuote(p.id) ??
      duskQuotes[p.id] ??
      (omnipairPoolSnapshot
        ? quoteDuskCloseFromPosition({
            direction: p.direction,
            leverage: p.leverage,
            marginUi: p.marginUi,
            entrySpotSol: p.entrySpotSol,
            collateralRaw: p.collateralRaw,
            debtRaw: p.debtRaw,
            snapshot: omnipairPoolSnapshot,
            slippagePercent: 8,
            solUsd: usd,
            totalSupply: supply,
            markSpotSol: spotSol,
          })
        : null)
    );
  };

  const marginToClear = (
    p: OpenLeveragePosition,
    quote: DuskCloseQuote | null
  ): number | null => {
    if ((p.kind ?? "trade") !== "trade" || !quote) return null;
    if (p.direction !== "long" && p.direction !== "short") return null;
    const expectedColl = p.direction === "long" ? "TOKEN" : "SOL";
    if (quote.collateralSymbol !== expectedColl || !(quote.debtUi > 0)) return null;
    const depth = leverageReferenceDepthSol({
      reserveSol: omnipairPoolSnapshot
        ? Number(omnipairPoolSnapshot.reserveSolRaw) / 1e9
        : 1,
      cashReserveSol: omnipairPoolSnapshot
        ? Number(
            omnipairPoolSnapshot.cashReserveSolRaw ??
              omnipairPoolSnapshot.reserveSolRaw
          ) / 1e9
        : undefined,
    });
    const marginSol =
      p.direction === "long"
        ? p.marginUi
        : p.marginUi * Math.max(p.entrySpotSol, 0);
    const mm = sizeBasedMaintenanceMargin({
      positionNotionalSol: marginSol * Math.max(p.leverage, 1),
      referenceDepthSol: depth,
    });
    const mark = quote.markSpotSol > 0 ? quote.markSpotSol : spotSol;
    return marginToExitLiquidation({
      direction: p.direction,
      collateralUi: quote.collateralUi,
      debtUi: quote.debtUi,
      markSpotSol: mark,
      maintenanceMargin: mm,
    });
  };

  const estimatedLiqMcap = (p: OpenLeveragePosition): number | null => {
    const entryPriceUsd =
      p.entrySpotSol > 0 ? p.entrySpotSol * p.entrySolUsd : 0;
    if (!(entryPriceUsd > 0) || !(p.leverage > 1) || !(supply > 0)) return null;
    const depth = leverageReferenceDepthSol({
      reserveSol: omnipairPoolSnapshot
        ? Number(omnipairPoolSnapshot.reserveSolRaw) / 1e9
        : 1,
      cashReserveSol: omnipairPoolSnapshot
        ? Number(
            omnipairPoolSnapshot.cashReserveSolRaw ??
              omnipairPoolSnapshot.reserveSolRaw
          ) / 1e9
        : undefined,
    });
    const marginSol =
      p.direction === "long"
        ? p.marginUi
        : p.marginUi * Math.max(p.entrySpotSol, 0);
    const mm = sizeBasedMaintenanceMargin({
      positionNotionalSol: marginSol * Math.max(p.leverage, 1),
      referenceDepthSol: depth,
    });
    const liqUsd = estimateLiquidationPriceUsd({
      direction: p.direction,
      entryPriceUsd,
      leverage: p.leverage,
      maintenanceMargin: mm,
      marginSol,
      referenceDepthSol: depth,
    });
    return liqUsd > 0 ? liqUsd * supply : null;
  };

  if (!connectedWallet) {
    return (
      <p className="px-1 py-14 text-center text-sm text-white/40">
        Connect your wallet to see open trades and your swap history.
      </p>
    );
  }

  const renderTradeRow = (p: OpenLeveragePosition) => {
    const duskRow =
      p.protocol === "dusk" || omnipairPoolSnapshot?.protocol === "dusk";
    const quoteCard = duskQuotes[p.id];
    const live =
      duskRow && quoteCard?.quotedFrom === "pda" ? quoteCard : undefined;
    const duskPending =
      duskRow &&
      Boolean(p.positionId) &&
      quoteCard == null &&
      !(spotSol > 0 && Boolean(p.collateralRaw || p.marginUi > 0));
    const duskQuote = live ?? null;
    const clearMargin = marginToClear(p, duskQuote);
    const clearUnit = p.direction === "long" ? "SOL" : ticker;
    const markMcapNow = spotSol > 0 && usd > 0 ? spotSol * usd * supply : 0;
    const liqMcapNow = estimatedLiqMcap(p);
    const liquidatable =
      (p.kind ?? "trade") === "trade" &&
      (duskRow
        ? (live?.receiveUi ?? 0) < -1e-9
        : isPastLiquidationMcap({
            direction: p.direction,
            markMcapUsd: markMcapNow,
            liqMcapUsd: liqMcapNow,
          }));
    const execMark = duskQuote
      ? {
          entryUsd:
            p.direction === "long"
              ? p.marginUi * usd
              : p.marginUi * spotSol * usd,
          markUsd: Math.max(
            0,
            duskQuote.receiveSymbol === "SOL"
              ? duskQuote.receiveUi * usd
              : duskQuote.receiveUi * spotSol * usd
          ),
          pnlUsd: duskQuote.realizedPnlUsd,
          isExecutable: true,
        }
      : executableTradePnlUsd({
          pos: p,
          // Dusk leverage is a separate PDA — never mark it with the V1 shared account.
          onChain: duskRow ? null : onChain,
          snapshot: omnipairPoolSnapshot,
          spotSol,
          solUsd: usd,
          totalSupply: supply,
        });
    // Prefer on-chain equity (coll − debt) only for V1 shared PDA rows.
    const rowRisk = duskRow ? null : risk;
    const collUsd = rowRisk?.collateralUsd ?? 0;
    const debtUsd = rowRisk?.debtUsd ?? 0;
    const equityFromRisk =
      rowRisk != null ? Math.max(0, collUsd - debtUsd) : 0;
    const markUsd =
      equityFromRisk > 0
        ? equityFromRisk
        : execMark.markUsd > 0
          ? collUsd > 0
            ? Math.min(execMark.markUsd, collUsd)
            : execMark.markUsd
          : 0;
    const pnlUsd =
      duskQuote != null
        ? duskQuote.realizedPnlUsd
        : equityFromRisk > 0
          ? markUsd - execMark.entryUsd
          : execMark.markUsd > 0 || execMark.isExecutable
            ? execMark.pnlUsd
            : 0;
    const expanded = expandedId === p.id;
    const busy = busyId === p.id;
    const sideLabel = p.direction === "long" ? "Long" : "Short";
    // Collateral value / equity. Opening multiplier stays at 2.6x after a 1x add.
    const quotedLev =
      live && live.grossSwapOutUi > 0
        ? effectiveLeverageFromExposure({
            collateralValueUi: live.grossSwapOutUi,
            debtUi: live.debtUi,
          })
        : duskMarkLeverage({
            direction: p.direction,
            collateralRaw: p.collateralRaw,
            debtRaw: p.debtRaw,
            spotSol,
            projectDecimals: omnipairPoolSnapshot?.projectTokenDecimals || 9,
          });
    const accountingLev =
      quotedLev > 0
        ? quotedLev
        : live && live.marginCostUi > 0
          ? effectiveLeverageFromParts({
              marginUi: live.marginCostUi,
              debtUi: live.debtUi,
            })
          : 0;
    const liveLev =
      accountingLev > 0
        ? accountingLev
        : equityFromRisk > 0 && collUsd > equityFromRisk
          ? collUsd / equityFromRisk
          : debtUsd > 0 && execMark.entryUsd > 0
            ? (execMark.entryUsd + debtUsd) / execMark.entryUsd
            : p.leverage;
    const lev =
      duskRow && !live
        ? ""
        : liveLev > 0
          ? `${Math.min(liveLev, 50).toFixed(1)}x `
          : "";

    return (
      <div
        key={p.id}
        className="rounded-xl border border-white/[0.06] bg-white/[0.025]"
      >
        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
            onClick={() => setExpandedId(expanded ? null : p.id)}
          >
            <span className="flex min-w-0 items-center gap-2">
              <TokenAvatar src={projectIcon} fallback={ticker} />
              <OmnipairSideCoin direction={p.direction} />
              <span className="min-w-0">
                <span
                  className={cn(
                    "block truncate text-[13px] font-semibold",
                    p.direction === "long" ? "text-emerald-400" : "text-red-400"
                  )}
                >
                  {lev}
                  {sideLabel} {ticker}
                </span>
                <span className="flex items-center gap-2 text-[11px] tabular-nums">
                  {duskPending ? (
                    <span
                      className="inline-block h-3 w-24 animate-pulse rounded bg-white/10"
                      aria-label="Loading live position"
                    />
                  ) : duskRow && !live ? (
                    <span className="text-white/35">—</span>
                  ) : (
                    <>
                      <span className="text-white/65">
                        {markUsd > 0 ? formatUSD(markUsd) : "—"}
                      </span>
                      <span
                        className={cn(
                          "font-semibold",
                          pnlUsd >= 0 ? "text-emerald-400" : "text-red-400"
                        )}
                      >
                        {pnlUsd >= 0 ? "+" : ""}
                        {formatUSD(pnlUsd)}
                      </span>
                    </>
                  )}
                  {!duskPending && liquidatable ? (
                    <span className="font-medium text-red-400">
                      · Liquidatable
                      {clearMargin != null ? (
                        <span className="font-mono font-semibold tabular-nums text-white/70">
                          {" "}
                          · add {formatClearMargin(clearMargin, clearUnit)}{" "}
                          {clearUnit}
                        </span>
                      ) : null}
                    </span>
                  ) : risk ? (
                    <span className="text-white/35">
                      · {Math.round(risk.toLiquidationPct)}% buffer
                    </span>
                  ) : null}
                </span>
              </span>
            </span>
            <ChevronDown
              size={14}
              className={cn(
                "shrink-0 text-white/30 transition-transform",
                expanded && "rotate-180"
              )}
            />
          </button>
          <button
            type="button"
            disabled={busy || !omnipairPoolSnapshot || (duskRow && !live)}
            onClick={() => setCloseTarget(p)}
            className="shrink-0 rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-semibold text-black transition-[filter] hover:brightness-95 disabled:opacity-40"
          >
            {busy
              ? "…"
              : liquidatable
                ? "Add margin"
                : "Close"}
          </button>
        </div>
        {expanded ? (
          <div className="space-y-3 px-3 pb-3">
            {(() => {
              const entryPriceUsd =
                p.entrySpotSol > 0 ? p.entrySpotSol * p.entrySolUsd : 0;
              const entryMcapUsd = entryPriceUsd * supply;
              const markPriceUsd = spotSol > 0 ? spotSol * usd : 0;
              const markMcapUsd = markPriceUsd * supply;
              // Dusk has no V1 shared risk PDA — estimate liq from MM × leverage.
              let duskLiqSpotSol: number | null = null;
              if (duskRow && entryPriceUsd > 0 && p.leverage > 1) {
                const depth = leverageReferenceDepthSol({
                  reserveSol: omnipairPoolSnapshot
                    ? Number(omnipairPoolSnapshot.reserveSolRaw) / 1e9
                    : 1,
                  cashReserveSol: omnipairPoolSnapshot
                    ? Number(
                        omnipairPoolSnapshot.cashReserveSolRaw ??
                          omnipairPoolSnapshot.reserveSolRaw
                      ) / 1e9
                    : undefined,
                });
                const marginSol =
                  p.direction === "long"
                    ? p.marginUi
                    : p.marginUi * Math.max(p.entrySpotSol, 0);
                const mm = sizeBasedMaintenanceMargin({
                  positionNotionalSol: marginSol * Math.max(p.leverage, 1),
                  referenceDepthSol: depth,
                });
                const liqUsd = estimateLiquidationPriceUsd({
                  direction: p.direction,
                  entryPriceUsd,
                  leverage: p.leverage,
                  maintenanceMargin: mm,
                  marginSol,
                  referenceDepthSol: depth,
                });
                duskLiqSpotSol =
                  usd > 0 && liqUsd > 0 ? liqUsd / usd : null;
              }
              const liqPriceUsd =
                rowRisk?.liquidationSpotSol != null
                  ? rowRisk.liquidationSpotSol * usd
                  : duskLiqSpotSol != null
                    ? duskLiqSpotSol * usd
                    : null;
              const liqMcapUsd =
                liqPriceUsd != null ? liqPriceUsd * supply : null;
              const mcapDeltaPct =
                entryMcapUsd > 0 && markMcapUsd > 0
                  ? ((markMcapUsd - entryMcapUsd) / entryMcapUsd) * 100
                  : null;
              const toLiqPct =
                rowRisk?.toLiquidationPct ??
                (liqPriceUsd != null &&
                markPriceUsd > 0 &&
                entryPriceUsd > 0
                  ? (() => {
                      if (p.direction === "long") {
                        const room = markPriceUsd - liqPriceUsd;
                        const span = entryPriceUsd - liqPriceUsd;
                        return span > 0
                          ? Math.max(0, Math.min(100, (room / span) * 100))
                          : 0;
                      }
                      const room = liqPriceUsd - markPriceUsd;
                      const span = liqPriceUsd - entryPriceUsd;
                      return span > 0
                        ? Math.max(0, Math.min(100, (room / span) * 100))
                        : 0;
                    })()
                  : null);
              return (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span
                      className={cn(
                        "font-medium",
                        rowRisk?.riskLabel === "High risk"
                          ? "text-red-400"
                          : rowRisk?.riskLabel === "Medium risk"
                            ? "text-amber-300"
                            : "text-emerald-400"
                      )}
                    >
                      {rowRisk?.riskLabel ?? (duskRow ? "Isolated" : "—")}
                    </span>
                    {liqMcapUsd != null ? (
                      <span
                        className="text-white/45"
                        title={
                          liqPriceUsd != null
                            ? `$${liqPriceUsd.toPrecision(3)} per ${ticker}`
                            : undefined
                        }
                      >
                        Liquidates at{" "}
                        <span className="font-semibold tabular-nums text-red-400/90">
                          {formatCompactMcap(liqMcapUsd)} MC
                        </span>
                      </span>
                    ) : null}
                  </div>
                  {toLiqPct != null ? (
                    <LiquidationBar
                      toLiqPct={toLiqPct}
                      liqMcapUsd={liqMcapUsd}
                      markMcapUsd={markMcapUsd}
                      direction={p.direction}
                    />
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy || !omnipairPoolSnapshot || (duskRow && !live)}
                      className="rounded-lg bg-white px-3.5 py-1.5 text-[11px] font-semibold text-black hover:brightness-95 disabled:opacity-40"
                      onClick={() => setCloseTarget(p)}
                    >
                      {busy ? "Closing…" : liquidatable ? "Add margin" : "Market close"}
                    </button>
                    {!duskRow ? (
                      <>
                        <button
                          type="button"
                          disabled={busy || !omnipairPoolSnapshot}
                          className="rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-white/45 hover:bg-white/[0.06] hover:text-white/75 disabled:opacity-40"
                          onClick={() => void onRepay(p)}
                        >
                          Repay only
                        </button>
                        <button
                          type="button"
                          disabled={busy || !omnipairPoolSnapshot}
                          className="rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-white/45 hover:bg-white/[0.06] hover:text-white/75 disabled:opacity-40"
                          onClick={() => void onWithdraw(p)}
                        >
                          Withdraw only
                        </button>
                      </>
                    ) : null}
                  </div>
                  <div className="grid grid-cols-3 gap-3">
                    <MetaCell
                      label="Entry MC"
                      title={
                        entryPriceUsd > 0
                          ? `Entry price: $${entryPriceUsd.toPrecision(4)}`
                          : undefined
                      }
                      value={formatCompactMcap(entryMcapUsd)}
                    />
                    <MetaCell
                      label="Mark MC"
                      title={
                        markPriceUsd > 0
                          ? `Mark price: $${markPriceUsd.toPrecision(4)}`
                          : undefined
                      }
                      value={
                        <span className="inline-flex items-baseline gap-1">
                          <span>{formatCompactMcap(markMcapUsd)}</span>
                          {mcapDeltaPct != null ? (
                            <span
                              className={cn(
                                "text-[10px]",
                                // Shorts profit when MC falls — color by PnL direction.
                                (p.direction === "short"
                                  ? mcapDeltaPct <= 0
                                  : mcapDeltaPct >= 0)
                                  ? "text-emerald-400/90"
                                  : "text-red-400/90"
                              )}
                            >
                              {mcapDeltaPct >= 0 ? "+" : ""}
                              {mcapDeltaPct.toFixed(1)}%
                            </span>
                          ) : null}
                        </span>
                      }
                    />
                    <MetaCell
                      label="Liq MC"
                      hint="Market cap where this position becomes eligible for liquidation."
                      title={
                        liqPriceUsd != null
                          ? `Liq price: $${liqPriceUsd.toPrecision(4)}`
                          : undefined
                      }
                      value={
                        <span className="text-red-400/90">
                          {formatCompactMcap(liqMcapUsd)}
                        </span>
                      }
                    />
                  </div>
                </>
              );
            })()}
          </div>
        ) : null}
      </div>
    );
  };

  const renderLoanRow = (p: OpenLeveragePosition) => {
    const duskLoan =
      p.protocol === "dusk" || omnipairPoolSnapshot?.protocol === "dusk";
    // Never attribute V1 shared PDA debt/coll to an isolated Dusk borrow.
    const loanRisk = duskLoan ? null : risk;
    const owes = loanRisk?.debtUsd ?? (p.borrowSolUi ?? 0) * usd;
    const value =
      loanRisk?.collateralUsd ??
      p.marginUi * (p.entrySpotSol || spotSol) * usd;
    const expanded = expandedId === p.id;
    const busy = busyId === p.id;
    const borrowedSol =
      p.borrowSolUi ??
      (p.debtRaw && BigInt(p.debtRaw) > BigInt(0)
        ? Number(BigInt(p.debtRaw)) / 1e9
        : loanRisk
          ? loanRisk.debtUsd / usd
          : 0);

    return (
      <div
        key={p.id}
        className="rounded-xl border border-white/[0.06] bg-white/[0.025]"
      >
        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
            onClick={() => setExpandedId(expanded ? null : p.id)}
          >
            <span className="flex min-w-0 items-center gap-2">
              <TokenAvatar src={SOL_ICON} fallback="SOL" />
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-semibold text-white/90">
                  Borrow {borrowedSol > 0 ? borrowedSol.toFixed(3) : "—"} SOL
                </span>
                <span className="flex items-center gap-2 text-[11px] tabular-nums">
                  <span className="text-white/55">Owes {formatUSD(Math.max(0, owes))}</span>
                  <span className="text-white/35">
                    · {formatUSD(Math.max(0, value))} coll.
                  </span>
                  {loanRisk ? (
                    <span className="text-white/35">
                      · {Math.round(loanRisk.toLiquidationPct)}% buffer
                    </span>
                  ) : duskLoan ? (
                    <span className="text-white/35">· isolated borrow</span>
                  ) : null}
                </span>
              </span>
            </span>
            <ChevronDown
              size={14}
              className={cn(
                "shrink-0 text-white/30 transition-transform",
                expanded && "rotate-180"
              )}
            />
          </button>
          <button
            type="button"
            disabled={busy || !omnipairPoolSnapshot}
            onClick={() => setCloseTarget(p)}
            className="shrink-0 rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-semibold text-black transition-[filter] hover:brightness-95 disabled:opacity-40"
          >
            {busy ? "Closing…" : "Close"}
          </button>
        </div>
        {expanded ? (
          <div className="space-y-3 px-3 pb-3">
            {(() => {
              const markMcapUsd = spotSol > 0 ? spotSol * usd * supply : 0;
              const liqPriceUsd =
                loanRisk?.liquidationSpotSol != null
                  ? loanRisk.liquidationSpotSol * usd
                  : null;
              const liqMcapUsd =
                liqPriceUsd != null ? liqPriceUsd * supply : null;
              return (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span
                      className={cn(
                        "font-medium",
                        loanRisk?.riskLabel === "High risk"
                          ? "text-red-400"
                          : loanRisk?.riskLabel === "Medium risk"
                            ? "text-amber-300"
                            : "text-emerald-400"
                      )}
                    >
                      {loanRisk?.riskLabel ?? (duskLoan ? "Isolated" : "—")}
                    </span>
                    {liqMcapUsd != null ? (
                      <span
                        className="text-white/45"
                        title={
                          liqPriceUsd != null
                            ? `$${liqPriceUsd.toPrecision(3)} per ${ticker}`
                            : undefined
                        }
                      >
                        Liquidates at{" "}
                        <span className="font-semibold tabular-nums text-red-400/90">
                          {formatCompactMcap(liqMcapUsd)} MC
                        </span>
                      </span>
                    ) : null}
                  </div>
                  {loanRisk ? (
                    <LiquidationBar
                      toLiqPct={loanRisk.toLiquidationPct}
                      liqMcapUsd={liqMcapUsd}
                      markMcapUsd={markMcapUsd}
                      direction="borrow"
                    />
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    {duskLoan ? (
                      <button
                        type="button"
                        disabled={busy || !omnipairPoolSnapshot}
                        className="rounded-lg bg-white/[0.06] px-3 py-1.5 text-[11px] font-medium text-white/80 hover:bg-white/[0.1] disabled:opacity-40"
                        onClick={() => setCloseTarget(p)}
                      >
                        Close borrow (repay + withdraw)
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy || !omnipairPoolSnapshot}
                          className="rounded-lg bg-white/[0.06] px-3 py-1.5 text-[11px] font-medium text-white/80 hover:bg-white/[0.1] disabled:opacity-40"
                          onClick={() => void onRepay(p)}
                        >
                          Repay debt
                        </button>
                        <button
                          type="button"
                          disabled={busy || !omnipairPoolSnapshot}
                          className="rounded-lg bg-white/[0.06] px-3 py-1.5 text-[11px] font-medium text-white/80 hover:bg-white/[0.1] disabled:opacity-40"
                          onClick={() => void onWithdraw(p)}
                        >
                          Withdraw leftover
                        </button>
                      </>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <MetaCell
                      label="Collateral"
                      value={`${formatNumber(p.marginUi)} ${ticker}`}
                    />
                    <MetaCell
                      label="Debt"
                      value={`${borrowedSol.toFixed(4)} SOL`}
                    />
                    <MetaCell
                      label="Liq MC"
                      value={
                        <span className="text-red-400/90">
                          {formatCompactMcap(liqMcapUsd)}
                        </span>
                      }
                    />
                    <MetaCell
                      label="LTV"
                      hint="Debt ÷ collateral. Stay below the pool liquidation threshold."
                      value={
                        risk
                          ? `${(risk.ltv * 100).toFixed(1)}% / ${(risk.liquidationLtv * 100).toFixed(0)}%`
                          : "—"
                      }
                    />
                  </div>
                </>
              );
            })()}
          </div>
        ) : null}
      </div>
    );
  };

  const historyLabel = (t: Trade) => {
    if (t.type === "buy") return "Buy";
    if (t.type === "sell") return "Sell";
    if (t.type === "long") return "Long";
    if (t.type === "short") return "Short";
    if (t.type === "borrow") return "Borrow";
    if (t.type === "close_long") return "Close long";
    if (t.type === "close_short") return "Close short";
    if (t.type === "close_borrow") return "Close borrow";
    if (t.type === "repay") return "Repay";
    if (t.type === "liquidate") return "Liquidate";
    return t.type;
  };

  return (
    <div className="space-y-5 px-0.5 py-2">
      {loadingChain ? (
        <p className="px-1 text-[11px] text-white/30">Syncing on-chain position…</p>
      ) : null}

      {/* Single collapsible: Trades (leverage + loans) */}
      <div>
        <button
          type="button"
          onClick={() => setTradesOpen(v => !v)}
          className="flex w-full items-start gap-3 text-left"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-[15px] font-semibold text-white">
                Positions
              </span>
              <span className="text-[12px] tabular-nums text-white/35">
                {openCount}
              </span>
              <FieldHint text="Open leverage longs/shorts from the Leverage tab. Market close unwinds debt + collateral in one flow." />
            </div>
            {openCount > 0 ? (
              tradesSummary.waiting > 0 ? (
                <div
                  className="mt-2 flex items-center gap-3"
                  aria-busy="true"
                  aria-label="Loading live position"
                >
                  <span className="inline-block h-7 w-28 animate-pulse rounded-md bg-white/10" />
                  <span className="inline-block h-4 w-16 animate-pulse rounded bg-white/10" />
                  <span className="inline-block h-4 w-24 animate-pulse rounded bg-white/10" />
                </div>
              ) : tradesSummary.priced === 0 ? (
                <div className="mt-2 text-[20px] font-semibold tabular-nums text-white/35">
                  —
                </div>
              ) : (
              <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[12px]">
                <span className="text-[20px] font-semibold tabular-nums text-white">
                  {formatUSD(tradesSummary.value)}
                </span>
                <span
                  className={cn(
                    "inline-flex items-center gap-1 tabular-nums",
                    tradesSummary.pnl >= 0 ? "text-emerald-400" : "text-red-400"
                  )}
                >
                  {tradesSummary.pnl >= 0 ? "+" : ""}
                  {formatUSD(tradesSummary.pnl)}
                  <FieldHint text="Realizable PnL if market-closed now — includes live GAMM exit impact, fees, and borrow interest." />
                </span>
                {tradesSummary.exposure > 0 ? (
                  <span className="inline-flex items-center gap-1 text-white/40">
                    Size {formatUSD(tradesSummary.exposure)}
                    <FieldHint text="Collateral notional at risk, from the live position account." />
                  </span>
                ) : null}
              </div>
              )
            ) : null}
          </div>
          <ChevronDown
            size={16}
            className={cn(
              "mt-1 shrink-0 text-white/35 transition-transform",
              tradesOpen && "rotate-180"
            )}
          />
        </button>

        {tradesOpen ? (
          <div className="mt-3 space-y-2">
            {openCount === 0 ? (
              <p className="py-8 text-center text-[12px] text-white/35">
                No open positions. Use Leverage to open one.
              </p>
            ) : (
              <>
                {displayTrades.map(renderTradeRow)}
                {displayLoans.map(renderLoanRow)}
              </>
            )}
          </div>
        ) : null}
      </div>

      {/* Flat history — not a second accordion */}
      <div>
        <div className="mb-2 flex items-baseline justify-between gap-2">
          <p className="text-[13px] font-medium text-white/55">
            <LabelWithHint hint="Your buys, sells, and leverage opens for this token from the connected wallet.">
              History
            </LabelWithHint>
          </p>
          <span className="text-[11px] tabular-nums text-white/30">
            {mySwaps.length}
          </span>
        </div>

        {mySwaps.length === 0 ? (
          <p className="py-6 text-center text-[12px] text-white/35">
            No swaps yet from this wallet.
          </p>
        ) : (
          <div className="max-h-[320px] space-y-0.5 overflow-y-auto scrollbar-hide">
            {mySwaps.map(t => {
              const solVal = tradeValueSol(t, spotSol);
              const usdVal = tradeValueUsd(t, usd, spotSol);
              const actionTone =
                t.type === "buy" || t.type === "long"
                  ? "text-emerald-400"
                  : t.type === "sell" || t.type === "short"
                    ? "text-red-400"
                    : "text-sky-300";
              const closable = closableFromHistory(t);
              const closeBusy = closable != null && busyId === closable.id;
              return (
                <div
                  key={t.id || t.txSignature}
                  className="grid grid-cols-[3.2rem_1fr_auto] items-center gap-2 rounded-lg px-1 py-2.5 text-[12px] hover:bg-white/[0.03] sm:grid-cols-[3.5rem_minmax(0,1fr)_5.5rem_5rem_auto_4.5rem]"
                >
                  <span className={cn("font-semibold", actionTone)}>
                    {historyLabel(t)}
                  </span>
                  <span className="min-w-0 truncate tabular-nums text-white/80">
                    {t.tokenAmount > 0 ? (
                      <>
                        {formatNumber(t.tokenAmount)}{" "}
                        <span className="text-white/45">{ticker}</span>
                      </>
                    ) : t.type === "borrow" && solVal > 0 ? (
                      <>
                        {solVal.toFixed(4)}{" "}
                        <span className="text-white/45">SOL</span>
                      </>
                    ) : (
                      "—"
                    )}
                  </span>
                  <span className="hidden tabular-nums text-white/55 sm:block">
                    {solVal > 0 ? `${solVal.toFixed(4)} SOL` : "—"}
                  </span>
                  <span className="text-right tabular-nums text-white/70">
                    {usdVal != null && usdVal > 0
                      ? usdVal >= 0.01
                        ? formatUSD(usdVal)
                        : `$${usdVal.toFixed(4)}`
                      : "—"}
                  </span>
                  {closable ? (
                    <button
                      type="button"
                      disabled={closeBusy || !omnipairPoolSnapshot}
                      onClick={() => setCloseTarget(closable)}
                      className="justify-self-end rounded-md bg-white px-2 py-1 text-[10px] font-semibold text-black hover:brightness-95 disabled:opacity-40"
                    >
                      {closeBusy
                        ? "…"
                        : closable.kind === "loan"
                          ? "Close borrow"
                          : closable.direction === "short"
                            ? "Close short"
                            : "Close long"}
                    </button>
                  ) : t.txSignature ? (
                    <a
                      href={solscanTxUrl(t.txSignature)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hidden justify-self-end font-mono text-[10px] text-white/30 hover:text-white/60 sm:block"
                      title={t.txSignature}
                    >
                      {shortenAddress(t.txSignature, 4)}
                    </a>
                  ) : (
                    <span className="hidden sm:block" />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {closeTarget ? (
        <ClosePositionModal
          open={Boolean(closeTarget)}
          onClose={() => {
            if (!busyId) setCloseTarget(null);
          }}
          onConfirm={async slip => {
            await onClose(closeTarget, slip);
          }}
          ticker={ticker}
          imageUrl={projectIcon}
          direction={
            closeTarget.kind === "loan" ? "borrow" : closeTarget.direction
          }
          leverage={(() => {
            if (closeTarget.kind === "loan") return closeTarget.leverage;
            const q = pdaCloseQuote(closeTarget.id);
            if (q && q.grossSwapOutUi > 0) {
              return Math.min(
                50,
                effectiveLeverageFromExposure({
                  collateralValueUi: q.grossSwapOutUi,
                  debtUi: q.debtUi,
                })
              );
            }
            if (q && q.marginCostUi > 0) {
              return Math.min(
                50,
                effectiveLeverageFromParts({
                  marginUi: q.marginCostUi,
                  debtUi: q.debtUi,
                })
              );
            }
            const fromBook = duskMarkLeverage({
              direction: closeTarget.direction,
              collateralRaw: closeTarget.collateralRaw,
              debtRaw: closeTarget.debtRaw,
              spotSol,
              projectDecimals: omnipairPoolSnapshot?.projectTokenDecimals || 9,
            });
            if (fromBook > 0) return Math.min(50, fromBook);
            if (closeTarget.debtRaw && closeTarget.marginUi > 0) {
              try {
                const dec =
                  closeTarget.direction === "long"
                    ? 9
                    : omnipairPoolSnapshot?.projectTokenDecimals || 9;
                const debtUi = Number(BigInt(closeTarget.debtRaw)) / 10 ** dec;
                const eff = effectiveLeverageFromParts({
                  marginUi: closeTarget.marginUi,
                  debtUi,
                });
                if (eff > 0) return Math.min(50, eff);
              } catch {
                /* fall through */
              }
            }
            return closeTarget.leverage;
          })()}
          sizeUi={
            closeTarget.kind === "loan"
              ? closeTarget.marginUi
              : (() => {
                  const q = pdaCloseQuote(closeTarget.id);
                  if (q && q.collateralUi > 0) return q.collateralUi;
                  const modalLev = (() => {
                    if (q && q.grossSwapOutUi > 0) {
                      return effectiveLeverageFromExposure({
                        collateralValueUi: q.grossSwapOutUi,
                        debtUi: q.debtUi,
                      });
                    }
                    if (q && q.marginCostUi > 0) {
                      return effectiveLeverageFromParts({
                        marginUi: q.marginCostUi,
                        debtUi: q.debtUi,
                      });
                    }
                    return Math.max(closeTarget.leverage, 1);
                  })();
                  if (onChain && omnipairPoolSnapshot) {
                    return (
                      Number(
                        onChain.token0.equals(omnipairPoolSnapshot.projectMint)
                          ? closeTarget.direction === "short"
                            ? onChain.debt0Raw
                            : onChain.collateral0
                          : closeTarget.direction === "short"
                            ? onChain.debt1Raw
                            : onChain.collateral1
                      ) /
                      10 ** (omnipairPoolSnapshot.projectTokenDecimals || 6)
                    );
                  }
                  return closeTarget.direction === "long" &&
                    closeTarget.entrySpotSol > 0
                    ? (closeTarget.marginUi * modalLev) /
                        closeTarget.entrySpotSol
                    : closeTarget.marginUi * modalLev;
                })()
          }
          realizedPnlUsd={
            closeTarget.kind === "loan"
              ? 0
              : (pdaCloseQuote(closeTarget.id)?.realizedPnlUsd ??
                (closeTarget.kind === "trade" &&
                omnipairPoolSnapshot &&
                (omnipairPoolSnapshot.protocol === "dusk" ||
                  closeTarget.protocol === "dusk" ||
                  Boolean(closeTarget.positionId))
                  ? 0
                  : executableTradePnlUsd({
                      pos: closeTarget,
                      onChain,
                      snapshot: omnipairPoolSnapshot,
                      spotSol,
                      solUsd: usd,
                      totalSupply: supply,
                    }).pnlUsd))
          }
          quote={
            closeTarget.kind === "trade" &&
            omnipairPoolSnapshot &&
            (omnipairPoolSnapshot.protocol === "dusk" ||
              closeTarget.protocol === "dusk" ||
              Boolean(closeTarget.positionId))
              ? pdaCloseQuote(closeTarget.id)
              : onChain && omnipairPoolSnapshot
                ? (() => {
                    const sharesLongLeg =
                      (closeTarget.kind === "loan" &&
                        displayTrades.some(t => t.direction === "long")) ||
                      (closeTarget.kind === "trade" &&
                        closeTarget.direction === "long" &&
                        displayLoans.length > 0);
                    return quoteOmnipairClosePosition({
                      pos: onChain,
                      snapshot: omnipairPoolSnapshot,
                      direction:
                        closeTarget.kind === "loan"
                          ? "borrow"
                          : closeTarget.direction,
                      slippagePercent: closeSlippage,
                      solUsd: usd,
                      totalSupply: supply,
                      walletSolUi,
                      targetCollateralRaw:
                        sharesLongLeg && closeTarget.collateralRaw
                          ? BigInt(closeTarget.collateralRaw)
                          : undefined,
                      targetDebtRaw:
                        sharesLongLeg && closeTarget.debtRaw
                          ? BigInt(closeTarget.debtRaw)
                          : undefined,
                    });
                  })()
                : null
          }
          slippagePercent={closeSlippage}
          onSlippageChange={setCloseSlippage}
          submitting={busyId === closeTarget.id}
          tokensToClearLiq={
            closeTarget.direction === "long" || closeTarget.direction === "short"
              ? marginToClear(closeTarget, quoteForTrade(closeTarget))
              : null
          }
          clearAsset={closeTarget.direction === "long" ? "SOL" : "TOKEN"}
          liquidatable={
            (closeTarget.kind ?? "trade") === "trade" &&
            (closeTarget.direction === "long" ||
              closeTarget.direction === "short") &&
            isPastLiquidationMcap({
              direction: closeTarget.direction,
              markMcapUsd: spotSol > 0 && usd > 0 ? spotSol * usd * supply : 0,
              liqMcapUsd: estimatedLiqMcap(closeTarget),
            })
          }
          onAddMargin={() => {
            const n = marginToClear(closeTarget, quoteForTrade(closeTarget));
            if (!(n != null && n > 0)) return;
            if (
              closeTarget.direction !== "long" &&
              closeTarget.direction !== "short"
            ) {
              return;
            }
            window.dispatchEvent(
              new CustomEvent("tales:prefill-margin", {
                detail: { amount: n, direction: closeTarget.direction },
              })
            );
          }}
        />
      ) : null}
    </div>
  );
}
