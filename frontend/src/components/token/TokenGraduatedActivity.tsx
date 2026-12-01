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
};

export default function TokenGraduatedActivity({
  ticker,
  trades,
  solUsd,
  spotSol = null,
  loading = false,
}: Props) {
  const sorted = useMemo(
    () =>
      [...trades]
        .filter(t => !isDustTrade(t))
        .sort((a, b) => tradeTimeMs(b.timestamp) - tradeTimeMs(a.timestamp)),
    [trades]
  );

  return (
    <div className="token-activity-table-wrap">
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
                          ? trade.tokenAmount / 1e6
                          : trade.tokenAmount
                      )}{" "}
                      <span className="text-white/40">{ticker}</span>
                    </>
                  ) : (
                    "—"
                  )}
                </span>
                <span className="flex items-center justify-end gap-2">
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
