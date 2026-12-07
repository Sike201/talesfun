"use client";

import { useState, useRef, useEffect, type ReactNode } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { ArrowDownUp } from "lucide-react";
import { Token } from "@/types";
import { cn, formatUSD, formatSolPerTokenPrice, formatTokenPriceUsd, solscanTxUrl } from "@/lib/utils";
import { FieldHint, LabelWithHint } from "@/components/ui/FieldHint";
import toast from "react-hot-toast";
import type { OmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import {
  sendOmnipairSwapTx,
  omnipairMaxBuySolUi,
  quoteOmnipairSwapUi,
} from "@/lib/omnipairSwap";
import { sendOmnipairAddLiquidityTx } from "@/lib/omnipairLiquidity";
import {
  fetchOmnipairUserPosition,
  sendOmnipairClosePositionTx,
  type OmnipairUserPositionView,
} from "@/lib/omnipairLending";
import {
  quoteDuskCloseFromPosition,
  sendDuskAddToLeverageTx,
  sendDuskCloseBorrowTx,
  sendDuskCloseLeverageTx,
  sendDuskOpenLeverageTx,
} from "@/lib/duskMarket";
import { maxDuskSellRaw } from "@/lib/duskSellLimit";
import { PublicKey } from "@solana/web3.js";
import { executableTradePnlUsd } from "@/lib/positionMetrics";
import { NATIVE_MINT } from "@solana/spl-token";
import { useWalletBalances } from "@/hooks/useWalletBalances";
import { persistLaunchpadTrade } from "@/lib/persistLaunchpadTrade";
import { formatCompactMcap } from "@/components/token/ClosePositionModal";
import { sendBondingSwapTx } from "@/lib/bondingSwap";
import { hasRealOmnipairPoolOnChain } from "@/lib/program";
import { useProgram } from "@/hooks/useProgram";
import {
  maxBondingSellRaw,
  quoteBondingBuy,
  quoteBondingSellSolUi,
} from "@/lib/bondingCurveQuote";
import {
  normalizeDecimalInput,
  parseDecimalInput,
  rawToUiString,
  uiToRaw,
} from "@/lib/tokenUnits";
import { BN } from "@coral-xyz/anchor";

/** Wallet slice the bonding vault can actually pay SOL for. */
function bondingCurveMaxSell(token: Token, balanceRaw: bigint): bigint {
  if (
    !token.chainVirtualSolLamports ||
    !token.chainVirtualTokenReserveRaw ||
    token.chainRealSolReserveLamports == null
  ) {
    return balanceRaw;
  }
  try {
    return BigInt(
      maxBondingSellRaw({
        virtualSol: new BN(token.chainVirtualSolLamports),
        virtualToken: new BN(token.chainVirtualTokenReserveRaw),
        realSol: new BN(token.chainRealSolReserveLamports),
        balanceRaw: new BN(balanceRaw.toString()),
      }).toString()
    );
  } catch {
    return balanceRaw;
  }
}
import { useSolUsd } from "@/hooks/useSolUsd";
import {
  clampLeverage,
  estimateLiquidationPriceUsd,
  leverageReferenceDepthSol,
  MIN_LEVERAGE,
  poolMaxMarginUi,
  poolSafeCf,
  sizeBasedMaintenanceMargin,
  marginToExitLiquidation,
} from "@/lib/poolMaxLeverage";
import {
  estimateLongOpenFlows,
  estimateShortOpenFlows,
  maxLeverageFromBorrowHeadroom,
} from "@/lib/leverageSizePreview";
import {
  dismissOpenPosition,
  listOpenPositions,
  markPositionValueUsd,
  upsertOpenPosition,
} from "@/lib/openPositions";
import { PLATFORM_FEE_PCT_LABEL } from "@/lib/platformFee";
import {
  OmnipairLongIcon,
  OmnipairShortIcon,
  OmnipairSideCoin,
} from "@/components/ui/OmnipairSideIcons";
type Mode = "swap" | "leverage";

/** Mode icons scraped from beta.omnipair.fi trade tabs (Leverage / Swap). */
function OmnipairTabIcon({ mode }: { mode: Mode }) {
  const src =
    mode === "leverage"
      ? "/icons/omnipair/tab-leverage.svg"
      : "/icons/omnipair/tab-swap.svg";
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      width={14}
      height={14}
      className="h-3.5 w-3.5 shrink-0 opacity-90 [filter:invert(1)]"
    />
  );
}

function isLikelyBenignWalletOrRpcNoise(e: unknown): boolean {
  const m = (e instanceof Error ? e.message : String(e)).toLowerCase();
  return (
    (m.includes("ws") && m.includes("undefined")) ||
    (m.includes("websocket") && m.includes("undefined"))
  );
}

