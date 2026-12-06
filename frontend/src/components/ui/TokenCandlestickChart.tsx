"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ColorType,
  createChart,
  type CandlestickData,
  type IChartApi,
  type ISeriesApi,
  LineStyle,
  TickMarkType,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import {
  CANDLE_INTERVALS_UI,
  formatBondingChartPrice,
  mergeLiveSpotIntoCandles,
  mergeTradeIntoCandles,
  type CandleInterval,
  type CandleOHLC,
  type TradeCompleteEventDetail,
} from "@/lib/candles";
import { formatUsdPumpChart } from "@/lib/chartUsdPriceFormat";
import { formatChartAxisTickLocal, formatChartCrosshairLocal } from "@/lib/chartTimeLocal";
import { cn, formatUSD } from "@/lib/utils";
import DotGrid from "./DotGrid";

type CandleApiRow = CandlestickData & { volume_sol?: number };
type ChartMetric = "price" | "mcap";

type CandlesResponse = {
  candles: CandleApiRow[];
  interval: CandleInterval;
  autoSelected?: boolean;
  tradeTimeRange?: { startMs: number; endMs: number } | null;
  error?: string;
};

function applyIntervalToChart(chart: IChartApi, interval: CandleInterval) {
  const narrow = window.innerWidth < 640;
  chart.applyOptions({
    timeScale: {
      timeVisible: !narrow,
      secondsVisible: !narrow && interval === "1m",
      rightOffset: 0,
      tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
        formatChartAxisTickLocal(time, tickMarkType, interval),
    },
    localization: {
      locale: navigator.language,
      timeFormatter: (t: Time) => formatChartCrosshairLocal(t, interval),
    },
  });
}

function formatChartMcap(usd: number): string {
  return formatUSD(usd);
}

