"use client";

import { useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import type { Trade, TradeActivityType } from "@/types";
import { cn, formatNumber, shortenAddress } from "@/lib/utils";
import {
  isDustTrade,
  tradeValueSol,
  tradeValueUsd,
} from "@/lib/tradeActivityValue";
import type { OpenLeveragePosition } from "@/lib/openPositions";

function tradeTimeMs(d: Date | string | number): number {
  const n = d instanceof Date ? d.getTime() : new Date(d).getTime();
  return Number.isFinite(n) ? n : 0;
}

function formatActivityTime(d: Date): string {
  const safe = d instanceof Date && Number.isFinite(d.getTime()) ? d : new Date(d);
  return safe.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function activityLabel(trade: Trade): string {
  switch (trade.type) {
    case "long":
      return "Long";
    case "short":
      return "Short";
    case "close_long":
      return "Close long";
    case "close_short":
      return "Close short";
    case "borrow":
      return "Borrow";
    case "close_borrow":
      return "Close borrow";
    case "repay":
      return "Repay";
    case "liquidate":
      return "Liquidate";
    case "buy":
      return trade.source === "omnipair" ? "Swap buy" : "Buy";
    case "sell":
      return trade.source === "omnipair" ? "Swap sell" : "Sell";
    default:
      return trade.type;
  }
}

function activityIconSrc(type: TradeActivityType): string {
  switch (type) {
    case "borrow":
    case "close_borrow":
    case "repay":
      return "/icons/omnipair/tab-borrow.svg";
    case "long":
    case "short":
    case "close_long":
    case "close_short":
    case "liquidate":
      return "/icons/omnipair/tab-leverage.svg";
    default:
      return "/icons/omnipair/tab-swap.svg";
  }
}

function activityTone(type: TradeActivityType): string {
  switch (type) {
    case "buy":
    case "long":
    case "close_long":
      return "bg-emerald-400/20 text-emerald-300";
    case "sell":
    case "short":
    case "close_short":
      return "bg-red-400/20 text-red-300";
    case "borrow":
    case "close_borrow":
    case "repay":
      return "bg-sky-400/20 text-sky-300";
    case "liquidate":
      return "bg-amber-400/20 text-amber-300";
    default:
      return "bg-white/10 text-white/70";
  }
}

function ActivityIcon({ type }: { type: TradeActivityType }) {
  const src = activityIconSrc(type);
  return (
    <span
      aria-hidden
      className="inline-block size-[11px] shrink-0 bg-current"
      style={{
        WebkitMaskImage: `url(${src})`,
        maskImage: `url(${src})`,
        WebkitMaskSize: "contain",
        maskSize: "contain",
        WebkitMaskRepeat: "no-repeat",
        maskRepeat: "no-repeat",
        WebkitMaskPosition: "center",
        maskPosition: "center",
      }}
    />
  );
}

type Props = {
  ticker: string;
  trades: Trade[];
  solUsd: number | null;
  /** Live mid (SOL per token) for value fallback when sol_amount is missing. */
  spotSol?: number | null;
  loading?: boolean;
  /** Connected wallet — enables Close on matching open long/short/borrow rows. */
  connectedWallet?: string | null;
  /** Still-open leverage / borrow positions for this mint + wallet. */
  openPositions?: OpenLeveragePosition[];
  /** Opens the close flow for an open position (Positions rail / modal). */
  onClosePosition?: (position: OpenLeveragePosition) => void;
  closingId?: string | null;
};

function matchOpenPosition(
  trade: Trade,
  open: OpenLeveragePosition[]
): OpenLeveragePosition | null {
  if (open.length === 0) return null;
  if (trade.txSignature) {
    const bySig = open.find(
      p => p.signature && p.signature === trade.txSignature
    );
    if (bySig) return bySig;
  }
  if (trade.type === "long") {
    return open.find(p => p.kind === "trade" && p.direction === "long") ?? null;
  }
  if (trade.type === "short") {
    return open.find(p => p.kind === "trade" && p.direction === "short") ?? null;
  }
  if (trade.type === "borrow") {
    return open.find(p => p.kind === "loan") ?? null;
  }
  return null;
}

function closeLabel(p: OpenLeveragePosition): string {
  if (p.kind === "loan") return "Close borrow";
  return p.direction === "short" ? "Close short" : "Close long";
}

export default function TokenGraduatedActivity({
  ticker,
  trades,
  solUsd,
  spotSol = null,
  loading = false,
  connectedWallet = null,
  openPositions = [],
  onClosePosition,
  closingId = null,
}: Props) {
  const sorted = useMemo(
    () =>
      [...trades]
        .filter(t => !isDustTrade(t))
        .sort((a, b) => tradeTimeMs(b.timestamp) - tradeTimeMs(a.timestamp)),
    [trades]
  );

  const myOpen = useMemo(() => {
    if (!connectedWallet) return [];
    const w = connectedWallet.toLowerCase();
    return openPositions.filter(p => p.wallet.toLowerCase() === w);
  }, [openPositions, connectedWallet]);

  return (
    <div className="token-activity-table-wrap">
      {myOpen.length > 0 && onClosePosition ? (
        <div className="mb-3 space-y-1.5 rounded-xl border border-white/[0.06] bg-white/[0.025] px-2.5 py-2">
          <p className="px-0.5 text-[11px] font-medium text-white/45">
            Your open positions
          </p>
          {myOpen.map(p => (
            <div
              key={p.id}
              className="flex items-center justify-between gap-2 rounded-lg px-1 py-1.5"
            >
              <span
                className={cn(
                  "text-[12px] font-semibold",
                  p.kind === "loan"
                    ? "text-sky-300"
                    : p.direction === "long"
                      ? "text-emerald-400"
                      : "text-red-400"
                )}
              >
                {p.kind === "loan"
                  ? `Borrow ${(p.borrowSolUi ?? 0).toFixed(3)} SOL`
                  : `${p.leverage > 0 ? `${p.leverage.toFixed(1)}× ` : ""}${
                      p.direction === "long" ? "Long" : "Short"
                    } ${ticker}`}
              </span>
              <button
                type="button"
                disabled={closingId === p.id}
                onClick={() => onClosePosition(p)}
                className="shrink-0 rounded-md bg-white px-2.5 py-1 text-[10px] font-semibold text-black hover:brightness-95 disabled:opacity-40"
              >
                {closingId === p.id ? "Closing…" : closeLabel(p)}
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="token-activity-cols hidden sm:grid">
        <span>Time</span>
        <span>Action</span>
        <span>Value</span>
        <span>{ticker}</span>
        <span className="text-right">Trader</span>
      </div>

      <div className="max-h-[420px] overflow-y-auto scrollbar-hide">
        {sorted.length > 0 ? (
          sorted.map(trade => {
            const valueUsd = tradeValueUsd(trade, solUsd, spotSol);
            const valueSol = tradeValueSol(trade, spotSol);
            const mine =
              connectedWallet &&
              trade.trader?.toLowerCase() === connectedWallet.toLowerCase();
            const closable =
              mine && onClosePosition
                ? matchOpenPosition(trade, myOpen)
                : null;
            return (
              <div key={trade.id} className="token-activity-row sm:grid">
                <span className="tabular-nums text-white/45">
                  {formatActivityTime(trade.timestamp)}
                </span>
                <span>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-semibold",
                      activityTone(trade.type)
                    )}
                  >
                    <ActivityIcon type={trade.type} />
                    {activityLabel(trade)}
                  </span>
                </span>
                <span className="font-medium tabular-nums text-white/85">
                  {valueUsd != null && valueUsd > 0
                    ? valueUsd >= 0.01
                      ? `$${valueUsd.toFixed(2)}`
                      : `$${valueUsd.toFixed(4)}`
                    : valueSol > 0
                      ? `${valueSol.toFixed(4)} SOL`
                      : "—"}
                </span>
                <span className="tabular-nums text-white/60">
                  {trade.tokenAmount > 0 ? (
                    <>
                      {formatNumber(
                        // Guard absurd raw-vs-UI scale mistakes (e.g. 300000M).
                        trade.tokenAmount > 1e12
                          ? trade.tokenAmount / 1e9
                          : trade.tokenAmount
                      )}{" "}
                      <span className="text-white/40">{ticker}</span>
                    </>
                  ) : (
                    "—"
                  )}
                </span>
                <span className="flex items-center justify-end gap-2">
                  {closable ? (
                    <button
                      type="button"
                      disabled={closingId === closable.id}
                      onClick={() => onClosePosition?.(closable)}
                      className="shrink-0 rounded-md bg-white px-2 py-0.5 text-[10px] font-semibold text-black hover:brightness-95 disabled:opacity-40"
                    >
                      {closingId === closable.id
                        ? "…"
                        : closeLabel(closable)}
                    </button>
                  ) : null}
                  <span
                    className="truncate font-mono text-[11px] text-white/40"
                    title={trade.trader}
                  >
                    {trade.trader ? shortenAddress(trade.trader) : "—"}
                  </span>
                  {trade.txSignature ? (
                    <a
                      href={`https://solscan.io/tx/${trade.txSignature}?cluster=devnet`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="shrink-0 text-white/30 transition-colors hover:text-white/70"
                      aria-label="View transaction"
                    >
                      <ArrowUpRight size={13} />
                    </a>
                  ) : null}
                </span>
              </div>
            );
          })
        ) : (
          <p className="px-1 py-14 text-center text-sm text-white/40">
            {loading
              ? "Loading activity…"
              : "No on-chain activity yet. Swaps, leverage, and borrows show up here as they land."}
          </p>
        )}
      </div>
    </div>
  );
}
