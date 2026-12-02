"use client";

import { useConnection } from "@solana/wallet-adapter-react";
import { useEffect, useState } from "react";
import {
  getCachedSplMintHolders,
  type MintHolder,
} from "@/lib/tokenHolders";
import { TOKEN_DECIMALS } from "@/types";

export function useMintHolders(
  mint: string | undefined,
  enabled = true,
  excludeOwners: string[] = [],
  decimals: number = TOKEN_DECIMALS
) {
  const { connection } = useConnection();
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

    void getCachedSplMintHolders(connection, mint.trim(), {
      decimals,
      limit: 40,
      excludeOwners,
    })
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
  }, [connection, mint, enabled, excludeKey, decimals]);

  return { holders, loading, count: totalCount };
}