export default function TokenCandlestickChart({
  mint,
  ticker,
  solUsd,
  livePriceSol = null,
  awaitLivePrice = false,
  totalSupply = null,
  /** Pin mcap headline to the same USD figure as the token stat strip. */
  liveMarketCapUsd: _liveMarketCapUsd = null,
  market = null,
}: {
  mint: string;
  ticker?: string;
  solUsd?: number | null;
  /** Live curve / vault spot (SOL per token). The first drawn tip uses this, not the last trade. */
  livePriceSol?: number | null;
  /** Keep the loading veil up until `livePriceSol` arrives, instead of flashing the last trade. */
  awaitLivePrice?: boolean;
  /** Launch supply (UI units) for market-cap mode — pass 1B FDV, not post-burn mint. */
  totalSupply?: number | null;
  liveMarketCapUsd?: number | null;
  /** Graduated Dusk pool. When set, the chart follows the live program-spot candle stream. */
  market?: string | null;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const areaRef = useRef<ISeriesApi<"Area"> | null>(null);
  const intervalRef = useRef<CandleInterval>("5m");
  const metricRef = useRef<ChartMetric>("price");
  const skipNextIntervalFetchRef = useRef(false);
  const loadRef = useRef<(mode: "manual" | "auto", opts?: { silent?: boolean }) => Promise<void>>(
    async () => {}
  );
  const candlesSolRef = useRef<CandleOHLC[]>([]);
  /** Trade candles only. The live tip is applied at paint time so a late quote cannot leave the last trade on screen. */
  const historyRef = useRef<CandleOHLC[]>([]);
  const livePriceRef = useRef(livePriceSol);
  livePriceRef.current = livePriceSol;
  const awaitLiveRef = useRef(awaitLivePrice);
  awaitLiveRef.current = awaitLivePrice;
  const loadSeqRef = useRef(0);
  const revealedRef = useRef(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitSeriesRef = useRef<(opts?: { fit?: boolean }) => void>(() => {});
  const effectiveIntervalRef = useRef<CandleInterval>("5m");
  const autoActiveRef = useRef(false);
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fitPlotRef = useRef<() => void>(() => {});
  const usdModeRef = useRef(false);
  const solUsdRateRef = useRef(1);
  const supplyRef = useRef(0);

  const [interval, setInterval] = useState<CandleInterval>("5m");
  const [metric, setMetric] = useState<ChartMetric>("price");
  const [autoActive, setAutoActive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastClose, setLastClose] = useState<number | null>(null);
  const [changePct, setChangePct] = useState<number | null>(null);

  intervalRef.current = interval;
  metricRef.current = metric;

  const sym = (ticker?.trim() ?? "").length > 0 ? ticker!.trim() : "—";
  const usdMode = solUsd != null && Number.isFinite(solUsd) && solUsd > 0;
  const solUsdRate = usdMode ? solUsd! : 1;
  const supply =
    totalSupply != null && Number.isFinite(totalSupply) && totalSupply > 0
      ? totalSupply
      : 0;
  const mcapAvailable = supply > 0 && usdMode;

  usdModeRef.current = usdMode;
  solUsdRateRef.current = solUsdRate;
  supplyRef.current = supply;
  autoActiveRef.current = autoActive;

  // If mcap isn't available yet, keep price selected.
  useEffect(() => {
    if (!mcapAvailable && metric === "mcap") setMetric("price");
  }, [mcapAvailable, metric]);

  const scalePoint = useCallback(
    (solPerToken: number, metricMode: ChartMetric, rate: number, supplyUi: number) => {
      if (!(Number.isFinite(solPerToken) && solPerToken > 0)) return solPerToken;
      if (metricMode === "mcap" && supplyUi > 0 && rate > 0) {
        return solPerToken * supplyUi * rate;
      }
      return rate > 0 && usdModeRef.current ? solPerToken * rate : solPerToken;
    },
    []
  );

  const applyAreaSeries = useCallback((chart: IChartApi, metricMode: ChartMetric) => {
    if (areaRef.current) {
      chart.removeSeries(areaRef.current);
      areaRef.current = null;
    }

    const priceFormatter =
      metricMode === "mcap"
        ? formatChartMcap
        : usdModeRef.current
          ? formatUsdPumpChart
          : formatBondingChartPrice;

    areaRef.current = chart.addAreaSeries({
      lineColor: "#22c55e",
      topColor: "rgba(34, 197, 94, 0.18)",
      bottomColor: "rgba(34, 197, 94, 0)",
      lineWidth: 3,
      crosshairMarkerVisible: true,
      crosshairMarkerRadius: 5,
      crosshairMarkerBorderColor: "#22c55e",
      crosshairMarkerBackgroundColor: "#0a0a0a",
      priceLineVisible: false,
      lastValueVisible: true,
      priceFormat: {
        type: "custom",
        minMove: 1e-15,
        formatter: (p: number) => priceFormatter(p),
      },
    });
  }, []);

  const pushCandlesToSeries = useCallback(() => {
    const raw = candlesSolRef.current.filter(
      c =>
        Number.isFinite(c.time) &&
        Number.isFinite(c.open) &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close) &&
        c.open > 0 &&
        c.close > 0
    );
    if (!raw.length) {
      areaRef.current?.setData([]);
      setLastClose(null);
      setChangePct(null);
      return;
    }

    const metricMode = metricRef.current;
    const rate = solUsdRateRef.current;
    const supplyUi = supplyRef.current;
    const first = raw[0]!;
    const last = raw[raw.length - 1]!;
    // Market cap is the same closes as price, times launch supply. Pinning the
    // tip to a different spot (vault vs mark) made the two lines diverge.
    const lastScaled = scalePoint(last.close, metricMode, rate, supplyUi);
    const firstScaled = scalePoint(first.close, metricMode, rate, supplyUi);
    setLastClose(lastScaled);
    if (firstScaled > 0) {
      setChangePct(((lastScaled - firstScaled) / firstScaled) * 100);
    }

    if (!areaRef.current) return;
    const points = raw.map(({ time, close }) => ({
      time: time as UTCTimestamp,
      value: scalePoint(close, metricMode, rate, supplyUi),
    }));
    areaRef.current.setData(points);
  }, [scalePoint]);

  const clearHold = useCallback(() => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  /** Paint trade history with the quote that is current right now, not the one from when the fetch started. */
  const commitSeries = useCallback(
    (opts?: { fit?: boolean }) => {
      const spot = livePriceRef.current;
      const history = historyRef.current;
      candlesSolRef.current =
        spot != null && spot > 0
          ? mergeLiveSpotIntoCandles(history, spot, effectiveIntervalRef.current)
          : history;
      pushCandlesToSeries();
      if (opts?.fit !== false) fitPlotRef.current();
      revealedRef.current = history.length > 0 || (spot != null && spot > 0);
    },
    [pushCandlesToSeries]
  );
  commitSeriesRef.current = commitSeries;

  const publishSeries = useCallback(
    (opts?: { silent?: boolean }) => {
      const spot = livePriceRef.current;
      const hasSpot = spot != null && spot > 0;
      if (!hasSpot && historyRef.current.length > 0) {
        if (awaitLiveRef.current) return;
        // No live quote yet. Keep the veil for the first paint, then follow new trades.
        if (opts?.silent) {
          if (!revealedRef.current) return;
          commitSeries({ fit: false });
          return;
        }
        clearHold();
        holdTimerRef.current = setTimeout(() => {
          holdTimerRef.current = null;
          if (awaitLiveRef.current && !(livePriceRef.current != null && livePriceRef.current > 0)) {
            return;
          }
          commitSeries({ fit: true });
          setLoading(false);
        }, 1500);
        return;
      }
      clearHold();
      commitSeries({ fit: !opts?.silent || !revealedRef.current });
      setLoading(false);
    },
    [clearHold, commitSeries]
  );

  const load = useCallback(
    async (mode: "manual" | "auto", opts?: { silent?: boolean }) => {
      const chart = chartRef.current;
      if (!chart) return;
      const silent = opts?.silent === true;
      const seq = ++loadSeqRef.current;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const url =
          mode === "auto"
            ? `/api/candles?mint=${encodeURIComponent(mint)}&auto=1`
            : `/api/candles?mint=${encodeURIComponent(mint)}&interval=${interval}`;
        const res = await fetch(url, { cache: "no-store" });
        const body = (await res.json()) as CandlesResponse & {
          error?: string;
          unavailable?: boolean;
        };
        if (seq !== loadSeqRef.current) return;
        if (!res.ok && body.unavailable !== true) {
          throw new Error(body.error || `HTTP ${res.status}`);
        }

        const effectiveInterval = body.interval;
        if (mode === "auto") {
          setAutoActive(true);
          if (effectiveInterval !== interval) {
            skipNextIntervalFetchRef.current = true;
            setInterval(effectiveInterval);
          }
        } else {
          setAutoActive(false);
        }

        applyIntervalToChart(chart, effectiveInterval);

        const raw = body.candles ?? [];
        let mapped = raw.map(c => ({
          time: typeof c.time === "number" ? c.time : Number(c.time),
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume_sol: c.volume_sol ?? 0,
        }));
        if (seq !== loadSeqRef.current) return;
        effectiveIntervalRef.current = effectiveInterval;
        historyRef.current = mapped;
        publishSeries({ silent });
      } catch (e) {
        if (seq !== loadSeqRef.current) return;
        if (!silent) {
          setError(e instanceof Error ? e.message : "Failed to load chart");
          setLoading(false);
        }
      }
    },
    [mint, interval, publishSeries]
  );

  loadRef.current = load;

  // Bonding and graduated charts both pick up other people's trades without a reload.
  useEffect(() => {
    let busy = false;
    const id = window.setInterval(() => {
      if (document.visibilityState === "hidden" || busy) return;
      busy = true;
      void loadRef
        .current(autoActiveRef.current ? "auto" : "manual", { silent: true })
        .finally(() => {
          busy = false;
        });
    }, 2_000);
    return () => window.clearInterval(id);
  }, [mint]);

  // Quote arrived after the candles. Pin the tip before the veil drops so the
  // last trade is never the first thing on screen.
  useEffect(() => {
    if (!(livePriceSol != null && livePriceSol > 0)) return;
    if (!chartRef.current) return;
    if (historyRef.current.length === 0 && !revealedRef.current) return;
    clearHold();
    const first = !revealedRef.current;
    commitSeries({ fit: first });
    setLoading(false);
  }, [livePriceSol, commitSeries, clearHold]);

  useEffect(() => {
    if (awaitLivePrice) return;
    if (!chartRef.current) return;
    if (revealedRef.current) return;
    if (historyRef.current.length === 0) return;
    if (livePriceRef.current != null && livePriceRef.current > 0) return;
    clearHold();
    commitSeries({ fit: true });
    setLoading(false);
  }, [awaitLivePrice, commitSeries, clearHold]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;

    const narrow = el.clientWidth < 640;
    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "rgba(255,255,255,0.38)",
        fontSize: narrow ? 10 : 12,
        fontFamily:
          'var(--font-geist), ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { visible: false },
      },
      crosshair: {
        vertLine: {
          color: "rgba(255,255,255,0.16)",
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: "#161616",
        },
        horzLine: {
          color: "rgba(255,255,255,0.16)",
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: "#161616",
        },
      },
      rightPriceScale: {
        borderVisible: false,
        minimumWidth: narrow ? 64 : 88,
        scaleMargins: { top: 0.12, bottom: narrow ? 0.22 : 0.12 },
      },
      timeScale: {
        borderVisible: false,
        timeVisible: !narrow,
        secondsVisible: !narrow && intervalRef.current === "1m",
        rightOffset: 0,
        tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
          formatChartAxisTickLocal(time, tickMarkType, intervalRef.current),
      },
      localization: {
        locale: navigator.language,
        timeFormatter: (t: Time) => formatChartCrosshairLocal(t, intervalRef.current),
      },
      width: Math.max(el.clientWidth, 1),
      height: Math.max(el.clientHeight, narrow ? 320 : 400),
    });

    chartRef.current = chart;
    let userMoved = false;
    let fittedCount = 0;
    const markUser = () => {
      userMoved = true;
    };
    el.addEventListener("pointerdown", markUser);
    el.addEventListener("wheel", markUser, { passive: true });
    const fitPlot = () => {
      const points = candlesSolRef.current.length;
      if (points < 1) return;
      // A later backfill adds prints. Refit when the count changes so a
      // two-point stretch cannot hide the rest of the curve.
      if (userMoved && points === fittedCount) return;
      const plot = Math.max(chart.timeScale().width(), 1);
      const spacing = Math.max(3, Math.min(plot / points, 32));
      chart.timeScale().applyOptions({
        barSpacing: spacing,
        minBarSpacing: 0.5,
        rightOffset: 0,
      });
      chart.timeScale().setVisibleLogicalRange({
        from: 0,
        to: Math.max(points - 1, 1),
      });
      fittedCount = points;
    };
    fitPlotRef.current = fitPlot;
    applyAreaSeries(chart, metricRef.current);

    const ro = new ResizeObserver(() => {
      if (!wrapRef.current) return;
      const width = wrapRef.current.clientWidth;
      const height = wrapRef.current.clientHeight;
      if (width < 2 || height < 2) return;
      const phone = width < 640;
      chart.applyOptions({
        width,
        height,
        layout: { fontSize: phone ? 10 : 12 },
        rightPriceScale: {
          minimumWidth: phone ? 72 : 88,
          scaleMargins: { top: 0.12, bottom: 0.08 },
        },
        timeScale: {
          timeVisible: !phone,
          secondsVisible: !phone && intervalRef.current === "1m",
          rightOffset: 0,
        },
      });
      fitPlot();
    });
    ro.observe(el);

    return () => {
      el.removeEventListener("pointerdown", markUser);
      el.removeEventListener("wheel", markUser);
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
      areaRef.current = null;
      loadSeqRef.current += 1;
      historyRef.current = [];
      candlesSolRef.current = [];
      revealedRef.current = false;
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
    };
  }, [mint, applyAreaSeries]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    applyAreaSeries(chart, metric);
    pushCandlesToSeries();
    fitPlotRef.current();
  }, [metric, applyAreaSeries, pushCandlesToSeries]);

  // Supply / SOL-USD changes rescale the same SOL candles.
  useEffect(() => {
    pushCandlesToSeries();
  }, [totalSupply, solUsd, usdMode, pushCandlesToSeries]);

  useEffect(() => {
    return () => {
      if (reconcileTimerRef.current) clearTimeout(reconcileTimerRef.current);
    };
  }, [mint]);

  useEffect(() => {
    if (!chartRef.current) return;
    if (skipNextIntervalFetchRef.current) {
      skipNextIntervalFetchRef.current = false;
      return;
    }
    void loadRef.current("manual");
  }, [mint, interval, market]);

  useEffect(() => {
    const onTradeComplete = (e: Event) => {
      const detail = (e as CustomEvent<TradeCompleteEventDetail>).detail;
      if (detail?.mint !== mint) return;

      const hasTick =
        detail.timestamp != null &&
        typeof detail.price_sol === "number" &&
        Number.isFinite(detail.price_sol) &&
        detail.price_sol > 0 &&
        typeof detail.sol_amount_raw === "string";

      if (hasTick) {
        const iv = effectiveIntervalRef.current;
        const prev = historyRef.current;
        const merged = mergeTradeIntoCandles(
          prev,
          {
            timestamp: detail.timestamp!,
            price_sol: detail.price_sol!,
            sol_amount_raw: detail.sol_amount_raw!,
          },
          iv
        );

        if (merged === prev) {
          void loadRef.current(autoActiveRef.current ? "auto" : "manual", { silent: true });
          return;
        }

        historyRef.current = merged;
        commitSeriesRef.current({ fit: false });
        const last = candlesSolRef.current[candlesSolRef.current.length - 1];
        if (last) {
          setLastClose(
            scalePoint(
              last.close,
              metricRef.current,
              solUsdRateRef.current,
              supplyRef.current
            )
          );
        }

        if (reconcileTimerRef.current) clearTimeout(reconcileTimerRef.current);
        reconcileTimerRef.current = setTimeout(() => {
          reconcileTimerRef.current = null;
          void loadRef.current(autoActiveRef.current ? "auto" : "manual", { silent: true });
        }, 800);
        return;
      }

      void loadRef.current(autoActiveRef.current ? "auto" : "manual");
    };
    window.addEventListener("tales:trade-complete", onTradeComplete);
    window.addEventListener("tales:live-trade", onTradeComplete);
    return () => {
      window.removeEventListener("tales:trade-complete", onTradeComplete);
      window.removeEventListener("tales:live-trade", onTradeComplete);
    };
  }, [mint, scalePoint]);

  // Prefer live figures for the headline so they match the token stat strip.
  // Historical mcap candles use current float × past spots (can spike pre-grad);
  // the tip must still equal header mcap.
  const headlineValue =
    metric === "mcap"
      ? supply > 0 && livePriceSol != null && livePriceSol > 0
        ? scalePoint(livePriceSol, "mcap", solUsdRate, supply)
        : supply > 0
          ? lastClose
          : null
      : livePriceSol != null && livePriceSol > 0
        ? scalePoint(livePriceSol, "price", solUsdRate, supply)
        : lastClose;
  const headline =
    headlineValue != null
      ? metric === "mcap"
        ? formatChartMcap(headlineValue)
        : usdMode
          ? formatUsdPumpChart(headlineValue)
          : formatBondingChartPrice(headlineValue)
      : "—";

  const up = changePct == null || changePct >= 0;

  return (
    <div className="relative min-w-0 max-w-full rounded-2xl">
        <div className="relative z-[2] flex w-full min-w-0 flex-col gap-2 px-1 pb-2 pt-2 sm:flex-row sm:items-end sm:justify-between sm:gap-3 sm:pb-3">
        <div className="min-w-0">
          <p className="text-[11px] font-medium leading-none tracking-wide text-white/35">
            {metric === "mcap"
              ? "Market cap"
              : usdMode
                ? `${sym}/USD`
                : `${sym}/SOL`}
          </p>
          <div className="mt-1 flex flex-wrap items-baseline gap-2.5">
            <p className="min-w-0 text-[1.35rem] font-semibold tabular-nums tracking-tight text-white sm:text-[1.65rem]">
              {headline}
            </p>
            {changePct != null ? (
              <span
                className={cn(
                  "text-[13px] font-semibold tabular-nums",
                  up ? "text-emerald-400" : "text-red-400"
                )}
              >
                {up ? "+" : ""}
                {changePct.toFixed(2)}%
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex w-full min-w-0 flex-col gap-1.5 sm:w-auto sm:max-w-[min(100%,28rem)] sm:flex-row sm:items-center sm:gap-2">
          <div className="flex shrink-0 rounded-full bg-white/[0.05] p-0.5">
            {(["price", "mcap"] as const).map(v => (
              <button
                key={v}
                type="button"
                disabled={v === "mcap" && !mcapAvailable}
                onClick={() => setMetric(v)}
                className={cn(
                  "rounded-full px-2.5 py-1 text-[11px] font-semibold transition-all duration-200",
                  metric === v
                    ? "bg-white text-[#0a0a0a] shadow-sm"
                    : "text-white/40 hover:text-white/70",
                  v === "mcap" && !mcapAvailable && "cursor-not-allowed opacity-40"
                )}
              >
                {v === "price" ? "Price" : "Market cap"}
              </button>
            ))}
          </div>
          <div className="flex w-full max-w-full min-w-0 gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <button
              type="button"
              onClick={() => void load("auto")}
              className={cn(
                "shrink-0 rounded-full px-2 py-1 text-[10px] font-semibold transition-colors max-sm:px-1.5",
                autoActive
                  ? "bg-emerald-500/15 text-emerald-300"
                  : "text-white/35 hover:text-white/65"
              )}
            >
              Auto
            </button>
            {CANDLE_INTERVALS_UI.map(iv => (
              <button
                key={iv}
                type="button"
                onClick={() => {
                  setAutoActive(false);
                  setInterval(iv);
                }}
                className={cn(
                  "shrink-0 rounded-full px-2.5 py-1.5 text-[11px] font-semibold transition-colors max-sm:px-1.5 max-sm:py-1 max-sm:text-[10px]",
                  !autoActive && interval === iv
                    ? "bg-white/[0.1] text-white"
                    : "text-white/35 hover:text-white/65"
                )}
              >
                {iv}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="relative w-full min-w-0 max-w-full overflow-hidden rounded-2xl">
        <DotGrid
          className="absolute inset-0 z-0 opacity-90"
          dot="rgba(255,255,255,0.11)"
          gap={13}
          fade="radial"
        />
        <div
          className="pointer-events-none absolute inset-0 z-[1]"
          style={{
            background:
              "radial-gradient(ellipse 80% 70% at 50% 50%, transparent 25%, #0a0a0a 100%)",
          }}
        />
        <div ref={wrapRef} className="relative z-[2] h-[320px] w-full min-w-0 max-w-full touch-none overflow-hidden sm:h-[400px]" />
        {loading ? (
          <div className="pointer-events-none absolute inset-0 z-[3] flex items-center justify-center bg-[#0a0a0a]/85">
            <span className="rounded-full bg-zinc-800/90 px-3 py-1.5 text-xs text-white/45">
              Loading chart…
            </span>
          </div>
        ) : null}
        {error ? (
          <div className="absolute bottom-3 left-3 right-3 z-[3] rounded-lg border border-amber-500/20 bg-amber-500/10 px-2 py-1 text-center text-[11px] text-amber-100/90">
            {error}
          </div>
        ) : null}
      </div>
    </div>
  );
}
