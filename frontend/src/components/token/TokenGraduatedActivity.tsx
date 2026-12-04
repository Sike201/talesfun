"use client";

import { useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import type { Trade, TradeActivityType } from "@/types";
import { cn, formatNumber, shortenAddress, solscanTxUrl } from "@/lib/utils";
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

function activityIconKind(type: TradeActivityType): "borrow" | "leverage" | "swap" {
  switch (type) {
    case "borrow":
    case "close_borrow":
    case "repay":
      return "borrow";
    case "long":
    case "short":
    case "close_long":
    case "close_short":
    case "liquidate":
      return "leverage";
    default:
      return "swap";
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
  const kind = activityIconKind(type);
  // Inline so the glyph paints with the row. A masked image first draws as a
  // solid light square, which reads as a white flash on a new fill.
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden
      className="size-[11px] shrink-0 fill-current"
    >
      {kind === "borrow" ? (
        <path d="M12,2c1.105,0 2,0.895 2,2v2.263l2.891,-1.927c0.918,-0.589 2.139,-0.334 2.744,0.574c0.605,0.908 0.371,2.133 -0.526,2.754l-5.963,3.976c-0.324,0.227 -0.719,0.36 -1.146,0.36c-0.426,0 -0.821,-0.133 -1.146,-0.36l-5.963,-3.976c-0.897,-0.621 -1.131,-1.846 -0.526,-2.754c0.605,-0.908 1.826,-1.163 2.744,-0.574l2.891,1.927v-2.263c0,-1.105 0.895,-2 2,-2zM4.365,21.09c-0.605,-0.908 -0.371,-2.133 0.526,-2.754l6,-4c0.343,-0.22 0.729,-0.322 1.109,-0.317c0.38,-0.006 0.766,0.096 1.109,0.317l6,4c0.897,0.621 1.131,1.846 0.526,2.754c-0.605,0.908 -1.826,1.163 -2.744,0.574l-4.337,-2.891l0.001,0.001c-0.336,-0.224 -0.774,-0.224 -1.11,0l0.001,-0.001l-4.337,2.891c-0.918,0.589 -2.139,0.334 -2.744,-0.574z" />
      ) : kind === "leverage" ? (
        <path d="M2.512,13.303c-0.722,-0.825 -0.645,-2.077 0.172,-2.808l8,-7c0.382,-0.327 0.851,-0.484 1.317,-0.48c0.466,-0.004 0.935,0.154 1.317,0.48l8,7c0.817,0.731 0.893,1.983 0.172,2.808c-0.722,0.825 -1.973,0.915 -2.805,0.202l-6.025,-5.272c-0.377,-0.329 -0.939,-0.329 -1.316,0l-6.025,5.272c-0.833,0.713 -2.084,0.622 -2.805,-0.202zM8,17c0,-2.209 1.791,-4 4,-4c2.209,0 4,1.791 4,4c0,2.209 -1.791,4 -4,4c-2.209,0 -4,-1.791 -4,-4z" />
      ) : (
        <path d="M2.75,4.5c0.834,-0.695 2.071,-0.598 2.786,0.22l5,6c0.3,0.378 0.441,0.832 0.433,1.28c0.008,0.448 -0.133,0.902 -0.433,1.28l-5,6c-0.715,0.817 -1.951,0.915 -2.786,0.22c-0.834,-0.695 -0.961,-1.929 -0.286,-2.78l3.401,-4.082l-0.002,0.002c0.309,-0.371 0.309,-0.909 0,-1.28l0.002,0.002l-3.401,-4.082c-0.675,-0.851 -0.548,-2.084 0.286,-2.78zM21.25,4.5c0.834,0.695 0.961,1.929 0.286,2.78l-3.401,4.082l0.002,-0.002c-0.309,0.371 -0.309,0.909 0,1.28l-0.002,-0.002l3.401,4.082c0.675,0.851 0.548,2.084 -0.286,2.78c-0.834,0.695 -2.071,0.598 -2.786,-0.22l-5,-6c-0.3,-0.378 -0.441,-0.832 -0.433,-1.28c-0.008,-0.448 0.133,-0.902 0.433,-1.28l5,-6c0.715,-0.817 1.951,-0.915 2.786,-0.22z" />
      )}
    </svg>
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
  // Only the open that still carries this exact open-tx signature.
  // Direction-only fallback made closed history rows "Close" the current long.
  if (
    trade.type !== "long" &&
    trade.type !== "short" &&
    trade.type !== "borrow"
  ) {
    return null;
  }
  if (!trade.txSignature) return null;
  return (
    open.find(p => p.signature && p.signature === trade.txSignature) ?? null
  );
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
              <div key={trade.txSignature || trade.id} className="token-trade-row">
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
                      href={solscanTxUrl(trade.txSignature)}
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
