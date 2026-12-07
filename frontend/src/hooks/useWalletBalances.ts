"use client";

import { useCallback, useEffect, useState, useRef } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  getMint,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";

/** Default when mint is missing or unreadable. */
const DEFAULT_TOKEN_DECIMALS = 9;

export type WalletBalancesState = {
  /** SOL in lamports */
  solBalanceLamports: number;
  /** Token amount in smallest units (string for u64 safety) */
  tokenBalanceRaw: string;
  /** Mint decimals used for `tokenBalanceDisplay` and spendable math */
  tokenDecimals: number;
  solBalanceDisplay: string;
  tokenBalanceDisplay: string;
  loading: boolean;
  refreshBalances: (opts?: { quiet?: boolean }) => Promise<void>;
};

/**
 * Reads wallet SOL + ATA balance for `mintAddress` using the wallet adapter connection
 * (same connection as `ConnectionProvider`, which calls the same-origin `/api/rpc` proxy).
 */
export function useWalletBalances(mintAddress: string | undefined): WalletBalancesState {
  const { connection } = useConnection();
  const { publicKey, connected } = useWallet();
  const [solBalanceLamports, setSolBalanceLamports] = useState(0);
  const [tokenBalanceRaw, setTokenBalanceRaw] = useState("0");
  const [tokenDecimals, setTokenDecimals] = useState(DEFAULT_TOKEN_DECIMALS);
  const [loading, setLoading] = useState(false);

  /** Always the latest wallet + mint (for stale async guard). */
  const currentWalletKeyRef = useRef<string | null>(null);
  const currentMintKeyRef = useRef<string | null>(null);
  currentWalletKeyRef.current = publicKey?.toBase58() ?? null;
  currentMintKeyRef.current = mintAddress ?? null;

  const tokenRawRef = useRef("0");
  const solRef = useRef(0);
  tokenRawRef.current = tokenBalanceRaw;
  solRef.current = solBalanceLamports;
  /** Chain read must reach this balance before it may replace the optimistic one. */
  const pendingTokenRef = useRef<string | null>(null);
  const catchUpGen = useRef(0);

  const prevWalletKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const next = publicKey?.toBase58() ?? null;
    const prev = prevWalletKeyRef.current;
    prevWalletKeyRef.current = next;
    if (prev === next) return;
    console.log("[wallet] switch", {
      component: "useWalletBalances",
      prev,
      next,
      reset: "solLamports+tokenBalanceRaw+loading",
    });
    setSolBalanceLamports(0);
    setTokenBalanceRaw("0");
    setTokenDecimals(DEFAULT_TOKEN_DECIMALS);
    setLoading(true);
  }, [publicKey?.toBase58(), connected]);

  const refreshBalances = useCallback(async (opts?: { quiet?: boolean }) => {
    if (!connected || !publicKey) {
      setSolBalanceLamports(0);
      setTokenBalanceRaw("0");
      setTokenDecimals(DEFAULT_TOKEN_DECIMALS);
      setLoading(false);
      return;
    }

    const startWallet = publicKey.toBase58();
    const startMint = mintAddress ?? null;
    const commitment = opts?.quiet ? "processed" : "confirmed";

    if (!opts?.quiet) setLoading(true);
    try {
      const sol = await connection.getBalance(publicKey, commitment);
      if (
        startWallet !== currentWalletKeyRef.current ||
        startMint !== currentMintKeyRef.current
      ) {
        console.log("[wallet] stale balance fetch ignored", {
          startWallet,
          currentWallet: currentWalletKeyRef.current,
          startMint,
          currentMint: currentMintKeyRef.current,
        });
        return;
      }
      if (!mintAddress) {
        if (!pendingTokenRef.current) setSolBalanceLamports(sol);
        setTokenBalanceRaw("0");
        setTokenDecimals(DEFAULT_TOKEN_DECIMALS);
        return;
      }

      if (opts?.quiet) {
        try {
          const mint = new PublicKey(mintAddress);
          const ata = getAssociatedTokenAddressSync(
            mint,
            publicKey,
            false,
            TOKEN_PROGRAM_ID
          );
          const { value } = await connection.getTokenAccountBalance(ata, "processed");
          if (
            startWallet !== currentWalletKeyRef.current ||
            startMint !== currentMintKeyRef.current
          ) {
            return;
          }
          if (pendingTokenRef.current && value.amount !== pendingTokenRef.current) {
            return;
          }
          pendingTokenRef.current = null;
          setSolBalanceLamports(sol);
          setTokenBalanceRaw(value.amount);
        } catch {
          /* ATA not visible yet — keep the optimistic balance */
        }
        return;
      }

      let mint: PublicKey;
      try {
        mint = new PublicKey(mintAddress);
      } catch {
        setTokenBalanceRaw("0");
        setTokenDecimals(DEFAULT_TOKEN_DECIMALS);
        return;
      }

      const mintAcct = await connection.getAccountInfo(mint, commitment);
      const tokenProgram = mintAcct?.owner.equals(TOKEN_2022_PROGRAM_ID)
        ? TOKEN_2022_PROGRAM_ID
        : TOKEN_PROGRAM_ID;
      let decimals = DEFAULT_TOKEN_DECIMALS;
      try {
        const mintData = await getMint(connection, mint, commitment, tokenProgram);
        decimals = mintData.decimals;
      } catch {
        decimals = DEFAULT_TOKEN_DECIMALS;
      }
      if (
        startWallet !== currentWalletKeyRef.current ||
        startMint !== currentMintKeyRef.current
      ) {
        return;
      }
      setTokenDecimals(decimals);

      const ata = getAssociatedTokenAddressSync(
        mint,
        publicKey,
        false,
        tokenProgram
      );
      try {
        const { value } = await connection.getTokenAccountBalance(ata, commitment);
        if (
          startWallet !== currentWalletKeyRef.current ||
          startMint !== currentMintKeyRef.current
        ) {
          console.log("[wallet] stale token balance fetch ignored", {
            startWallet,
            currentWallet: currentWalletKeyRef.current,
          });
          return;
        }
        if (pendingTokenRef.current && value.amount !== pendingTokenRef.current) {
          return;
        }
        pendingTokenRef.current = null;
        setSolBalanceLamports(sol);
        setTokenBalanceRaw(value.amount);
      } catch {
        if (
          startWallet !== currentWalletKeyRef.current ||
          startMint !== currentMintKeyRef.current ||
          pendingTokenRef.current
        ) {
          return;
        }
        setTokenBalanceRaw("0");
      }
    } finally {
      if (
        startWallet === currentWalletKeyRef.current &&
        startMint === currentMintKeyRef.current
      ) {
        setLoading(false);
      }
    }
  }, [connection, connected, publicKey, mintAddress]);

  useEffect(() => {
    void refreshBalances();
  }, [refreshBalances]);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          mint?: string;
          side?: string;
          sol_amount_raw?: string;
          token_amount_raw?: string;
        }>
      ).detail;
      if (!detail?.mint || !mintAddress || detail.mint !== mintAddress) return;
      const side = detail.side;
      let tokenDelta = BigInt(0);
      try {
        tokenDelta = BigInt(detail.token_amount_raw || "0");
      } catch {
        tokenDelta = BigInt(0);
      }
      const solDelta = Number(detail.sol_amount_raw || "0");
      if ((side === "buy" || side === "sell") && tokenDelta > BigInt(0)) {
        const curTok = BigInt(tokenRawRef.current || "0");
        const nextTok =
          side === "buy"
            ? curTok + tokenDelta
            : curTok > tokenDelta
              ? curTok - tokenDelta
              : BigInt(0);
        const solMove = Number.isFinite(solDelta) ? solDelta : 0;
        const nextSol =
          side === "buy"
            ? Math.max(0, solRef.current - solMove)
            : solRef.current + solMove;
        pendingTokenRef.current = nextTok.toString();
        tokenRawRef.current = nextTok.toString();
        solRef.current = nextSol;
        setTokenBalanceRaw(nextTok.toString());
        setSolBalanceLamports(nextSol);
        const gen = ++catchUpGen.current;
        void (async () => {
          for (let i = 0; i < 12; i += 1) {
            if (catchUpGen.current !== gen) return;
            await refreshBalances({ quiet: true });
            if (!pendingTokenRef.current) return;
            await new Promise((resolve) => setTimeout(resolve, 350));
          }
          if (catchUpGen.current !== gen) return;
          pendingTokenRef.current = null;
          await refreshBalances({ quiet: true });
        })();
        return;
      }
      void refreshBalances({ quiet: true });
    };
    if (typeof window === "undefined") return;
    window.addEventListener("tales:trade-complete", handler);
    return () => window.removeEventListener("tales:trade-complete", handler);
  }, [mintAddress, refreshBalances]);

  const solBalanceDisplay = (solBalanceLamports / 1e9).toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 6,
  });

   const tokenUi = Number(tokenBalanceRaw) / 10 ** tokenDecimals;
  const tokenBalanceDisplay = Number.isFinite(tokenUi)
    ? tokenUi.toLocaleString(undefined, {
        minimumFractionDigits: 0,
        maximumFractionDigits: 4,
      })
    : "0";

  return {
    solBalanceLamports,
    tokenBalanceRaw,
    tokenDecimals,
    solBalanceDisplay,
    tokenBalanceDisplay,
    loading,
    refreshBalances,
  };
}
