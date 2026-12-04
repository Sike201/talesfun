"use client";

import { useEffect, useState } from "react";
import { fetchHolderSnapshot, type MintHolder } from "@/lib/holderApi";

export function useMintHolders(
  mint: string | undefined,
  enabled = true,
  excludeOwners: string[] = [],
  decimals: number = 9
) {
  void decimals;
  const [holders, setHolders] = useState<MintHolder[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const excludeKey = excludeOwners.join(",");

  useEffect(() => {
    if (!enabled || !mint?.trim()) {
      setHolders([]);
      setTotalCount(0);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);

    void fetchHolderSnapshot(mint.trim(), excludeOwners)
      .then((result) => {
        if (!cancelled) {
          setHolders(result.holders);
          setTotalCount(result.totalCount);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHolders([]);
          setTotalCount(0);
        }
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

  return { holders, loading, count: totalCount };
}
