"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  snapshotFromJson,
  type OmnipairPoolSnapshot,
} from "@/lib/omnipairPoolState";
import { readCachedPool, writeCachedPool } from "@/lib/viewCache";

export type UseOmnipairPoolStateResult = {
  snapshot: OmnipairPoolSnapshot | null;
  loading: boolean;
  error: string | null;
  /** True after the first network read for this pair. Session cache can paint the header sooner. */
  quoted: boolean;
  refresh: () => Promise<void>;
};

/**
 * Polls Omnipair Pair + vault balances when `enabled` and `pairAddress` are set.
 */
export function useOmnipairPoolState(params: {
  pairAddress: string | null | undefined;
  projectMint: string | null | undefined;
  enabled: boolean;
}): UseOmnipairPoolStateResult {
  const [snapshot, setSnapshot] = useState<OmnipairPoolSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quoted, setQuoted] = useState(false);
  const mounted = useRef(true);
  const quoteGen = useRef(0);
  const snapshotRef = useRef<OmnipairPoolSnapshot | null>(null);
  snapshotRef.current = snapshot;

  const pairAddress = params.pairAddress?.trim() || null;
  const projectMint = params.projectMint?.trim() || null;
  const enabled = params.enabled && !!pairAddress && !!projectMint;

  const refresh = useCallback(async (fresh = false) => {
    if (!enabled || !pairAddress || !projectMint) {
      setSnapshot(null);
      setError(null);
      setLoading(false);
      return;
    }
    const gen = quoteGen.current;
    if (!snapshotRef.current) setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/markets/pool?pair=${encodeURIComponent(pairAddress)}&mint=${encodeURIComponent(projectMint)}${fresh ? "&fresh=1" : ""}`,
        { cache: "no-store" }
      );
      const body = (await res.json()) as {
        ok?: boolean;
        message?: string;
        data?: Record<string, unknown>;
      };
      if (!mounted.current) return;
      if (res.ok && body.ok && body.data) {
        const data = snapshotFromJson(body.data);
        setSnapshot(data);
        writeCachedPool(data);
        setError(null);
      } else if (!snapshotRef.current) {
        setSnapshot(null);
        setError(body.message || "Pool unavailable");
      } else {
        setError(body.message || "Pool unavailable");
      }
    } catch (error) {
      if (!mounted.current) return;
      if (!snapshotRef.current) setSnapshot(null);
      setError(error instanceof Error ? error.message : "Pool unavailable");
    }
    setLoading(false);
    if (mounted.current && gen === quoteGen.current) setQuoted(true);
  }, [enabled, pairAddress, projectMint]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    quoteGen.current += 1;
    setQuoted(false);
    if (!pairAddress || !projectMint) return;
    const cached = readCachedPool(pairAddress, projectMint);
    if (cached) {
      snapshotRef.current = cached;
      setSnapshot(cached);
    }
  }, [pairAddress, projectMint]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Someone else's swap never emits tales:trade-complete. Keep the quote moving
  // so the header and chart tip follow the pool without a reload.
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      void refresh();
    };
    const id = window.setInterval(tick, 2_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, refresh]);

  useEffect(() => {
    const onTrade = () => void refresh(true);
    if (typeof window === "undefined") return;
    window.addEventListener("tales:trade-complete", onTrade);
    return () => window.removeEventListener("tales:trade-complete", onTrade);
  }, [refresh]);

  return { snapshot, loading, error, quoted, refresh };
}
