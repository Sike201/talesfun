/**
 * Server-side Omnipair / Dusk bootstrap automation (keeper).
 *
 * **Requires a protocol-funded keypair** (`OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON`) that MUST equal
 * `NEXT_PUBLIC_PLATFORM_AUTHORITY`. Dusk binds `initializeMarket` payer as market operator, so this
 * wallet becomes the platform operator for every graduated market.
 *
 * After seeding, claimable srLP is transferred to the Solana incinerator (liquidity lock) — we never
 * call Omnipair remove_liquidity / withdraw, which would drain the pool.
 */
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  chainPhaseLabelFromTokenState,
  fetchMintRecordsNeedingOmnipairBootstrap,
  getReadOnlyProgram,
  getTokenStatePDA,
} from "@/lib/program";
import { sendBootstrapOmnipairPoolTx } from "@/lib/omnipairBootstrap";
import { syncGraduationMetricsForMint } from "@/lib/graduationMetrics";
import { getServerConnection } from "@/lib/serverConnection";

/** JSON array of 64 secret key bytes (same format as Solana CLI keypair export). */
export function loadBootstrapKeeperKeypair(): Keypair | null {
  const json = process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON?.trim();
  if (!json) return null;
  try {
    const arr = JSON.parse(json) as number[];
    if (!Array.isArray(arr) || arr.length < 64) return null;
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  } catch {
    return null;
  }
}

export function keeperKeypairToAnchorWallet(kp: Keypair): AnchorWallet {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => {
      if (tx instanceof VersionedTransaction) {
        tx.sign([kp]);
        return tx;
      }
      (tx as Transaction).partialSign(kp);
      return tx;
    },
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => {
      for (const t of txs) {
        if (t instanceof VersionedTransaction) {
          t.sign([kp]);
        } else {
          t.partialSign(kp);
        }
      }
      return txs;
    },
  } as AnchorWallet;
}

const bootstrapInFlight = new Set<string>();

export async function readOmnipairBootstrapStatus(
  connection: Connection,
  mint: PublicKey
): Promise<{ needs: boolean; symbol: string }> {
  const program = getReadOnlyProgram(connection);
  const [pda] = getTokenStatePDA(mint);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await (program.account as any).tokenState.fetch(pda);
  const symbol =
    typeof state.symbol === "string" && state.symbol.trim()
      ? state.symbol.trim()
      : "TKN";
  if (chainPhaseLabelFromTokenState(state) !== "graduated") {
    return { needs: false, symbol };
  }
  const gamm = state.gammPool as PublicKey;
  return { needs: gamm.equals(PublicKey.default), symbol };
}

export async function tokenNeedsOmnipairBootstrap(
  connection: Connection,
  mint: PublicKey
): Promise<boolean> {
  const status = await readOmnipairBootstrapStatus(connection, mint);
  return status.needs;
}

export type OmnipairBootstrapKeeperResult = {
  scanned: number;
  attempted: number;
  succeeded: { mint: string; signature: string }[];
  failed: { mint: string; error: string }[];
  skipped: string[];
};

let candidateCache: {
  at: number;
  rows: { mint: string; symbol: string }[];
} | null = null;

/** The full account scan is expensive. Reuse it for a minute and a half. */
async function bootstrapCandidates(connection: Connection) {
  if (candidateCache && Date.now() - candidateCache.at < 90_000) {
    return candidateCache.rows;
  }
  const rows = await fetchMintRecordsNeedingOmnipairBootstrap(connection);
  candidateCache = { at: Date.now(), rows };
  return rows;
}

function defaultLpUriBase(): string {
  const u =
    process.env.NEXT_PUBLIC_BASE_URL?.replace(/\/$/, "") ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "") ||
    "https://tales.fun";
  return u;
}

/**
 * Scans **on-chain** `token_state` (graduated + default `gamm_pool`), runs
 * `sendBootstrapOmnipairPoolTx` for up to `maxMints` tokens. Does not use Supabase
 * for candidate selection.
 *
 * Pass `mint` to open that token first. The graduating buy uses this so a newer
 * curve is not stuck behind an older one.
 */
export async function runOmnipairBootstrapKeeperCycle(options?: {
  maxMints?: number;
  mint?: string;
}): Promise<OmnipairBootstrapKeeperResult> {
  const kp = loadBootstrapKeeperKeypair();
  if (!kp) {
    throw new Error("OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON is not set or invalid");
  }

  const connection = getServerConnection();
  const wallet = keeperKeypairToAnchorWallet(kp);
  const maxMints = options?.maxMints ?? 5;

  const candidates = options?.mint
    ? [{ mint: options.mint, symbol: "" }]
    : await bootstrapCandidates(connection);

  const result: OmnipairBootstrapKeeperResult = {
    scanned: 0,
    attempted: 0,
    succeeded: [],
    failed: [],
    skipped: [],
  };

  const base = defaultLpUriBase();

  for (const row of candidates) {
    if (result.attempted >= maxMints) break;

    const mintStr = row.mint;
    let mint: PublicKey;
    try {
      mint = new PublicKey(mintStr);
    } catch {
      continue;
    }

    result.scanned += 1;

    if (bootstrapInFlight.has(mintStr)) {
      result.skipped.push(`${mintStr}:in_flight`);
      continue;
    }

    const status = await readOmnipairBootstrapStatus(connection, mint);
    if (!status.needs) {
      result.skipped.push(mintStr);
      continue;
    }

    result.attempted += 1;
    bootstrapInFlight.add(mintStr);
    const sym = (row.symbol || status.symbol).trim();
    const ticker = sym ? sym.replace(/[^a-zA-Z0-9]/g, "").slice(0, 10) || "TKN" : "TKN";
    const lpUri = `${base}/metadata/omnipair-lp?mint=${encodeURIComponent(mintStr)}`;

    try {
      console.info("[omnipair keeper] bootstrapping", { mint: mintStr, ticker, deployer: kp.publicKey.toBase58() });
      const sig = await sendBootstrapOmnipairPoolTx({
        connection,
        wallet,
        mint,
        ticker,
        lpUri,
      });
      await syncGraduationMetricsForMint({
        connection,
        mint,
        bootstrapSignature: sig,
      }).catch((e) => {
        console.warn("[omnipair keeper] graduation metrics sync failed", {
          mint: mintStr,
          error: e instanceof Error ? e.message : String(e),
        });
      });
      result.succeeded.push({ mint: mintStr, signature: sig });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn("[omnipair keeper] bootstrap failed", {
        mint: mintStr,
        error: msg,
        stack: e instanceof Error ? e.stack : undefined,
      });
      result.failed.push({ mint: mintStr, error: msg });
    } finally {
      bootstrapInFlight.delete(mintStr);
    }
  }

  return result;
}