/** Omnipair-style Long/Short or Buy/Sell pair */
function TalesSegmentToggle<T extends string>({
  options,
  value,
  onChange,
  disabled,
}: {
  options: [
    { id: T; label: string; icon?: ReactNode },
    { id: T; label: string; icon?: ReactNode },
  ];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-white/[0.08] bg-white/[0.06]">
      {options.map(opt => {
        const active = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            disabled={disabled}
            onClick={() => onChange(opt.id)}
            className={cn(
              "inline-flex items-center justify-center gap-2 px-2 py-2.5 text-sm font-semibold transition-colors disabled:opacity-50",
              active
                ? "bg-white/[0.08] text-white"
                : "bg-[#0c0c0c] text-white/40 hover:text-white/60"
            )}
          >
            {opt.icon ? (
              <span
                aria-hidden
                className="grid size-7 shrink-0 place-items-center"
              >
                {opt.icon}
              </span>
            ) : null}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** Separate Long / Short buttons — slightly smaller than the old tickets. */
function TalesSideTickets({
  value,
  onChange,
  disabled,
}: {
  value: "long" | "short";
  onChange: (v: "long" | "short") => void;
  disabled?: boolean;
}) {
  const sides = [
    {
      id: "long" as const,
      label: "Long",
      Icon: OmnipairLongIcon,
      active:
        "border-emerald-400/35 bg-gradient-to-b from-emerald-500/[0.2] to-emerald-500/[0.07] text-emerald-300",
      idle: "border-white/[0.07] bg-white/[0.03] text-white/45 hover:border-emerald-400/20 hover:bg-emerald-500/[0.06] hover:text-emerald-300/80",
      coinActive: "bg-emerald-400 text-black",
      coinIdle: "bg-white/[0.06] text-white/45",
    },
    {
      id: "short" as const,
      label: "Short",
      Icon: OmnipairShortIcon,
      active:
        "border-red-400/35 bg-gradient-to-b from-red-500/[0.2] to-red-500/[0.07] text-red-300",
      idle: "border-white/[0.07] bg-white/[0.03] text-white/45 hover:border-red-400/20 hover:bg-red-500/[0.06] hover:text-red-300/80",
      coinActive: "bg-red-400 text-black",
      coinIdle: "bg-white/[0.06] text-white/45",
    },
  ];

  return (
    <div role="group" aria-label="Side" className="grid grid-cols-2 gap-2">
      {sides.map(side => {
        const active = value === side.id;
        return (
          <button
            key={side.id}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onChange(side.id)}
            className={cn(
              "group relative flex h-9 items-center justify-center gap-2 overflow-hidden rounded-xl border px-2.5 text-[13px] font-semibold tracking-tight transition-colors duration-150",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/25",
              "active:scale-[0.985] disabled:pointer-events-none disabled:opacity-45",
              active ? side.active : side.idle
            )}
          >
            <span
              aria-hidden
              className={cn(
                "grid size-5 shrink-0 place-items-center rounded-full transition-colors duration-150",
                active ? side.coinActive : side.coinIdle
              )}
            >
              <side.Icon className="size-3" />
            </span>
            {side.label}
          </button>
        );
      })}
    </div>
  );
}

function TalesTradeField({
  label,
  suffix,
  headerRight,
  children,
}: {
  label: string;
  suffix?: string;
  headerRight?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="border-b border-white/[0.06] px-0.5 py-3">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-white/40">{label}</span>
        <div className="flex items-center gap-2">
          {headerRight}
          {suffix ? (
            <span className="max-w-[90px] truncate text-[11px] font-medium text-white/55">
              {suffix}
            </span>
          ) : null}
        </div>
      </div>
      {children}
    </div>
  );
}

function TalesTradeDetailsRow({
  label,
  value,
  valueClassName,
}: {
  label: ReactNode;
  value: ReactNode;
  valueClassName?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-1">
      <span className="text-[11px] text-white/40">{label}</span>
      <span className={cn("text-[11px] tabular-nums text-white/75", valueClassName)}>
        {value}
      </span>
    </div>
  );
}

interface Props {
  token: Token;
  /** Omnipair reserve-implied spot (SOL per token); when set, swap estimates use this instead of bonding price. */
  spotPriceSol?: number | null;
  /** When set with a positive spot, swap executes real Omnipair `swap` (WSOL ↔ token). */
  omnipairPoolSnapshot?: OmnipairPoolSnapshot | null;
  /**
   * Graduated market with a linked pool still resolving spot — show loading
   * chrome instead of a false "Bonding curve" flash.
   */
  poolResolving?: boolean;
  /** Open leverage tab (e.g. from home Long/Short links). */
  initialMode?: Mode;
  initialLeverageDirection?: "long" | "short";
  /** Restrict visible tabs (bonding markets: `["swap"]` only). */
  modes?: Mode[];
}

/* ── Slippage popover ──────────────────────────────────────────────── */
function SlippageButton({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const commit = () => {
    const v = parseDecimalInput(draft);
    if (v > 0) onChange(String(v));
    setOpen(false);
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => { setDraft(value); setOpen(o => !o); }}
        className="rounded-full bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-white/50 transition-colors hover:bg-white/10 hover:text-white/75"
      >
        Max slippage · {value}%
      </button>

      {open && (
        <div className="absolute right-0 top-8 z-20 w-60 rounded-xl border border-white/10 bg-zinc-900 p-4 shadow-xl">
          <p className="mb-1 text-sm font-semibold text-white">Max slippage (%)</p>
          <p className="mb-3 text-xs leading-relaxed text-white/45">
            Max slippage you are willing to accept when placing trades.
          </p>
          <input
            type="text"
            inputMode="decimal"
            value={draft}
            onChange={e => setDraft(normalizeDecimalInput(e.target.value))}
            onKeyDown={e => e.key === "Enter" && commit()}
            autoFocus
            className="mb-3 w-full rounded-lg bg-white/[0.06] px-3 py-2 text-sm font-medium text-white focus:outline-none"
          />
          <button
            type="button"
            onClick={commit}
            className="w-full rounded-full bg-[#f4f4f5] py-2 text-sm font-semibold text-[#0a0a0a] transition-[filter] hover:brightness-105"
          >
            Done
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Shared pool-capped range control (same chrome as Borrow LTV).
 * Used for leverage (×) and borrow LTV (%).
 */
function TalesPoolRangeSlider({
  label,
  labelHint,
  value,
  min,
  max,
  step = 0.1,
  formatValue,
  footerLeft,
  footerCenter,
  footerRight,
  onChange,
  ariaLabel,
}: {
  label: ReactNode;
  labelHint?: ReactNode;
  value: number;
  min: number;
  max: number;
  step?: number;
  formatValue: (v: number) => string;
  footerLeft: ReactNode;
  footerCenter: ReactNode;
  footerRight: ReactNode;
  onChange: (v: number) => void;
  ariaLabel: string;
}) {
  const hi = Math.max(min + step, max);
  const clamped = Math.min(Math.max(value, min), hi);
  const fill = Math.min(100, ((clamped - min) / (hi - min)) * 100);
  const nearMax = clamped >= hi * 0.85;
  const maxAttr = Number(hi.toFixed(Math.max(1, String(step).split(".")[1]?.length ?? 1)));

  return (
    <div className="space-y-2.5 px-0.5 pt-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium text-white/45">
          {labelHint ? (
            <LabelWithHint hint={labelHint}>{label}</LabelWithHint>
          ) : (
            label
          )}
        </span>
        <span className="text-sm font-semibold tabular-nums text-white">
          {formatValue(clamped)}
        </span>
      </div>

      <div className="relative h-8 touch-none select-none">
        <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-white/10">
          <div
            className={cn(
              "h-full rounded-full will-change-[width]",
              nearMax ? "bg-amber-400/90" : "bg-emerald-400/90"
            )}
            style={{ width: `${fill}%` }}
          />
        </div>
        <input
          type="range"
          min={min}
          max={maxAttr}
          step={step}
          value={clamped}
          onInput={e => onChange(parseFloat((e.target as HTMLInputElement).value))}
          onChange={e => onChange(parseFloat(e.target.value))}
          className={cn(
            "absolute inset-0 z-10 w-full cursor-pointer appearance-none bg-transparent",
            "[&::-webkit-slider-runnable-track]:h-8 [&::-webkit-slider-runnable-track]:bg-transparent",
            "[&::-webkit-slider-thumb]:relative [&::-webkit-slider-thumb]:mt-[10px]",
            "[&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4",
            "[&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full",
            "[&::-webkit-slider-thumb]:border-0 [&::-webkit-slider-thumb]:bg-white",
            "[&::-webkit-slider-thumb]:shadow-[0_0_0_3px_rgba(0,0,0,0.35)]",
            "[&::-moz-range-track]:h-1.5 [&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-transparent",
            "[&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-moz-range-thumb]:rounded-full",
            "[&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-white"
          )}
          aria-label={ariaLabel}
        />
      </div>

      <div className="flex items-center justify-between gap-3 text-[10px] tabular-nums">
        <span className="text-white/35">{footerLeft}</span>
        <span className="min-w-0 flex-1 text-center text-white/50">{footerCenter}</span>
        <span className="text-white/70">{footerRight}</span>
      </div>
    </div>
  );
}

function LeverageRangeControl({
  value,
  onChange,
  maxLev,
  depthSol,
  positionNotionalSol,
}: {
  value: number;
  onChange: (v: number) => void;
  maxLev: number;
  depthSol: number;
  positionNotionalSol: number;
}) {
  const hi = Math.max(MIN_LEVERAGE + 0.05, maxLev);
  return (
    <TalesPoolRangeSlider
      label="Leverage"
      labelHint="Highest multiple this deposit can open. Recalculates when you change the SOL or token amount — a larger deposit clears a lower leverage."
      value={value}
      min={MIN_LEVERAGE}
      max={hi}
      step={0.05}
      formatValue={v => `${v.toFixed(1)}x`}
      ariaLabel="Leverage"
      onChange={onChange}
      footerLeft={`${MIN_LEVERAGE.toFixed(1)}x`}
          footerCenter={
        <span className="inline-flex items-center gap-1">
          Max that fits{" "}
          <span className="font-semibold text-white/80">{hi.toFixed(1)}x</span>
          {depthSol > 0 ? (
            <FieldHint
              text={`Highest leverage this deposit clears on the live curve (initial margin after swap impact). Moves as soon as the deposit changes. Depth ≈ ${depthSol.toFixed(2)} SOL.`}
            />
          ) : null}
        </span>
      }
      footerRight={
        <button
          type="button"
          className="font-semibold text-white/75 hover:text-white"
          onClick={() => onChange(hi)}
        >
          Max {hi.toFixed(1)}x
        </button>
      }
    />
  );
}

function curveFilled(token: Token): boolean {
  return (
    token.phase === "graduated" ||
    token.phase === "ready_to_graduate" ||
    (token.targetSOL > 0 && token.solRaised >= token.targetSOL - 1e-8)
  );
}

/* ── Root component ────────────────────────────────────────────────── */

export default function TradingInterface({
  token,
  spotPriceSol,
  omnipairPoolSnapshot,
  poolResolving = false,
  initialMode = "swap",
  initialLeverageDirection,
  modes,
}: Props) {
  const { connected } = useWallet();
  const allTabs: { id: Mode; label: string }[] = [
    { id: "swap", label: "Swap" },
    { id: "leverage", label: "Leverage" },
  ];
  // Graduated, but the curve SOL is still in the vault. Holders can sell back
  // until a pool is actually linked.
  const curveExit =
    curveFilled(token) && !hasRealOmnipairPoolOnChain(token);
  const tabs = (
    curveExit
      ? allTabs.filter(t => t.id === "swap")
      : modes && modes.length > 0
        ? allTabs.filter(t => modes.includes(t.id))
        : allTabs
  );
  const [mode, setMode] = useState<Mode>(() => {
    if (modes && modes.length > 0 && !modes.includes(initialMode)) {
      return modes[0]!;
    }
    return initialMode;
  });
  const usingPoolSpot =
    spotPriceSol != null && Number.isFinite(spotPriceSol) && spotPriceSol > 0;
  const omnipairSwapReady =
    usingPoolSpot &&
    omnipairPoolSnapshot != null &&
    omnipairPoolSnapshot.spotPriceSol > 0;
  // A linked market is already open. Waiting here made every refresh look
  // like graduation was still running. The swap form shows "Loading pool…"
  // only until the first snapshot (or the cached one) is on screen.

  return (
    <div className="rounded-2xl border border-white/[0.08] bg-[#0c0c0c]">
      <div className="flex gap-1 p-2">
        {tabs.map(t => (
          <button
            key={t.id}
            type="button"
            onClick={() => setMode(t.id)}
            className={cn(
              "inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-[12px] font-semibold tracking-wide transition-colors",
              mode === t.id
                ? t.id === "swap"
                  ? "bg-[#ff5a1f]/18 text-[#ff8a55] ring-1 ring-[#ff5a1f]/35"
                  : "bg-[#3b82f6]/18 text-[#93c5fd] ring-1 ring-[#3b82f6]/35"
                : "text-white/40 hover:bg-white/[0.04] hover:text-white/70"
            )}
          >
            <OmnipairTabIcon mode={t.id} />
            {t.label}
          </button>
        ))}
      </div>

      <div className="space-y-3 p-4">
        {mode === "swap" ? (
          <SwapPanel
            token={token}
            connected={connected}
            spotPriceSol={usingPoolSpot ? spotPriceSol! : null}
            omnipairPoolSnapshot={omnipairSwapReady ? omnipairPoolSnapshot! : null}
            poolResolving={poolResolving}
            sellOnly={curveExit}
          />
        ) : null}
        {mode === "leverage" ? (
          <LeveragePanel
            token={token}
            connected={connected}
            initialDirection={initialLeverageDirection}
            omnipairPoolSnapshot={omnipairSwapReady ? omnipairPoolSnapshot! : null}
            poolResolving={poolResolving}
          />
        ) : null}
      </div>
    </div>
  );
}

export function OmnipairLiquidityPanel({
  token,
  connected,
  omnipairPoolSnapshot,
}: {
  token: Token;
  connected: boolean;
  omnipairPoolSnapshot: OmnipairPoolSnapshot | null;
}) {
  const { connection } = useConnection();
  const walletAdapter = useWallet();
  const [solAmount, setSolAmount] = useState("");
  const [loading, setLoading] = useState(false);

  const handleAdd = async () => {
    if (!connected || !omnipairPoolSnapshot) return;
    const num = parseDecimalInput(solAmount);
    if (!(num > 0)) {
      toast.error("Enter SOL amount");
      return;
    }
    if (!walletAdapter.publicKey || !walletAdapter.signTransaction) {
      toast.error("Connect a signing wallet");
      return;
    }
    setLoading(true);
    try {
      const wallet = {
        publicKey: walletAdapter.publicKey,
        signTransaction: walletAdapter.signTransaction.bind(walletAdapter),
        signAllTransactions:
          walletAdapter.signAllTransactions?.bind(walletAdapter) ??
          (async <T,>(txs: T[]) => txs),
      };
      const sig = await sendOmnipairAddLiquidityTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: wallet as any,
        snapshot: omnipairPoolSnapshot,
        solUi: num,
        slippagePercent: 5,
      });
      toast.success(`LP added · ${sig.slice(0, 8)}…`);
      setSolAmount("");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Add LP failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-[11px] leading-relaxed text-white/50">
        Provide both sides of the pool (we quote the token leg from live reserves). You earn swap fees as an LP on Omnipair.
      </p>
      <TalesTradeField
        label="Deposit (SOL leg)"
        suffix={`+ ${token.ticker}`}
      >
        <input
          type="text"
          inputMode="decimal"
          value={solAmount}
          onChange={e => setSolAmount(normalizeDecimalInput(e.target.value))}
          placeholder="0.0"
          className="w-full bg-transparent text-2xl font-semibold tracking-tight text-white placeholder:text-white/20 focus:outline-none"
        />
      </TalesTradeField>
      {connected ? (
        <button
          type="button"
          disabled={loading || !omnipairPoolSnapshot || !solAmount}
          onClick={handleAdd}
          className="w-full rounded-full bg-[#f4f4f5] py-3 text-sm font-semibold text-[#0a0a0a] transition-[filter] hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {loading ? "Adding liquidity…" : "Add liquidity"}
        </button>
      ) : (
        <WalletMultiButton />
      )}
    </div>
  );
}

function formatSwapAmountInput(n: number, maxDecimals: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  const t = 10 ** maxDecimals;
  const floored = Math.floor(n * t) / t;
  return floored.toFixed(maxDecimals).replace(/\.?0+$/, "");
}

const SOL_TOKEN_ICON = "/icons/sol.svg?v=3";

function SwapTokenChip({
  symbol,
  iconUrl,
}: {
  symbol: string;
  iconUrl?: string | null;
}) {
  const isSol = symbol.toUpperCase() === "SOL";
  const resolvedIcon = iconUrl?.trim() || (isSol ? SOL_TOKEN_ICON : null);
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/10 bg-[#0a0a0a] py-1 pl-1 pr-2 text-[11px] font-semibold leading-none text-white">
      <span className="relative flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-full bg-white/10">
        {resolvedIcon ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={resolvedIcon}
            alt=""
            width={16}
            height={16}
            className={cn(
              "size-4",
              isSol ? "object-contain p-[1px]" : "object-cover"
            )}
          />
        ) : (
          <span className="text-[7px] font-bold text-white/50">
            {symbol.slice(0, 2).toUpperCase()}
          </span>
        )}
      </span>
      <span className="whitespace-nowrap" title={symbol}>
        {symbol}
      </span>
    </span>
  );
}

/* ─── Swap ───────────────────────────────────────────────────────── */

function SwapPanel({
  token,
  connected,
  spotPriceSol,
  omnipairPoolSnapshot,
  poolResolving = false,
  sellOnly = false,
}: {
  token: Token;
  connected: boolean;
  spotPriceSol: number | null;
  omnipairPoolSnapshot: OmnipairPoolSnapshot | null;
  poolResolving?: boolean;
  /** Curve finished, pool not linked. Sell back into the vault. Buys stay closed. */
  sellOnly?: boolean;
}) {
  const { connection } = useConnection();
  const walletAdapter = useWallet();
  const program = useProgram();
  const swapPendingRef = useRef(false);
  const {
    solBalanceLamports,
    tokenBalanceRaw,
    tokenDecimals,
    loading: walletBalLoading,
    refreshBalances,
  } = useWalletBalances(token.mint);
  const [side, setSide] = useState<"buy" | "sell">(sellOnly ? "sell" : "buy");
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState("8");
  const [loading, setLoading] = useState(false);
  const [flipTurns, setFlipTurns] = useState(0);

  useEffect(() => {
    if (!sellOnly || side === "sell") return;
    setSide("sell");
    setAmount("");
  }, [sellOnly, side]);

  const bondingMode = !omnipairPoolSnapshot && !poolResolving;
  const bondingQuoteReady =
    bondingMode &&
    !!token.chainVirtualSolLamports &&
    !!token.chainVirtualTokenReserveRaw &&
    !!token.chainRealTokenReserveRaw;

  const priceSol =
    spotPriceSol != null && spotPriceSol > 0 ? spotPriceSol : token.currentPrice;

  const num = parseDecimalInput(amount);
  const sellDecimals = Math.max(0, tokenDecimals || 9);
  let sellRaw = BigInt(0);
  if (side === "sell" && amount.trim()) {
    sellRaw = uiToRaw(amount, sellDecimals);
    try {
      const bal = BigInt(tokenBalanceRaw || "0");
      if (sellRaw > bal) sellRaw = bal;
      if (!omnipairPoolSnapshot) {
        const curveMax = bondingCurveMaxSell(token, bal);
        if (curveMax > BigInt(0) && sellRaw > curveMax) sellRaw = curveMax;
      }
    } catch {
      sellRaw = BigInt(0);
    }
  }

  const slipNum = Number.isFinite(parseFloat(slippage))
    ? Math.max(0, parseFloat(slippage))
    : 8;
  const omnipairQuote =
    omnipairPoolSnapshot && num > 0
      ? quoteOmnipairSwapUi({
          snapshot: omnipairPoolSnapshot,
          side,
          amountUi: num,
          slippagePercent: slipNum,
        })
      : null;

  let estimatedTokens = 0;
  let estimatedSol = 0;
  if (omnipairQuote) {
    if (side === "buy") estimatedTokens = omnipairQuote.expectedOutUi;
    else estimatedSol = omnipairQuote.expectedOutUi;
  } else if (bondingQuoteReady && num > 0) {
    if (side === "buy") {
      const q = quoteBondingBuy(
        num,
        token.chainVirtualSolLamports!,
        token.chainVirtualTokenReserveRaw!,
        token.chainRealTokenReserveRaw!
      );
      if (q) {
        estimatedTokens = Number(q.tokensOutCappedRaw.toString()) / 1e9;
      }
    } else if (token.chainRealSolReserveLamports != null && sellRaw > BigInt(0)) {
      const q = quoteBondingSellSolUi(
        new BN(sellRaw.toString()),
        token.chainVirtualSolLamports!,
        token.chainVirtualTokenReserveRaw!,
        token.chainRealSolReserveLamports
      );
      if (q) estimatedSol = Number(q.solOutRaw.toString()) / 1e9;
    }
  } else if (num > 0 && priceSol > 0) {
    if (side === "buy") estimatedTokens = Math.floor(num / priceSol);
    else estimatedSol = num * priceSol;
  }

  const displayTicker = token.ticker;
  const projectIcon = token.imageUrl?.trim() || null;

  const applyQuickPercent = (pct: number) => {
    if (side === "buy") {
      const maxSol =
        omnipairPoolSnapshot != null
          ? omnipairMaxBuySolUi(solBalanceLamports)
          : Math.max(0, Number(solBalanceLamports) / 1e9 - 0.01);
      const sol = (maxSol * pct) / 100;
      setAmount(formatSwapAmountInput(sol, 9));
    } else {
      const raw = BigInt(tokenBalanceRaw || "0");
      let slice = pct >= 100 ? raw : (raw * BigInt(pct)) / BigInt(100);
      if (omnipairPoolSnapshot) {
        const poolMax = maxDuskSellRaw(omnipairPoolSnapshot);
        if (poolMax > BigInt(0) && slice > poolMax) slice = poolMax;
      } else {
        const curveMax = bondingCurveMaxSell(token, raw);
        if (curveMax > BigInt(0) && slice > curveMax) slice = curveMax;
      }
      setAmount(rawToUiString(slice, Math.max(0, tokenDecimals || 9)));
    }
  };

  const handleTrade = async () => {
    if (!connected || !amount || swapPendingRef.current) return;
    const curveFull =
      token.phase !== "bonding" ||
      (token.targetSOL > 0 && token.solRaised >= token.targetSOL - 1e-8);
    if (sellOnly && side === "buy") {
      toast.error("Buys wait until the pool is open. You can sell back into the curve.");
      return;
    }
    if (curveFull && !omnipairPoolSnapshot && !(sellOnly && side === "sell")) {
      toast.error("Something is happening. Swaps are paused while the market opens.");
      return;
    }
    swapPendingRef.current = true;
    setLoading(true);
    try {
      if (
        omnipairPoolSnapshot &&
        walletAdapter.publicKey &&
        walletAdapter.signTransaction
      ) {
        const slip = parseFloat(slippage);
        const anchorWallet = {
          publicKey: walletAdapter.publicKey,
          signTransaction: walletAdapter.signTransaction.bind(walletAdapter),
          signAllTransactions:
            walletAdapter.signAllTransactions?.bind(walletAdapter) ??
            (async <T,>(txs: T[]) => {
              const out: T[] = [];
              for (const t of txs) {
                out.push(await walletAdapter.signTransaction!(t as never));
              }
              return out;
            }),
        } as AnchorWallet;
        if (side === "sell") {
          console.info("[omnipair:swap] SELL: UI swap request", {
            amountUi: num,
            mint: token.mint,
          });
        }
        if (side === "sell" && sellRaw <= BigInt(0)) {
          throw new Error("Enter a token amount");
        }
        let sellAmountRaw = side === "sell" ? sellRaw : BigInt(0);
        if (side === "sell") {
          const poolMax = maxDuskSellRaw(omnipairPoolSnapshot);
          if (poolMax > BigInt(0) && sellAmountRaw > poolMax) {
            sellAmountRaw = poolMax;
          }
        }
        const { signature, fill, capped } = await sendOmnipairSwapTx({
          connection,
          wallet: anchorWallet,
          snapshot: omnipairPoolSnapshot,
          side,
          amountUi: num,
          amountRaw: side === "sell" ? sellAmountRaw.toString() : undefined,
          slippagePercent: Number.isFinite(slip) ? slip : 5,
        });
        toast.success(
          capped
            ? `Sold the most ${token.ticker} the pool can take right now`
            : `${side === "buy" ? "Bought" : "Sold"} ${token.ticker}`
        );
        void persistLaunchpadTrade({
          mint: token.mint,
          signature,
          side,
          sol_amount_raw: fill.sol_amount_raw,
          token_amount_raw: fill.token_amount_raw,
          timestamp: fill.timestamp,
          wallet: walletAdapter.publicKey.toBase58(),
          price_sol: fill.price_sol,
          source: "omnipair",
        });
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("tales:trade-complete", {
              detail: {
                mint: token.mint,
                timestamp: fill.timestamp,
                price_sol: fill.price_sol,
                sol_amount_raw: fill.sol_amount_raw,
                token_amount_raw: fill.token_amount_raw,
                side,
                source: "omnipair" as const,
              },
            })
          );
        }
        void refreshBalances({ quiet: true });
        console.info("[omnipair:swap] done", { signature, side });
      } else if (program && walletAdapter.publicKey) {
        if (side === "sell" && sellRaw <= BigInt(0)) {
          throw new Error("Enter a token amount");
        }
        const fill = await sendBondingSwapTx({
          program,
          mint: token.mint,
          user: walletAdapter.publicKey,
          side,
          amountUi: num,
          tokenAmountRaw: side === "sell" ? sellRaw.toString() : undefined,
        });
        toast.success(
          fill.capped
            ? `Sold the most ${token.ticker} the curve can pay for right now`
            : `${side === "buy" ? "Bought" : "Sold"} ${token.ticker}`
        );
        void persistLaunchpadTrade({
          mint: token.mint,
          signature: fill.signature,
          side: fill.side,
          sol_amount_raw: fill.sol_amount_raw,
          token_amount_raw: fill.token_amount_raw,
          timestamp: fill.timestamp,
          wallet: walletAdapter.publicKey.toBase58(),
          price_sol: fill.price_sol,
          source: "bonding",
        });
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("tales:trade-complete", {
              detail: {
                mint: token.mint,
                timestamp: fill.timestamp,
                price_sol: fill.price_sol,
                sol_amount_raw: fill.sol_amount_raw,
                token_amount_raw: fill.token_amount_raw,
                side,
                source: "bonding" as const,
              },
            })
          );
        }
        void refreshBalances({ quiet: true });
      } else {
        toast.error("Connect your wallet to trade");
        return;
      }
      setAmount("");
    } catch (e) {
      console.error("[swap] failed", e);
      if (isLikelyBenignWalletOrRpcNoise(e)) {
        console.warn("[swap] benign-looking RPC/wallet noise — check balances / explorer", e);
        toast(
          "Swap may have completed; if balances changed, refresh the page. (RPC/wallet message was ignored.)",
          { icon: "ℹ️", duration: 5000 }
        );
      } else {
        toast.error(e instanceof Error ? e.message : "Swap failed");
      }
    } finally {
      swapPendingRef.current = false;
      setLoading(false);
    }
  };

  const spendableSol =
    omnipairPoolSnapshot != null
      ? omnipairMaxBuySolUi(solBalanceLamports)
      : Math.max(0, Number(solBalanceLamports) / 1e9 - 0.01);
  const tokenBalUi = Number(tokenBalanceRaw || "0") / 10 ** tokenDecimals;
  const sellToken = side === "buy" ? "SOL" : displayTicker;
  const receiveToken = side === "buy" ? displayTicker : "SOL";
  const sellBalLabel = walletBalLoading
    ? "…"
    : side === "buy"
      ? `${spendableSol.toFixed(4)} SOL`
      : `${tokenBalUi.toLocaleString(undefined, { maximumFractionDigits: 4 })} ${displayTicker}`;
  const receiveEstimate =
    num > 0
      ? side === "buy"
        ? `~${estimatedTokens.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
        : `~${estimatedSol.toFixed(6)}`
      : "0";
  const minReceivedLabel =
    omnipairQuote && omnipairQuote.minOutUi > 0
      ? side === "sell"
        ? `${omnipairQuote.minOutUi.toFixed(6)} SOL`
        : `${omnipairQuote.minOutUi.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${displayTicker}`
      : "—";
  const rateLabel =
    priceSol > 0
      ? side === "buy"
        ? `1 ${displayTicker} ≈ ${formatSolPerTokenPrice(priceSol)}`
        : `1 SOL ≈ ${(1 / priceSol).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${displayTicker}`
      : "—";

  const flipSide = () => {
    if (sellOnly) return;
    setFlipTurns(n => n + 1);
    setSide(s => (s === "buy" ? "sell" : "buy"));
    setAmount("");
  };

  const sellIcon = side === "buy" ? SOL_TOKEN_ICON : projectIcon;
  const receiveIcon = side === "buy" ? projectIcon : SOL_TOKEN_ICON;

  const curveReserveLamports = token.chainRealSolReserveLamports;
  const curveDrained =
    sellOnly &&
    curveReserveLamports != null &&
    BigInt(curveReserveLamports) === BigInt(0);
  if (curveDrained) {
    return (
      <p className="px-1 text-[12px] leading-relaxed text-white/55">
        The curve SOL already left this vault to open the market. The pool is
        not open yet, so a sell here pays nothing.
      </p>
    );
  }

  return (
    <div className="space-y-2.5">
      {sellOnly ? (
        <p className="px-1 text-[12px] leading-relaxed text-white/45">
          The pool is not open yet. This sells your tokens back into the curve.
        </p>
      ) : null}
      <div className="flex flex-col">
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-white/45">You sell</span>
            <div className="flex items-center gap-2">
              <span className="text-[10px] tabular-nums text-white/35">
                {sellBalLabel}
              </span>
              <button
                type="button"
                disabled={loading || (omnipairPoolSnapshot != null && walletBalLoading)}
                onClick={() => applyQuickPercent(100)}
                className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold text-white/55 hover:text-white disabled:opacity-40"
              >
                Max
              </button>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              inputMode="decimal"
              enterKeyHint="done"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              value={amount}
              onChange={e => setAmount(normalizeDecimalInput(e.target.value))}
              placeholder="0"
              aria-label="You sell"
              className="min-w-0 flex-1 bg-transparent text-[22px] font-semibold tracking-tight text-white placeholder:text-white/20 focus:outline-none"
            />
            <SwapTokenChip symbol={sellToken} iconUrl={sellIcon} />
          </div>
          <div className="mt-1.5 flex gap-1">
            {([25, 50, 100] as const).map(pct => (
              <button
                key={pct}
                type="button"
                disabled={loading || (omnipairPoolSnapshot != null && walletBalLoading)}
                onClick={() => applyQuickPercent(pct)}
                className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-white/40 transition-colors hover:bg-white/[0.06] hover:text-white/75 disabled:pointer-events-none disabled:opacity-40"
              >
                {pct}%
              </button>
            ))}
          </div>
        </div>

        {/* Flip sits in the gap — not stacked over field content */}
        <div className="relative z-10 -my-2.5 flex justify-center">
          <button
            type="button"
            aria-label={`Flip tokens: sell ${receiveToken}, receive ${sellToken}`}
            disabled={loading || sellOnly}
            onClick={flipSide}
            className="flex size-7 items-center justify-center rounded-full border border-white/12 bg-[#121212] text-white/65 ring-4 ring-[#0c0c0c] transition-colors hover:border-white/25 hover:text-white disabled:opacity-40"
          >
            <ArrowDownUp
              size={12}
              strokeWidth={2.25}
              className="transition-transform duration-300 ease-out"
              style={{ transform: `rotate(${flipTurns * 180}deg)` }}
            />
          </button>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-white/45">You receive</span>
            <span className="text-[10px] text-white/30">
              {omnipairPoolSnapshot
                ? "Omnipair spot"
                : poolResolving
                  ? "Loading pool…"
                  : "Bonding curve"}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span
              aria-label="You receive"
              className="min-w-0 flex-1 truncate text-[22px] font-semibold tracking-tight text-white/90"
            >
              {receiveEstimate}
            </span>
            <SwapTokenChip symbol={receiveToken} iconUrl={receiveIcon} />
          </div>
          {omnipairPoolSnapshot && num > 0 ? (
            <div className="mt-1 flex items-center justify-between gap-2 text-[10px] tabular-nums text-white/40">
              <span>
                Min received:{" "}
                <span className="text-white/75">{minReceivedLabel}</span>
              </span>
              {omnipairQuote?.exceedsSettlementLimit ? (
                <span className="text-amber-300">
                  Capped to pool depth
                </span>
              ) : omnipairQuote && omnipairQuote.priceImpactPct > 0.05 ? (
                <span
                  className={
                    omnipairQuote.priceImpactPct >= 10
                      ? "text-amber-300"
                      : "text-white/45"
                  }
                >
                  Impact {omnipairQuote.priceImpactPct.toFixed(2)}%
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="space-y-0 px-0.5 py-0.5">
        <div className="flex items-center justify-between gap-3 py-1">
          <span className="inline-flex items-center gap-1 text-[11px] text-white/40">
            Rate
            {omnipairPoolSnapshot ? (
              <FieldHint
                text={
                  <>
                    Pool fee 0.30% · Platform fee {PLATFORM_FEE_PCT_LABEL}
                  </>
                }
              />
            ) : (
              <FieldHint text="Curve fee 1.00% — stays in the bonding vault as liquidity." />
            )}
          </span>
          <span className="text-[11px] tabular-nums text-white/75">{rateLabel}</span>
        </div>
        <div className="flex items-center justify-between gap-3 py-1">
          <span className="text-[11px] text-white/40">Max slippage</span>
          <SlippageButton value={slippage} onChange={setSlippage} />
        </div>
      </div>

      {connected ? (
        <button
          type="button"
          onClick={handleTrade}
          disabled={loading || !amount || walletBalLoading || poolResolving}
          aria-busy={loading}
          className="w-full rounded-xl bg-[#ff5a1f] py-3 text-sm font-semibold text-white transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {loading
            ? "Swapping…"
            : poolResolving
              ? "Loading pool…"
              : `Swap ${sellToken} → ${receiveToken}`}
        </button>
      ) : (
        <WalletMultiButton />
      )}
    </div>
  );
}

/* ─── Leverage ───────────────────────────────────────────────────── */

function formatLevSizeInput(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "";
  if (n >= 10_000) return Math.floor(n).toString();
  if (n >= 100) return n.toFixed(2).replace(/\.?0+$/, "");
  return n.toFixed(4).replace(/\.?0+$/, "");
}

function formatClearSol(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "—";
  if (n >= 1) return n.toFixed(4);
  const digits = Math.min(6, Math.max(4, Math.ceil(-Math.log10(n)) + 2));
  return n.toFixed(digits);
}

function LeveragePanel({
  token,
  connected,
  initialDirection,
  omnipairPoolSnapshot,
  poolResolving = false,
}: {
  token: Token;
  connected: boolean;
  initialDirection?: "long" | "short";
  omnipairPoolSnapshot: OmnipairPoolSnapshot | null;
  poolResolving?: boolean;
}) {
  const { connection } = useConnection();
  const walletAdapter = useWallet();
  const { solUsd } = useSolUsd();
  const [direction, setDirection] = useState<"long" | "short">(
    initialDirection ?? "long"
  );
  /**
   * Margin / deposit input (borrow-style):
   * Long = SOL you put in; Short = TOKEN you put in.
   * Position size is derived from margin × leverage.
   */
  const [margin, setMargin] = useState("");
  /** When true, margin field tracks Max as leverage / pool caps change. */
  const maxPinnedRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [onChainPos, setOnChainPos] = useState<OmnipairUserPositionView | null>(
    null
  );
  const [hasActiveLoan, setHasActiveLoan] = useState(false);
  /** Open = size a new/add trade; Close = market-close the open position. */
  const [orderAction, setOrderAction] = useState<"open" | "close">("open");
  /** Close receipt (Omnipair-style "You receive"). */
  const [closeReceipt, setCloseReceipt] = useState<{
    direction: "long" | "short";
    leverage: number;
    sizeLabel: string;
    receivedUi: number;
    receivedSymbol: string;
    realizedUsd: number;
    markSol: number;
    /** All close txs (Omnipair unwind is often 2 signatures). */
    signatures: string[];
  } | null>(null);
  /** Last opened long/short — leverage stays fixed; mark moves position value only. */
  const [openPos, setOpenPos] = useState<{
    id: string;
    direction: "long" | "short";
    leverage: number;
    /** Long: SOL margin. Short: TOKEN margin. */
    marginUi: number;
    /** Token size at open (for receipt). */
    sizeTokenUi?: number;
    entrySpotSol: number;
    entrySolUsd: number;
  } | null>(null);
  const {
    solBalanceLamports,
    tokenBalanceRaw,
    tokenDecimals,
  } = useWalletBalances(connected ? token.mint : undefined);

  const reserveSol = omnipairPoolSnapshot
    ? Number(
        omnipairPoolSnapshot.virtualReserveSolRaw ??
          omnipairPoolSnapshot.reserveSolRaw
      ) / 1e9
    : 0;
  const cashReserveSol = omnipairPoolSnapshot
    ? Number(
        omnipairPoolSnapshot.cashReserveSolRaw ??
          omnipairPoolSnapshot.reserveSolRaw
      ) / 1e9
    : 0;
  const borrowedSideUtil =
    direction === "long"
      ? (omnipairPoolSnapshot?.utilizationSol ?? 0)
      : (omnipairPoolSnapshot?.utilizationProject ?? 0);
  const marginNum = parseDecimalInput(margin);
  const spot =
    omnipairPoolSnapshot?.spotPriceSol && omnipairPoolSnapshot.spotPriceSol > 0
      ? omnipairPoolSnapshot.spotPriceSol
      : token.currentPrice;
  const usd = solUsd ?? 140;
  const currentPriceUSD = spot * usd;
  // V2 max: solve IM(c≈m·L) ∩ cash ∩ (V1) recursive CF. Tiny → higher max.
  const referenceDepthSol = leverageReferenceDepthSol({
    reserveSol,
    cashReserveSol,
    utilization: borrowedSideUtil,
  });
  const poolProtocol = omnipairPoolSnapshot?.protocol ?? "v1";
  // Empty margin: show a tiny-probe max (docs: small m → high L) so the slider
  // is honest; never default to a hard 10× that snaps after the user types.
  const probeTokenCashUi = omnipairPoolSnapshot
    ? Number(
        omnipairPoolSnapshot.cashReserveProjectRaw ??
          omnipairPoolSnapshot.reserveProjectRaw
      ) /
      10 ** Math.max(0, omnipairPoolSnapshot.projectTokenDecimals || 6)
    : 0;
  const maxLevRaw =
    omnipairPoolSnapshot
      ? maxLeverageFromBorrowHeadroom({
          direction,
          marginUi:
            marginNum > 0
              ? marginNum
              : direction === "long"
                ? Math.min(0.01, Math.max(0.001, cashReserveSol * 0.02 || 0.01))
                : Math.max(1, probeTokenCashUi * 0.02 || 1),
          snapshot: omnipairPoolSnapshot,
          protocol: poolProtocol,
        })
      : 1;
  // This is the multiple the deposit can actually open (round-trip IM).
  // Submit it unchanged — a second haircut made the thumb lie again.
  const maxLevRawClamped = clampLeverage(maxLevRaw, maxLevRaw);
  const [stableMax, setStableMax] = useState(maxLevRawClamped);
  const marginKeyRef = useRef(`${direction}|${marginNum}`);
  useEffect(() => {
    const key = `${direction}|${marginNum}`;
    const marginChanged = marginKeyRef.current !== key;
    marginKeyRef.current = key;
    setStableMax(prev => {
      if (marginChanged) return maxLevRawClamped;
      if (Math.abs(maxLevRawClamped - prev) < 0.15) return prev;
      return maxLevRawClamped;
    });
  }, [maxLevRawClamped, direction, marginNum]);
  // Pool polls every 2s. A 0.1 wobble was snapping the thumb off 2.6×.
  const maxLev = stableMax;
  const [leverage, setLeverage] = useState(() =>
    clampLeverage(Math.min(3, maxLev), maxLev)
  );
  const lockedLev = clampLeverage(leverage, maxLev);
  /**
   * Borrow-style sizing: user enters deposit (SOL long / TOKEN short).
   * Size grows with leverage until borrow cash runs out.
   */
  const marginRequiredSol = direction === "long" ? Math.max(0, marginNum) : 0;
  const marginRequiredToken =
    direction === "short" ? Math.max(0, marginNum) : 0;
  const marginRequired =
    direction === "long" ? marginRequiredSol : marginRequiredToken;
  const longFlows =
    direction === "long" &&
    marginRequiredSol > 0 &&
    lockedLev > 0 &&
    omnipairPoolSnapshot
      ? estimateLongOpenFlows({
          snapshot: omnipairPoolSnapshot,
          marginSol: marginRequiredSol,
          leverage: lockedLev,
          protocol: poolProtocol,
        })
      : null;
  const shortFlows =
    direction === "short" &&
    marginRequiredToken > 0 &&
    lockedLev > 0 &&
    omnipairPoolSnapshot
      ? estimateShortOpenFlows({
          snapshot: omnipairPoolSnapshot,
          marginTokenUi: marginRequiredToken,
          leverage: lockedLev,
          protocol: poolProtocol,
        })
      : null;
  const sizeNum =
    marginRequired > 0 && lockedLev > 0
      ? direction === "long"
        ? longFlows && longFlows.positionTokenUi > 0
          ? longFlows.positionTokenUi
          : spot > 0
            ? (marginRequiredSol * lockedLev) / spot
            : 0
        : shortFlows && shortFlows.positionTokenUi > 0
          ? shortFlows.positionTokenUi
          : marginRequiredToken * lockedLev
      : 0;
  const notionalToken = sizeNum > 0 ? sizeNum : 0;
  const previewPosValueUsd =
    notionalToken > 0
      ? direction === "long" && longFlows
        ? longFlows.spendSol * usd
        : direction === "short" && shortFlows && shortFlows.collateralSolUi > 0
          ? shortFlows.collateralSolUi * usd
          : notionalToken * currentPriceUSD
      : 0;
  const hasSize = sizeNum > 0;
  const marginValueUsd =
    direction === "long"
      ? marginRequiredSol * usd
      : marginRequiredToken * spot * usd;
  const marginSolForIm =
    direction === "long"
      ? marginRequiredSol
      : marginRequiredToken * Math.max(spot, 0);
  const positionNotionalSol = marginSolForIm * Math.max(lockedLev, 1);
  const mmForLiq = sizeBasedMaintenanceMargin({
    positionNotionalSol,
    referenceDepthSol,
  });
  const liqPrice = estimateLiquidationPriceUsd({
    direction,
    entryPriceUsd: currentPriceUSD,
    leverage: lockedLev,
    maintenanceMargin: mmForLiq,
    marginSol: marginSolForIm,
    referenceDepthSol,
  });

  // Dusk leverage is an isolated PDA — never mark it with the V1 shared user
  // position (that account is public-borrow only and can include a separate loan).
  const duskIsolated = poolProtocol === "dusk";
  const openMark = openPos
    ? duskIsolated && omnipairPoolSnapshot
      ? (() => {
          const q = quoteDuskCloseFromPosition({
            direction: openPos.direction,
            leverage: openPos.leverage,
            marginUi: openPos.marginUi,
            entrySpotSol: openPos.entrySpotSol,
            snapshot: omnipairPoolSnapshot,
            solUsd: usd,
            totalSupply: token.totalSupply || 1_000_000_000,
            markSpotSol: spot,
          });
          const markUsd =
            q.receiveSymbol === "SOL"
              ? q.receiveUi * usd
              : q.receiveUi * spot * usd;
          const entryUsd =
            openPos.direction === "long"
              ? openPos.marginUi * usd
              : openPos.marginUi * spot * usd;
          return {
            entryUsd,
            markUsd,
            pnlUsd: q.realizedPnlUsd,
            pnlPct: entryUsd > 0 ? (q.realizedPnlUsd / entryUsd) * 100 : 0,
            exitImpactPct: q.priceImpactPct,
            receiveSol: q.receiveUi,
            isExecutable: true,
          };
        })()
      : executableTradePnlUsd({
          pos: openPos,
          onChain: duskIsolated ? null : onChainPos,
          snapshot: omnipairPoolSnapshot,
          spotSol: spot,
          solUsd: usd,
          totalSupply: token.totalSupply || 1_000_000_000,
        })
    : {
        entryUsd: 0,
        markUsd: 0,
        pnlUsd: 0,
        pnlPct: 0,
        exitImpactPct: 0,
        receiveSol: 0,
        isExecutable: false,
      };
  const openPnl = openMark.pnlUsd;

  // Raw balances only — never parse locale strings ("194,659" → 194).
  const walletSol = solBalanceLamports / 1e9;
  const walletTokens =
    Number(tokenBalanceRaw || "0") / 10 ** Math.max(0, tokenDecimals || 6);
  const reserveProjectUi = omnipairPoolSnapshot
    ? Number(
        omnipairPoolSnapshot.virtualReserveProjectRaw ??
          omnipairPoolSnapshot.reserveProjectRaw
      ) /
      10 ** Math.max(0, omnipairPoolSnapshot.projectTokenDecimals || 6)
    : 0;
  const cashReserveProjectUi = omnipairPoolSnapshot
    ? Number(
        omnipairPoolSnapshot.cashReserveProjectRaw ??
          omnipairPoolSnapshot.reserveProjectRaw
      ) /
      10 ** Math.max(0, omnipairPoolSnapshot.projectTokenDecimals || 6)
    : 0;

  // Omnipair docs: Max always respects impact CF + borrow liquidity + reserves —
  // including at 1x (especially shorts: you can only borrow what's in the pool).
  const marginCap = poolMaxMarginUi({
    direction,
    leverage: lockedLev,
    spotSol: spot,
    reserveSol,
    reserveProjectUi,
    cashReserveSol,
    cashReserveProjectUi,
    utilization: borrowedSideUtil,
    fixedCfBps: omnipairPoolSnapshot?.fixedCfBps,
    walletTokens,
    walletSol,
    protocol: poolProtocol,
  });
  const maxMargin = marginCap.maxMargin;
  /**
   * maxMargin is debt-asset funding: SOL for long, TOKEN for short.
   * Size (TOKEN) = margin × leverage [/ spot for long].
   */
  const maxSize =
    maxMargin > 0 && lockedLev > 0
      ? direction === "long"
        ? spot > 0
          ? (maxMargin * lockedLev) / spot
          : 0
        : maxMargin * lockedLev
      : 0;
  const isOneX = marginCap.borrowFraction < 1e-8;
  const marginUnit = direction === "long" ? "SOL" : token.ticker;
  const hasOpen = openPos != null;
  const marginToClear = (() => {
    if (!hasOpen || !(spot > 0)) return null;
    if (openPos.direction !== direction) return null;
    if (openPos.direction !== "long" && openPos.direction !== "short") return null;
    const wallet = walletAdapter.publicKey?.toBase58();
    if (!wallet) return null;
    const stored = listOpenPositions(token.mint).find(
      p =>
        p.wallet === wallet &&
        (p.kind ?? "trade") === "trade" &&
        p.direction === openPos.direction
    );
    const dec = Math.max(0, omnipairPoolSnapshot?.projectTokenDecimals || 9);
    let collateralUi = 0;
    let debtUi = 0;
    if (stored?.collateralRaw && stored?.debtRaw) {
      try {
        const c = BigInt(stored.collateralRaw);
        const d = BigInt(stored.debtRaw);
        if (c > BigInt(0) && d > BigInt(0)) {
          if (openPos.direction === "long") {
            collateralUi = Number(c) / 10 ** dec;
            debtUi = Number(d) / 1e9;
          } else {
            collateralUi = Number(c) / 1e9;
            debtUi = Number(d) / 10 ** dec;
          }
        }
      } catch {
        collateralUi = 0;
        debtUi = 0;
      }
    }
    if (!(collateralUi > 0) || !(debtUi > 0)) {
      const m = openPos.marginUi;
      const lev = Math.max(openPos.leverage, 1);
      const entry = openPos.entrySpotSol;
      if (m > 0 && lev > 1 && entry > 0) {
        if (openPos.direction === "long") {
          debtUi = m * (lev - 1);
          collateralUi = (m * lev) / entry * 0.997;
        } else {
          debtUi = m * (lev - 1);
          collateralUi = m * lev * entry * 0.997;
        }
      }
    }
    const marginSol =
      openPos.direction === "long"
        ? openPos.marginUi
        : openPos.marginUi * Math.max(openPos.entrySpotSol, 0);
    const mm = sizeBasedMaintenanceMargin({
      positionNotionalSol: marginSol * Math.max(openPos.leverage, 1),
      referenceDepthSol,
    });
    return marginToExitLiquidation({
      direction: openPos.direction,
      collateralUi,
      debtUi,
      markSpotSol: spot,
      maintenanceMargin: mm,
    });
  })();

  const displayTicker = token.ticker;

  const syncOpenFromStorage = () => {
    if (!walletAdapter.publicKey) {
      setOpenPos(null);
      return;
    }
    const mine = listOpenPositions(token.mint).find(
      p =>
        p.wallet === walletAdapter.publicKey!.toBase58() &&
        (p.kind ?? "trade") === "trade"
    );
    if (mine) {
      setOpenPos({
        id: mine.id,
        direction: mine.direction,
        leverage: mine.leverage,
        marginUi: mine.marginUi,
        entrySpotSol: mine.entrySpotSol,
        entrySolUsd: mine.entrySolUsd,
      });
      setDirection(mine.direction);
    } else {
      setOpenPos(null);
      setOrderAction("open");
    }
  };

  /** Hydrate Close UI from on-chain position when localStorage is empty (reload / new device). */
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (
        !walletAdapter.publicKey ||
        !walletAdapter.signTransaction ||
        !omnipairPoolSnapshot
      ) {
        return;
      }
      const mine = listOpenPositions(token.mint).filter(
        p => p.wallet === walletAdapter.publicKey!.toBase58()
      );
      const local = mine.find(p => (p.kind ?? "trade") === "trade");
      const activeLoan = mine.some(p => p.kind === "loan");
      setHasActiveLoan(activeLoan);
      // Dusk: leverage + borrow are isolated PDAs. Skip V1 shared UserPosition
      // hydrate so a public borrow never synthesizes / pollutes the leverage UI.
      if (omnipairPoolSnapshot.protocol === "dusk") {
        setOnChainPos(null);
        return;
      }
      try {
        const wallet = {
          publicKey: walletAdapter.publicKey,
          signTransaction: walletAdapter.signTransaction.bind(walletAdapter),
          signAllTransactions: walletAdapter.signAllTransactions!.bind(
            walletAdapter
          ),
        } as AnchorWallet;
        const pos = await fetchOmnipairUserPosition({
          connection,
          wallet,
          snapshot: omnipairPoolSnapshot,
        });
        if (cancelled) return;
        setOnChainPos(pos);
        if (!pos || local || activeLoan) return;
        const projectIs0 = pos.token0.equals(omnipairPoolSnapshot.projectMint);
        const debtProject = projectIs0 ? pos.debt0Raw : pos.debt1Raw;
        const collSol = NATIVE_MINT.equals(pos.token0)
          ? pos.collateral0
          : pos.collateral1;
        // NEVER synthesize a leverage "long" from on-chain token-collateral + SOL-debt,
        // because Borrow loans share that exact on-chain shape and must stay in Borrow only.
        const hasShort = collSol > BigInt(0) && debtProject > BigInt(0);
        if (!hasShort) return;
        const dec = Math.max(0, omnipairPoolSnapshot.projectTokenDecimals || 6);
        const collSolUi = Number(collSol) / 1e9;
        const debtTok = Number(debtProject) / 10 ** dec;
        const marginUi = Math.max(0, collSolUi / Math.max(spot, 1e-18) - debtTok);
        const sizeTokenUi = Math.max(debtTok, collSolUi / Math.max(spot, 1e-18));
        const row = upsertOpenPosition({
          mint: token.mint,
          wallet: walletAdapter.publicKey.toBase58(),
          kind: "trade",
          direction: "short",
          leverage: 1,
          marginUi,
          entrySpotSol: spot,
          entrySolUsd: usd,
          signature: "onchain-hydrate",
        });
        if (cancelled) return;
        setOpenPos({
          id: row.id,
          direction: "short",
          leverage: 1,
          marginUi,
          sizeTokenUi,
          entrySpotSol: spot,
          entrySolUsd: usd,
        });
        setDirection("short");
      } catch {
        /* ignore hydrate errors */
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- hydrate when wallet/pool ready
  }, [
    token.mint,
    walletAdapter.publicKey,
    omnipairPoolSnapshot?.pair?.toBase58?.(),
  ]);

  // Keep selection inside pool max when depth / CF changes.
  useEffect(() => {
    setLeverage(prev => clampLeverage(prev, maxLev));
  }, [maxLev]);

  // When Max is pinned (or margin exceeds new Max), keep the field on pool Max margin.
  useEffect(() => {
    if (!Number.isFinite(maxMargin) || !(maxMargin > 0)) return;
    const n = parseDecimalInput(margin);
    const next = formatLevSizeInput(maxMargin);
    const eps = 1e-9;
    if (maxPinnedRef.current || (n > 0 && n > maxMargin + eps)) {
      if (margin !== next) setMargin(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sync when caps / lev move
  }, [maxMargin, direction, lockedLev, currentPriceUSD, usd]);

  useEffect(() => {
    const onFail = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ signature?: string; message?: string }>
      ).detail;
      const message =
        detail?.message || "The position transaction failed on-chain.";
      toast.error(message);
      if (!detail?.signature) return;
      const row = listOpenPositions(token.mint).find(
        (p) => p.signature === detail.signature
      );
      if (row) dismissOpenPosition(row.id);
    };
    window.addEventListener("tales:tx-failed", onFail);
    return () => window.removeEventListener("tales:tx-failed", onFail);
  }, [token.mint]);

  useEffect(() => {
    syncOpenFromStorage();
    const onChange = () => syncOpenFromStorage();
    window.addEventListener("tales:positions-changed", onChange);
    window.addEventListener("tales:trade-complete", onChange);
    return () => {
      window.removeEventListener("tales:positions-changed", onChange);
      window.removeEventListener("tales:trade-complete", onChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token.mint, walletAdapter.publicKey]);

  useEffect(() => {
    const onPrefill = (ev: Event) => {
      const detail = (ev as CustomEvent<{ amount?: number; direction?: "long" | "short" }>).detail;
      const amount = detail?.amount;
      if (!(amount != null && amount > 0) || !Number.isFinite(amount)) return;
      setDirection(detail.direction === "long" ? "long" : "short");
      setOrderAction("open");
      maxPinnedRef.current = false;
      setMargin(formatLevSizeInput(amount));
    };
    window.addEventListener("tales:prefill-margin", onPrefill);
    return () => window.removeEventListener("tales:prefill-margin", onPrefill);
  }, []);

  const anchorWallet = (): AnchorWallet | null => {
    if (!walletAdapter.publicKey || !walletAdapter.signTransaction) return null;
    return {
      publicKey: walletAdapter.publicKey,
      signTransaction: walletAdapter.signTransaction.bind(walletAdapter),
      signAllTransactions: walletAdapter.signAllTransactions!.bind(walletAdapter),
    } as AnchorWallet;
  };

  const handleOpen = async () => {
    if (!connected || !margin || !omnipairPoolSnapshot) {
      toast.error("Connect wallet and wait for the Omnipair pool");
      return;
    }
    if (!(marginRequired > 0) || !(sizeNum > 0)) {
      toast.error(
        direction === "long"
          ? "Enter how much SOL to deposit"
          : `Enter how much ${displayTicker} to deposit`
      );
      return;
    }
    if (direction === "long" && marginRequiredSol > walletSol + 1e-9) {
      toast.error(
        `Not enough SOL (need ${marginRequiredSol.toFixed(4)}, wallet has ${walletSol.toFixed(4)})`
      );
      return;
    }
    if (direction === "short" && marginRequiredToken > walletTokens + 1e-9) {
      toast.error(
        `Not enough ${displayTicker} (need ${formatNumberCompact(marginRequiredToken)}, wallet has ${formatNumberCompact(walletTokens)})`
      );
      return;
    }
    const overEps = 1e-9;
    if (Number.isFinite(maxMargin) && marginRequired > maxMargin + overEps) {
      toast.error(
        direction === "long"
          ? `Max deposit for this pool is ${maxMargin.toFixed(4)} SOL`
          : `Max deposit for this pool is ${formatNumberCompact(maxMargin)} ${displayTicker}`
      );
      return;
    }
    const wallet = anchorWallet();
    if (!wallet) {
      toast.error("Connect a signing wallet");
      return;
    }
    setLoading(true);
    try {
      const levUsed = clampLeverage(leverage, maxLev);
      const marginUi =
        direction === "long" ? marginRequiredSol : marginRequiredToken;
      const useDusk = omnipairPoolSnapshot.protocol === "dusk";
      if (!useDusk) {
        toast.error(
          "This pool is Omnipair V1. Variable leverage needs a Dusk V2 market — open/graduate a new token on Dusk."
        );
        return;
      }
      let sigs: string[] = [];
      let collateralRaw: bigint | undefined;
      let debtRaw: bigint | undefined;
      let duskPositionId: string | undefined;
      let repaidDebt = false;
      const existing = listOpenPositions(token.mint).find(
        p =>
          p.wallet === wallet.publicKey.toBase58() &&
          (p.kind ?? "trade") === "trade" &&
          p.direction === direction &&
          // Older rows may omit protocol; positionId alone means Dusk V2 PDA.
          (p.protocol === "dusk" || !p.protocol) &&
          Boolean(p.positionId)
      );
      const addedToExisting = Boolean(existing?.positionId);
      let filledLev = levUsed;
      if (existing?.positionId) {
        const added = await sendDuskAddToLeverageTx({
          connection,
          wallet,
          snapshot: omnipairPoolSnapshot,
          direction,
          positionId: existing.positionId,
          marginUi,
          leverage: levUsed,
          slippagePercent: 15,
        });
        sigs = added.sigs;
        debtRaw = added.debtRaw;
        collateralRaw = added.collateralRaw;
        duskPositionId = added.positionId;
        repaidDebt = Boolean(added.repaidDebt);
        filledLev = existing.leverage > 0 ? existing.leverage : added.leverage;
        if (added.leverage + 0.05 < levUsed) {
          toast(
            `Added at ${added.leverage.toFixed(1)}x. ${levUsed.toFixed(1)}x would push this pool's price through zero.`
          );
        }
      } else {
        const opened = await sendDuskOpenLeverageTx({
          connection,
          wallet,
          snapshot: omnipairPoolSnapshot,
          direction,
          marginUi,
          leverage: levUsed,
          slippagePercent: 15,
        });
        sigs = opened.sigs;
        debtRaw = opened.debtRaw;
        collateralRaw = opened.collateralRaw;
        duskPositionId = opened.positionId;
        filledLev = opened.leverage;
        if (opened.leverage + 0.05 < levUsed) {
          setLeverage(opened.leverage);
          toast(
            `Opened at ${opened.leverage.toFixed(1)}x. ${levUsed.toFixed(1)}x would push this pool's price through zero.`
          );
        }
      }
      const primarySig = sigs[sigs.length - 1] || sigs[0];
      // Combined margin when topping up the same PDA.
      const totalMarginUi =
        addedToExisting && repaidDebt
          ? (existing?.marginUi ?? marginUi)
          : addedToExisting
            ? (existing?.marginUi ?? 0) + marginUi
            : marginUi;
      // Keep the multiple that was submitted. Recomputing from debt after the
      // swap marked the position down (2.6× became ~2.1×) and the card flickered.
      const effLev = filledLev;
      const entrySpotSol = addedToExisting
        ? existing!.entrySpotSol > 0
          ? existing!.entrySpotSol
          : spot
        : spot;
      const entrySolUsd = addedToExisting
        ? existing!.entrySolUsd > 0
          ? existing!.entrySolUsd
          : usd
        : usd;
      const row = upsertOpenPosition({
        id: addedToExisting ? existing!.id : undefined,
        mint: token.mint,
        wallet: wallet.publicKey.toBase58(),
        kind: "trade",
        direction,
        leverage: effLev,
        marginUi: totalMarginUi,
        entrySpotSol,
        entrySolUsd,
        signature: primarySig || existing?.signature || "",
        openedAt: addedToExisting ? existing!.openedAt : undefined,
        collateralRaw: collateralRaw?.toString(),
        debtRaw: debtRaw?.toString(),
        positionId: duskPositionId,
        protocol: "dusk",
      });
      window.dispatchEvent(new Event("tales:positions-updated"));
      setOpenPos({
        id: row.id,
        direction,
        leverage: effLev,
        marginUi: totalMarginUi,
        sizeTokenUi:
          direction === "long" && entrySpotSol > 0
            ? (totalMarginUi * effLev) / entrySpotSol
            : totalMarginUi * effLev,
        entrySpotSol,
        entrySolUsd,
      });
      setOrderAction("close");
      setMargin("");
      maxPinnedRef.current = false;
      toast.success(
        repaidDebt
          ? `Paid ${direction === "long" ? `${marginUi.toFixed(4)} SOL` : `${formatNumberCompact(marginUi)} ${token.ticker}`} against debt. That size can't grow the position — initial margin is on the whole position, so a larger deposit can.`
          : addedToExisting
            ? `Added to ${direction === "long" ? "Long" : "Short"} · ${effLev.toFixed(1)}x`
            : `${direction === "long" ? "Long" : "Short"} ${effLev.toFixed(1)}x opened`
      );
      if (primarySig) {
        const solRaw =
          direction === "long"
            ? BigInt(Math.floor(marginUi * 1e9)).toString()
            : BigInt(Math.floor(marginUi * spot * 1e9)).toString();
        const tokRaw =
          direction === "short"
            ? BigInt(
                Math.floor(
                  marginUi *
                    10 ** (omnipairPoolSnapshot.projectTokenDecimals || 6)
                )
              ).toString()
            : BigInt(
                Math.floor(
                  sizeNum * 10 ** (omnipairPoolSnapshot.projectTokenDecimals || 6)
                )
              ).toString();
        void persistLaunchpadTrade({
          mint: token.mint,
          signature: primarySig,
          side: direction,
          sol_amount_raw: solRaw,
          token_amount_raw: tokRaw,
          timestamp: new Date().toISOString(),
          wallet: wallet.publicKey.toBase58(),
          price_sol: spot,
          source: "omnipair",
        });
      }
      window.dispatchEvent(
        new CustomEvent("tales:trade-complete", {
          detail: {
            mint: token.mint,
            source: "omnipair-leverage",
            side: direction,
            signature: primarySig,
          },
        })
      );
    } catch (e) {
      if (!isLikelyBenignWalletOrRpcNoise(e)) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setLoading(false);
    }
  };

  const handleClose = async () => {
    if (!openPos || !omnipairPoolSnapshot) {
      toast.error("No open position to close");
      return;
    }
    const wallet = anchorWallet();
    if (!wallet) {
      toast.error("Connect a signing wallet");
      return;
    }
    setLoading(true);
    const closing = openPos;
    const closingPnl = openPnl;
    const solBefore = solBalanceLamports / 1e9;
    const tokBefore = walletTokens;
    try {
      // Isolate long vs borrow when both share one Omnipair PDA.
      const stored = listOpenPositions(token.mint).find(p => p.id === closing.id);
      const walletKey = wallet.publicKey.toBase58().toLowerCase();
      const siblingLoan = listOpenPositions(token.mint).find(
        p =>
          p.wallet.toLowerCase() === walletKey &&
          p.kind === "loan" &&
          p.id !== closing.id
      );
      const siblingLong = listOpenPositions(token.mint).find(
        p =>
          p.wallet.toLowerCase() === walletKey &&
          p.kind === "trade" &&
          p.direction === "long" &&
          p.id !== closing.id
      );
      const isLoan = stored?.kind === "loan";
      const sharesLongLeg =
        (isLoan && !!siblingLong) ||
        (!isLoan && closing.direction === "long" && !!siblingLoan);
      const sliceColl = stored?.collateralRaw;
      const sliceDebt = stored?.debtRaw;
      const useDuskClose =
        (stored?.protocol === "dusk" ||
          omnipairPoolSnapshot.protocol === "dusk") &&
        !!stored?.positionId;
      let result: {
        sigs: string[];
        alreadyClosed?: boolean;
        receivedSymbol?: "SOL" | "TOKEN";
        receivedUi?: number;
      };
      if (useDuskClose && stored?.positionId) {
        if (isLoan) {
          const debtFromRaw =
            stored.debtRaw && BigInt(stored.debtRaw) > BigInt(0)
              ? Number(BigInt(stored.debtRaw)) / 1e9
              : undefined;
          const closed = await sendDuskCloseBorrowTx({
            connection,
            wallet,
            snapshot: omnipairPoolSnapshot,
            positionId: new PublicKey(stored.positionId),
            debtSolUi:
              typeof stored.borrowSolUi === "number" && stored.borrowSolUi > 0
                ? stored.borrowSolUi
                : debtFromRaw,
            debtRaw: stored.debtRaw,
          });
          result = {
            sigs: [closed.signature],
            receivedSymbol: "TOKEN",
            receivedUi: closing.marginUi,
          };
        } else {
          const closed = await sendDuskCloseLeverageTx({
            connection,
            wallet,
            snapshot: omnipairPoolSnapshot,
            direction: closing.direction,
            positionId: new PublicKey(stored.positionId),
            slippagePercent: 8,
          });
          result = {
            sigs: [closed.signature],
            receivedSymbol:
              closed.receivedSymbol ??
              (closing.direction === "short" ? "TOKEN" : "SOL"),
            receivedUi: closed.receivedUi,
          };
        }
      } else {
        result = await sendOmnipairClosePositionTx({
          connection,
          wallet,
          snapshot: omnipairPoolSnapshot,
          direction: isLoan ? "borrow" : closing.direction,
          targetCollateralRaw:
            sharesLongLeg && sliceColl ? BigInt(sliceColl) : undefined,
          targetDebtRaw:
            sharesLongLeg && sliceDebt ? BigInt(sliceDebt) : undefined,
        });
      }
      if (result.alreadyClosed && result.sigs.length === 0) {
        dismissOpenPosition(closing.id);
        setOpenPos(null);
        setOrderAction("open");
        toast("Already closed on-chain");
        return;
      }
      if (result.sigs.length === 0) {
        throw new Error("Close produced no transaction — nothing was signed");
      }
      // Prefer live wallet delta for the receipt (matches Phantom); fall back to ix estimate.
      let solAfter = solBefore;
      let tokAfter = tokBefore;
      try {
        solAfter = (await connection.getBalance(wallet.publicKey)) / 1e9;
        const { getAssociatedTokenAddressSync } = await import(
          "@solana/spl-token"
        );
        const { PublicKey } = await import("@solana/web3.js");
        const ata = getAssociatedTokenAddressSync(
          new PublicKey(token.mint),
          wallet.publicKey
        );
        const bal = await connection.getTokenAccountBalance(ata).catch(() => null);
        tokAfter = Number(bal?.value.uiAmountString ?? tokBefore);
      } catch {
        /* keep before */
      }
      // Short residual is always the debt token (Omnipair V2); never mix SOL.
      const receivedSymbol =
        result.receivedSymbol === "TOKEN" || closing.direction === "short"
          ? displayTicker
          : "SOL";
      const walletDelta =
        receivedSymbol === "SOL"
          ? solAfter - solBefore
          : tokAfter - tokBefore;
      // Prefer measured wallet delta (can be slightly under equity estimate after fees).
      const receivedUi =
        walletDelta > 1e-9
          ? walletDelta
          : result.receivedUi != null && result.receivedUi > 0
            ? result.receivedUi
            : Math.max(0, closing.marginUi);
      const realizedUsd =
        receivedSymbol === "SOL"
          ? (receivedUi - closing.marginUi) * usd
          : closing.direction === "short"
            ? (receivedUi - closing.marginUi) * spot * usd
            : closingPnl;
      setCloseReceipt({
        direction: closing.direction,
        leverage: closing.leverage,
        sizeLabel: formatNumberCompact(
          closing.sizeTokenUi ??
            (closing.direction === "long"
              ? (closing.marginUi * closing.leverage) /
                Math.max(closing.entrySpotSol, 1e-18)
              : closing.marginUi * closing.leverage)
        ),
        receivedUi,
        receivedSymbol,
        realizedUsd,
        markSol: spot,
        signatures: result.sigs,
      });
      dismissOpenPosition(closing.id);
      setOpenPos(null);
      setOrderAction("open");
      const primarySig = result.sigs[result.sigs.length - 1] || result.sigs[0]!;
      const dec = omnipairPoolSnapshot.projectTokenDecimals || 6;
      const sizeTok =
        closing.sizeTokenUi ??
        (closing.direction === "long"
          ? (closing.marginUi * closing.leverage) /
            Math.max(closing.entrySpotSol, 1e-18)
          : closing.marginUi * closing.leverage);
      const solRaw =
        receivedSymbol === "SOL"
          ? BigInt(Math.max(0, Math.floor(receivedUi * 1e9))).toString()
          : BigInt(
              Math.max(0, Math.floor(receivedUi * spot * 1e9))
            ).toString();
      const tokRaw =
        receivedSymbol === "SOL"
          ? BigInt(Math.max(0, Math.floor(sizeTok * 10 ** dec))).toString()
          : BigInt(Math.max(0, Math.floor(receivedUi * 10 ** dec))).toString();
      const closeSide = isLoan
        ? "close_borrow"
        : closing.direction === "long"
          ? "close_long"
          : "close_short";
      void persistLaunchpadTrade({
        mint: token.mint,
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
        `Closed ${
          isLoan ? "borrow" : closing.direction === "long" ? "long" : "short"
        } · +${
          receivedSymbol === "SOL"
            ? receivedUi.toFixed(4)
            : formatNumberCompact(receivedUi)
        } ${receivedSymbol}`
      );
      window.dispatchEvent(
        new CustomEvent("tales:trade-complete", {
          detail: {
            mint: token.mint,
            source: isLoan
              ? "omnipair-borrow-close"
              : "omnipair-leverage-close",
            side: closeSide,
            signature: primarySig,
            signatures: result.sigs,
          },
        })
      );
    } catch (e) {
      if (!isLikelyBenignWalletOrRpcNoise(e)) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setLoading(false);
    }
  };

  const projectIcon = token.imageUrl?.trim() || null;

  const availableLabel =
    direction === "long"
      ? `${walletSol > 0 ? walletSol.toFixed(4) : "0"} SOL`
      : `${walletTokens > 0 ? formatNumberCompact(walletTokens) : "0"} ${displayTicker}`;

  return (
    <div className="space-y-2">
      <TalesSideTickets
        value={direction}
        disabled={loading || poolResolving}
        onChange={d => {
          if (hasOpen && openPos && d !== openPos.direction) {
            toast("Close your open position before flipping side");
            return;
          }
          maxPinnedRef.current = false;
          if (d !== direction) setMargin("");
          setDirection(d);
        }}
      />

      {openPos ? (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2.5">
          <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-white/75">
            <OmnipairSideCoin direction={openPos.direction} />
            <span
              className={cn(
                "font-semibold",
                openPos.direction === "long" ? "text-emerald-400" : "text-red-400"
              )}
            >
              Active {openPos.direction === "long" ? "Long" : "Short"}
            </span>
          </span>
          <span className="text-[11px] text-white/45">
            Manage in Positions
          </span>
        </div>
      ) : null}

      {closeReceipt ? (
        <div className="rounded-xl border border-white/[0.1] bg-white/[0.04] px-3.5 py-4">
          <p className="text-[11px] font-medium uppercase tracking-wide text-white/40">
            Close
          </p>
          <p className="mt-1 text-[14px] font-semibold text-white">
            {closeReceipt.leverage.toFixed(1)}x{" "}
            {closeReceipt.direction === "long" ? "Long" : "Short"}{" "}
            {closeReceipt.sizeLabel} {displayTicker}
          </p>
          <div className="mt-4">
            <p className="text-[11px] text-white/40">You receive</p>
            <p className="mt-0.5 text-[22px] font-semibold tabular-nums tracking-tight text-white">
              ≈{" "}
              {closeReceipt.receivedSymbol === "SOL"
                ? closeReceipt.receivedUi.toFixed(4)
                : formatNumberCompact(closeReceipt.receivedUi)}{" "}
              {closeReceipt.receivedSymbol}
            </p>
            <p
              className={cn(
                "mt-1 text-[13px] font-semibold tabular-nums",
                closeReceipt.realizedUsd >= 0
                  ? "text-emerald-400"
                  : "text-red-400"
              )}
            >
              {closeReceipt.realizedUsd >= 0 ? "+" : ""}
              {formatUSD(closeReceipt.realizedUsd)} realised
            </p>
          </div>
          <div className="mt-3 space-y-1 border-t border-white/[0.06] pt-3 text-[12px]">
            <div className="flex justify-between gap-2 text-white/50">
              <span>At the mark</span>
              <span className="tabular-nums text-white/80">
                {closeReceipt.markSol.toPrecision(4)} SOL
              </span>
            </div>
            <div className="flex justify-between gap-2 text-white/50">
              <span>Minimum received</span>
              <span className="tabular-nums text-white/80">
                {closeReceipt.receivedSymbol === "SOL"
                  ? (closeReceipt.receivedUi * 0.995).toFixed(4)
                  : formatNumberCompact(closeReceipt.receivedUi * 0.995)}{" "}
                {closeReceipt.receivedSymbol}
              </span>
            </div>
          </div>
          {closeReceipt.signatures.length > 0 ? (
            <div className="mt-3 space-y-1 border-t border-white/[0.06] pt-3">
              <p className="text-[11px] text-emerald-400/90">
                ✓ Closed at {closeReceipt.markSol.toPrecision(4)} SOL ·{" "}
                {closeReceipt.signatures.length} tx
                {closeReceipt.signatures.length === 1 ? "" : "s"}
              </p>
              {closeReceipt.signatures.map((sig, i) => (
                <a
                  key={sig}
                  href={solscanTxUrl(sig)}
                  target="_blank"
                  rel="noreferrer"
                  className="block truncate text-[10px] tabular-nums text-white/40 hover:text-white/70"
                >
                  {closeReceipt.signatures.length > 1 ? `${i + 1}. ` : ""}
                  {sig.slice(0, 8)}…{sig.slice(-8)}
                </a>
              ))}
              <p className="text-[10px] text-white/35">
                Margin was{" "}
                {closeReceipt.direction === "long"
                  ? "SOL"
                  : displayTicker}{" "}
                · you receive the debt-asset residual after repay
              </p>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => setCloseReceipt(null)}
            className="mt-4 w-full rounded-xl bg-white py-2.5 text-sm font-semibold text-black transition-[filter] hover:brightness-95"
          >
            Done
          </button>
        </div>
      ) : orderAction === "open" ? (
        <>
          {/* Borrow-style: show resulting size, edit the deposit (SOL long / TOKEN short). */}
          <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-1.5">
            <div className="mb-0.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-white/45">
                {direction === "long" ? "You long" : "You short"}
                <FieldHint
                  text={
                    direction === "long"
                      ? `${displayTicker} exposure from your SOL deposit × leverage. Close returns SOL.`
                      : `${displayTicker} short size from your ${displayTicker} deposit × leverage. Close returns ${displayTicker}.`
                  }
                />
              </span>
              <span className="text-[10px] tabular-nums text-white/35">
                {hasSize ? `${lockedLev.toFixed(1)}x` : "—"}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <p className="min-w-0 flex-1 text-[20px] font-semibold tabular-nums tracking-tight text-white">
                {hasSize ? formatNumberCompact(sizeNum) : "0"}
              </p>
              <SwapTokenChip symbol={displayTicker} iconUrl={projectIcon} />
            </div>
            <p className="mt-0.5 text-[10px] tabular-nums text-white/35">
              {hasSize ? `≈ ${formatUSD(previewPosValueUsd)}` : "—"}
            </p>
          </div>

          <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-1.5">
            <div className="mb-0.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-white/45">
                You deposit
                <FieldHint
                  text={
                    direction === "long"
                      ? "SOL margin from your wallet. Omnipair borrows more SOL and buys token collateral; close returns SOL."
                      : `${displayTicker} margin from your wallet. Omnipair borrows more tokens and sells into SOL collateral; close returns ${displayTicker}.`
                  }
                />
              </span>
              <div className="flex items-center gap-2">
                <span className="text-[10px] tabular-nums text-white/35">
                  {availableLabel}
                </span>
                {Number.isFinite(maxMargin) && maxMargin > 0 ? (
                  <button
                    type="button"
                    className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-white/55 hover:text-white"
                    onClick={() => {
                      maxPinnedRef.current = true;
                      setMargin(formatLevSizeInput(maxMargin));
                    }}
                  >
                    Max
                  </button>
                ) : null}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                inputMode="decimal"
                enterKeyHint="done"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                value={margin}
                onChange={e => {
                  maxPinnedRef.current = false;
                  setMargin(normalizeDecimalInput(e.target.value));
                }}
                placeholder="0"
                className="min-w-0 flex-1 bg-transparent text-[20px] font-semibold tabular-nums tracking-tight text-white placeholder:text-white/20 focus:outline-none"
              />
              {direction === "long" ? (
                <SwapTokenChip symbol="SOL" iconUrl={SOL_TOKEN_ICON} />
              ) : (
                <SwapTokenChip symbol={displayTicker} iconUrl={projectIcon} />
              )}
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <div className="flex gap-1">
                {([25, 50, 75, 100] as const).map(pct => (
                  <button
                    key={pct}
                    type="button"
                    disabled={!(maxMargin > 0)}
                    onClick={() => {
                      maxPinnedRef.current = pct === 100;
                      setMargin(formatLevSizeInput((maxMargin * pct) / 100));
                    }}
                    className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-white/40 transition-colors hover:bg-white/[0.06] hover:text-white/75 disabled:pointer-events-none disabled:opacity-40"
                  >
                    {pct}%
                  </button>
                ))}
              </div>
              <span className="text-[10px] tabular-nums text-white/35">
                {marginRequired > 0 ? `≈ ${formatUSD(marginValueUsd)}` : "—"}
              </span>
            </div>
            {marginToClear != null && marginToClear > 0 ? (
              <p className="mt-1.5 text-[11px] leading-snug text-white/55">
                Add{" "}
                <button
                  type="button"
                  className="font-mono font-semibold tabular-nums text-white underline-offset-2 hover:underline"
                  onClick={() => {
                    maxPinnedRef.current = false;
                    setMargin(formatLevSizeInput(marginToClear));
                  }}
                >
                  {direction === "long"
                    ? `${formatClearSol(marginToClear)} SOL`
                    : `${formatNumberCompact(marginToClear)} ${displayTicker}`}
                </button>{" "}
                to get this {direction} above liquidation.
              </p>
            ) : null}
          </div>

          <LeverageRangeControl
            value={lockedLev}
            maxLev={maxLev}
            depthSol={referenceDepthSol}
            positionNotionalSol={positionNotionalSol}
            onChange={v => setLeverage(clampLeverage(v, maxLev))}
          />

          <div className="space-y-0 px-0.5">
            <TalesTradeDetailsRow
              label="Position value"
              value={hasSize ? formatUSD(previewPosValueUsd) : "—"}
            />
            <TalesTradeDetailsRow
              label={
                <LabelWithHint hint="Estimated mark price where this position can be liquidated. Moves with pool liquidity and your LTV.">
                  Est. liquidation
                </LabelWithHint>
              }
              value={hasSize ? formatTokenPriceUsd(liqPrice) : "—"}
            />
            {!isOneX ? (
              <TalesTradeDetailsRow
                label={
                  <LabelWithHint hint="Highest fillable leverage for this deposit (cash headroom + borrow power). Updates when you change the SOL/TOKEN amount.">
                    Max leverage
                  </LabelWithHint>
                }
                value={`${maxLev.toFixed(1)}x`}
              />
            ) : null}
          </div>
        </>
      ) : (
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-3 text-center">
          <p className="text-[12px] text-white/60">
            Manage or close your active position in the <span className="font-semibold text-white">Positions</span> tab above.
          </p>
        </div>
      )}

      {!omnipairPoolSnapshot ? (
        <p className="px-0.5 text-[11px] text-amber-200/70">
          {poolResolving ? "Loading Omnipair pool…" : "Waiting for Omnipair pool…"}
        </p>
      ) : null}

      {connected ? (
        closeReceipt ? null : orderAction === "close" && hasOpen ? (
          <button
            type="button"
            onClick={() => void handleClose()}
            disabled={loading || !omnipairPoolSnapshot}
            className="w-full rounded-xl bg-white py-3 text-sm font-semibold text-black transition-[filter] hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {loading
              ? "Closing…"
              : `Close ${openPos?.direction === "long" ? "Long" : "Short"}`}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void handleOpen()}
            disabled={
              loading ||
              !(marginRequired > 0) ||
              !omnipairPoolSnapshot
            }
            className={cn(
              "w-full rounded-xl py-3 text-sm font-semibold transition-[filter] disabled:cursor-not-allowed disabled:opacity-45",
              direction === "long"
                ? "bg-emerald-500 text-[#04140a] hover:brightness-105"
                : "bg-red-500 text-white hover:brightness-105"
            )}
          >
            {loading
              ? hasOpen && openPos?.direction === direction
                ? "Adding…"
                : "Opening…"
              : marginRequired > 0
                ? hasOpen && openPos?.direction === direction
                  ? direction === "long"
                    ? `Add to Long · ${marginRequiredSol.toFixed(4)} SOL`
                    : `Add to Short · ${formatNumberCompact(marginRequiredToken)} ${displayTicker}`
                  : direction === "long"
                    ? `Long ${lockedLev.toFixed(1)}x · ${marginRequiredSol.toFixed(4)} SOL`
                    : `Short ${lockedLev.toFixed(1)}x · ${formatNumberCompact(marginRequiredToken)} ${displayTicker}`
                : `Open ${lockedLev.toFixed(1)}x ${direction === "long" ? "Long" : "Short"}`}
          </button>
        )
      ) : (
        <WalletMultiButton />
      )}
    </div>
  );
}

function formatNumberCompact(n: number): string {
  if (!(n > 0)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return Math.floor(n).toLocaleString();
  return Number(n.toPrecision(4)).toString();
}
