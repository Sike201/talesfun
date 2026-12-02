"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X, Loader2 } from "lucide-react";
import { cn, formatNumber, formatUSD } from "@/lib/utils";
import type { ClosePositionQuote } from "@/lib/omnipairLending";

export function formatCompactMcap(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return "—";
  if (usd >= 1_000_000_000) return `$${(usd / 1_000_000_000).toFixed(2)}B`;
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(2)}K`;
  if (usd >= 1) return `$${usd.toFixed(0)}`;
  return `$${usd.toPrecision(3)}`;
}

type Props = {
  open: boolean;
  onClose: () => void;
  onConfirm: (slippagePercent: number) => Promise<void>;
  ticker: string;
  imageUrl?: string | null;
  direction: "long" | "short" | "borrow";
  leverage: number;
  sizeUi: number;
  realizedPnlUsd: number;
  quote: ClosePositionQuote | null;
  slippagePercent: number;
  onSlippageChange: (pct: number) => void;
  submitting: boolean;
  /** Debt-asset amount that puts the position back above maintenance. */
  tokensToClearLiq?: number | null;
  /** SOL for a long, the project token for a short. */
  clearAsset?: "SOL" | "TOKEN";
  /** Mark has crossed the liquidation market cap. */
  liquidatable?: boolean;
  /** Fills the trade deposit with `tokensToClearLiq`, then the modal closes. */
  onAddMargin?: () => void;
};

const SLIPPAGE_PRESETS = [2, 5, 8, 15];

function formatClearSol(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "—";
  if (n >= 1) return n.toFixed(4);
  const digits = Math.min(6, Math.max(4, Math.ceil(-Math.log10(n)) + 2));
  return n.toFixed(digits);
}

export default function ClosePositionModal({
  open,
  onClose,
  onConfirm,
  ticker,
  imageUrl,
  direction,
  leverage,
  sizeUi,
  realizedPnlUsd,
  quote,
  slippagePercent,
  onSlippageChange,
  submitting,
  tokensToClearLiq = null,
  clearAsset = "TOKEN",
  liquidatable = false,
  onAddMargin,
}: Props) {
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open) setErr(null);
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  const isShort = direction === "short";
  const isBorrow = direction === "borrow";
  const sideLabel = isBorrow ? "Loan" : isShort ? "Short" : "Long";
  const levLabel = !isBorrow && leverage > 0 ? `${leverage.toFixed(1)}× ` : "";
  const sizeLabel = sizeUi > 0 ? formatNumber(sizeUi) : "";
  const markMcap = formatCompactMcap(quote?.markMcapUsd);
  const receiveUi = quote?.receiveUi ?? 0;
  const minReceiveUi = quote?.minReceiveUi ?? 0;
  const receiveSym = quote?.receiveSymbol === "TOKEN" ? ticker : "SOL";
  const debtSym = quote?.debtSymbol === "TOKEN" ? ticker : "SOL";
  const quoting = !quote;
  // Negative residual: the collateral sale cannot cover the debt.
  // Omnipair will not let the owner pay that gap. A keeper closes the
  // position; the owner adds margin to keep it.
  const paying = !quoting && receiveUi < -1e-12;
  const keeperCloses = !isBorrow && (liquidatable || paying);
  const clearSym = clearAsset === "SOL" ? "SOL" : ticker;
  const clearLabel =
    tokensToClearLiq != null && tokensToClearLiq > 0
      ? clearAsset === "SOL"
        ? formatClearSol(tokensToClearLiq)
        : formatNumber(tokensToClearLiq)
      : null;
  const shownReceive = Math.abs(receiveUi);
  const shownMin = Math.abs(minReceiveUi);
  const fmtAmt = (v: number, sym: string) =>
    sym === "SOL" ? Math.abs(v).toFixed(4) : formatNumber(Math.abs(v));

  const handleConfirm = async () => {
    setErr(null);
    try {
      await onConfirm(slippagePercent);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Close failed");
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="w-full max-w-[420px] rounded-2xl border border-white/[0.08] bg-[#121214] p-5 shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between">
          <h3 className="text-[17px] font-semibold tracking-tight text-white">
            {keeperCloses ? "Liquidatable" : "Close"}
          </h3>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close modal"
            className="flex size-7 items-center justify-center rounded-full bg-white/[0.06] text-white/60 transition-colors hover:bg-white/[0.12] hover:text-white disabled:opacity-40"
          >
            <X size={14} />
          </button>
        </div>

        {/* Position badge */}
        <div className="mt-4 flex items-center gap-3">
          <span className="relative size-9 shrink-0 overflow-hidden rounded-full bg-white/10">
            {imageUrl?.trim() ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={imageUrl}
                alt={ticker}
                width={36}
                height={36}
                className="size-9 object-cover"
              />
            ) : (
              <span className="flex size-9 items-center justify-center text-xs font-bold text-white/50">
                {ticker.slice(0, 2).toUpperCase()}
              </span>
            )}
          </span>
          <div className="min-w-0">
            <p className="truncate text-[14px] font-semibold text-white">
              <span
                className={cn(
                  isBorrow
                    ? "text-white"
                    : isShort
                      ? "text-red-400"
                      : "text-emerald-400"
                )}
              >
                {levLabel}
                {sideLabel}
              </span>{" "}
              {sizeLabel ? `${sizeLabel} ` : ""}
              {ticker}
            </p>
            <p className="text-[12px] text-white/40">{ticker} / SOL</p>
          </div>
        </div>

        {/* Hero output */}
        <div className="mt-5">
          {keeperCloses ? (
            <p className="text-[14px] leading-relaxed text-white/70">
              This {isShort ? "short" : "long"} is past liquidation. A keeper
              closes it. You don&apos;t pay {isShort ? ticker : "SOL"}.
              {clearLabel != null ? (
                <>
                  {" "}
                  Add{" "}
                  <span className="font-mono font-semibold tabular-nums text-white">
                    {clearLabel} {clearSym}
                  </span>{" "}
                  to get it above liquidation.
                </>
              ) : (
                " Add margin if you want to keep it open."
              )}
            </p>
          ) : (
            <>
          <p className="text-[12px] text-white/45">
            {paying ? "You pay" : "You receive"}
          </p>
          <p
            className={cn(
              "mt-1 text-[28px] font-semibold leading-tight tracking-tight tabular-nums",
              paying ? "text-red-400" : "text-white"
            )}
          >
            {quoting ? (
              "Quoting…"
            ) : (
              <>
                ≈ {fmtAmt(shownReceive, receiveSym)}{" "}
                <span className="text-[20px] font-medium text-white/75">
                  {receiveSym}
                </span>
              </>
            )}
          </p>
            </>
          )}
          {!isBorrow && !keeperCloses ? (
            <p
              className={cn(
                "mt-1 text-[13px] font-medium tabular-nums",
                realizedPnlUsd >= 0 ? "text-emerald-400" : "text-red-400"
              )}
            >
              {realizedPnlUsd >= 0 ? "+" : ""}
              {formatUSD(realizedPnlUsd)} realised
            </p>
          ) : null}
        </div>

        {/* Breakdown rows */}
        {keeperCloses ? null : (
        <div className="mt-5 space-y-2.5 border-t border-white/[0.06] pt-4 text-[13px]">
          <div className="flex items-center justify-between gap-3">
            <span className="text-white/45">At the mark</span>
            <span className="text-right font-medium tabular-nums text-white/90">
              {markMcap} MC
              {quote && quote.markPriceUsd > 0 ? (
                <span className="ml-1.5 text-[11px] font-normal text-white/35">
                  (${quote.markPriceUsd.toPrecision(3)})
                </span>
              ) : null}
            </span>
          </div>

          {quote && quote.debtUi > 0 ? (
            <div className="flex items-center justify-between gap-3">
              <span className="text-white/45">Debt repaid</span>
              <span className="font-medium tabular-nums text-white/80">
                {fmtAmt(quote.debtUi, debtSym)} {debtSym}
              </span>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <span className="text-white/45">Swap fee</span>
            <span className="font-medium tabular-nums text-white/80">
              {quote
                ? `${(quote.swapFeeBps / 100).toFixed(2)}%${
                    quote.swapFeeUi > 0
                      ? ` · ~${quote.swapFeeUi.toFixed(4)} SOL`
                      : ""
                  }`
                : "—"}
            </span>
          </div>

          {quote && quote.priceImpactPct > 0.05 ? (
            <div className="flex items-center justify-between gap-3">
              <span className="text-white/45">Price impact</span>
              <span
                className={cn(
                  "font-medium tabular-nums",
                  quote.priceImpactPct > 5
                    ? "text-amber-300"
                    : "text-white/80"
                )}
              >
                {quote.priceImpactPct.toFixed(2)}%
              </span>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <span className="text-white/45">
              {paying ? "You pay up to" : "Minimum received"}
            </span>
            <span className="font-medium tabular-nums text-white/90">
              {quoting ? "—" : `${fmtAmt(shownMin, receiveSym)} ${receiveSym}`}
            </span>
          </div>

          {/* Slippage selector */}
          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-[12px] text-white/40">Max slippage</span>
            <div className="flex items-center gap-1">
              {SLIPPAGE_PRESETS.map(pct => (
                <button
                  key={pct}
                  type="button"
                  disabled={submitting}
                  onClick={() => onSlippageChange(pct)}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors",
                    slippagePercent === pct
                      ? "bg-white text-black"
                      : "bg-white/[0.05] text-white/55 hover:bg-white/[0.1] hover:text-white/85"
                  )}
                >
                  {pct}%
                </button>
              ))}
            </div>
          </div>
        </div>
        )}

        {/* Step pill (Omnipair-style) */}
        {keeperCloses ? null : (
        <div className="mt-4 flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2.5 text-[12px]">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-white/[0.1] text-[11px] font-semibold text-white/80">
              1
            </span>
            <span className="truncate text-white/80">
              Close {sizeLabel ? `${sizeLabel} ` : ""}
              {ticker} at {markMcap} MC
            </span>
          </div>
          <span className="shrink-0 text-[11px] text-white/45">
            {submitting
              ? "Signing…"
              : quote?.singleSignatureLikely === false
                ? "Up to 2 txs"
                : "To sign"}
          </span>
        </div>
        )}

        {err ? (
          <p className="mt-3 rounded-lg bg-red-500/10 px-3 py-2 text-[11px] text-red-300">
            {err}
          </p>
        ) : null}

        {/* Primary CTA */}
        <button
          type="button"
          disabled={submitting}
          onClick={() => {
            if (keeperCloses) {
              onAddMargin?.();
              onClose();
              return;
            }
            void handleConfirm();
          }}
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-[#f4f4f5] py-3 text-[14px] font-semibold text-[#0a0a0a] transition-[filter] hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? (
            <>
              <Loader2 size={15} className="animate-spin" />
              Confirming in wallet…
            </>
          ) : keeperCloses ? (
            "Add margin"
          ) : (
            isBorrow ? "Repay & Return Tokens" : "Confirm in wallet"
          )}
        </button>
      </div>
    </div>,
    document.body
  );
}
