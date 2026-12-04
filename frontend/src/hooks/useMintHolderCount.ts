"use client";

import { useEffect, useState } from "react";
import { fetchHolderSnapshot } from "@/lib/holderApi";

export function useMintHolderCount(
  mint: string | undefined,
  enabled = true,
  excludeOwners: string[] = []
) {
  const [count, setCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const excludeKey = excludeOwners.join(",");

  useEffect(() => {
    if (!enabled || !mint?.trim()) {
      setCount(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setCount(null);

    void fetchHolderSnapshot(mint.trim(), excludeOwners)
      .then((snap) => {
        if (!cancelled) setCount(snap.totalCount);
      })
      .catch(() => {
        if (!cancelled) setCount(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // excludeKey captures excludeOwners content without referential churn
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mint, enabled, excludeKey]);

  return { count, loading };
}
