import {
  Connection,
  PublicKey,
  type ParsedTransactionWithMeta,
} from "@solana/web3.js";
import { parseBondingTradeFromTx } from "@/lib/bondingIndexer";
import { PROGRAM_ID } from "@/lib/program";
import { parseOmnipairSwapMetaFromTx } from "@/lib/omnipairIndexer";
import { OMNIPAIR_PROGRAM_ID } from "@/lib/omnipairProgram";
import { omnipairSwapFillFromParsedTx } from "@/lib/omnipairSwap";
import {
  isCanonicalTradeSide,
  type CanonicalTradeRow,
  type CanonicalTradeSide,
} from "@/lib/persistCanonicalTrade";

const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const AMOUNT_RE = /^\d{1,20}$/;
/** 10 million SOL in lamports. Real fills are far below this. */
const MAX_SOL_LAMPORTS = BigInt("10000000000000000");

type SubmittedTrade = {
  mint: string;
  signature: string;
  side: string;
  sol_amount_raw: string;
  token_amount_raw: string;
  timestamp: string;
  wallet: string;
  price_sol: number;
  source: "bonding" | "omnipair";
};

function accountKeys(
  tx: ParsedTransactionWithMeta
): { pubkey: string; signer: boolean }[] {
  return tx.transaction.message.accountKeys.map((k) => {
    if (typeof k === "string") return { pubkey: k, signer: false };
    return { pubkey: k.pubkey.toBase58(), signer: Boolean(k.signer) };
  });
}

export function confirmedTxReferencesMint(
  tx: ParsedTransactionWithMeta,
  mint: string
): boolean {
  if (accountKeys(tx).some((k) => k.pubkey === mint)) return true;
  const balances = [
    ...(tx.meta?.preTokenBalances ?? []),
    ...(tx.meta?.postTokenBalances ?? []),
  ];
  return balances.some((b) => b.mint === mint);
}

function tokenDelta(
  tx: ParsedTransactionWithMeta,
  owner: string,
  mint: string
): bigint {
  const pre = tx.meta?.preTokenBalances ?? [];
  const post = tx.meta?.postTokenBalances ?? [];
  const amount = (
    rows: typeof pre
  ): bigint => {
    const row = rows.find((b) => b.mint === mint && b.owner === owner);
    try {
      return BigInt(row?.uiTokenAmount?.amount ?? "0");
    } catch {
      return BigInt(0);
    }
  };
  return amount(post) - amount(pre);
}

const WSOL_MINT = "So11111111111111111111111111111111111111112";

function absBig(n: bigint): bigint {
  return n < BigInt(0) ? -n : n;
}

function lamportDelta(
  tx: ParsedTransactionWithMeta,
  keys: { pubkey: string }[],
  owner: string
): bigint {
  const idx = keys.findIndex((k) => k.pubkey === owner);
  if (idx < 0) return BigInt(0);
  const pre = BigInt(tx.meta?.preBalances?.[idx] ?? 0);
  const post = BigInt(tx.meta?.postBalances?.[idx] ?? 0);
  return post - pre;
}

/**
 * Dusk swaps wrap SOL, trade, then close the WSOL account, so the net WSOL
 * balance is often zero. Token movement plus the wallet's SOL movement still
 * bounds the fill. Client SOL is kept only when it is within a few percent of
 * that movement (platform fee and rent); otherwise the chain figure is stored.
 */
function verifiedSpotFromBalances(
  tx: ParsedTransactionWithMeta,
  keys: { pubkey: string }[],
  wallet: string,
  mint: string,
  claimedSol: string
): { side: "buy" | "sell"; sol_amount_raw: string; token_amount_raw: string } | null {
  const tok = tokenDelta(tx, wallet, mint);
  if (tok === BigInt(0)) return null;
  const wsol = absBig(tokenDelta(tx, wallet, WSOL_MINT));
  const lams = absBig(lamportDelta(tx, keys, wallet));
  const observed = wsol > lams ? wsol : lams;
  if (observed <= BigInt(20_000)) return null;
  let sol = AMOUNT_RE.test(claimedSol) ? BigInt(claimedSol) : observed;
  const ceiling = observed + (observed * BigInt(3)) / BigInt(100) + BigInt(2_000_000);
  if (sol <= BigInt(0) || sol > ceiling || sol > MAX_SOL_LAMPORTS) sol = observed;
  if (sol > MAX_SOL_LAMPORTS) return null;
  return {
    side: tok > BigInt(0) ? "buy" : "sell",
    sol_amount_raw: sol.toString(),
    token_amount_raw: absBig(tok).toString(),
  };
}

function priceFromAmounts(solRaw: string, tokenRaw: string): number {
  try {
    const sol = Number(BigInt(solRaw)) / 1e9;
    const tok = Number(BigInt(tokenRaw)) / 1e9;
    if (!(tok > 0) || !Number.isFinite(sol)) return 0;
    const price = sol / tok;
    return Number.isFinite(price) && price >= 0 && price < 1e12 ? price : 0;
  } catch {
    return 0;
  }
}

async function loadConfirmedTx(
  connection: Connection,
  signature: string
): Promise<ParsedTransactionWithMeta | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const tx = await connection.getParsedTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (tx?.meta && !tx.meta.err) return tx;
    if (tx?.meta?.err) return null;
    await new Promise((r) => setTimeout(r, 350));
  }
  return null;
}

function chainRow(
  partial: Omit<CanonicalTradeRow, "signature" | "timestamp" | "price_sol"> & {
    price_sol?: number;
  },
  tx: ParsedTransactionWithMeta,
  signature: string
): CanonicalTradeRow {
  const blockTime = tx.blockTime;
  const timestamp =
    typeof blockTime === "number"
      ? new Date(blockTime * 1000).toISOString()
      : new Date().toISOString();
  const price =
    partial.price_sol && partial.price_sol > 0
      ? partial.price_sol
      : priceFromAmounts(partial.sol_amount_raw, partial.token_amount_raw);
  return {
    ...partial,
    signature,
    timestamp,
    price_sol: price,
  };
}

/**
 * Rebuild a public trade write from the confirmed transaction.
 * Buy and sell amounts come from the chain. Other activity rows must reference
 * a confirmed transaction signed by the claimed wallet, and cannot overwrite a
 * row that is already stored.
 */
export async function verifySubmittedTrade(
  connection: Connection,
  body: SubmittedTrade
): Promise<
  | { ok: true; row: CanonicalTradeRow; overwrite: boolean }
  | { ok: false; status: number; error: string }
> {
  if (!SIG_RE.test(body.signature)) {
    return { ok: false, status: 400, error: "Invalid trade signature" };
  }
  let mintPk: PublicKey;
  let walletPk: PublicKey;
  try {
    mintPk = new PublicKey(body.mint);
    walletPk = new PublicKey(body.wallet);
  } catch {
    return { ok: false, status: 400, error: "Invalid trade payload" };
  }
  if (!isCanonicalTradeSide(body.side)) {
    return { ok: false, status: 400, error: "Invalid trade payload" };
  }

  const tx = await loadConfirmedTx(connection, body.signature);
  if (!tx) {
    return { ok: false, status: 422, error: "Transaction not confirmed" };
  }
  const mint = mintPk.toBase58();
  if (!confirmedTxReferencesMint(tx, mint)) {
    return { ok: false, status: 422, error: "Transaction does not include this mint" };
  }

  const bonding = parseBondingTradeFromTx(tx, PROGRAM_ID, mint);
  if (bonding && (bonding.sol_amount_raw !== "0" || bonding.token_amount_raw !== "0")) {
    return {
      ok: true,
      overwrite: true,
      row: chainRow(bonding, tx, body.signature),
    };
  }

  const swap = parseOmnipairSwapMetaFromTx(tx, OMNIPAIR_PROGRAM_ID, mint);
  if (swap) {
    const fill = omnipairSwapFillFromParsedTx(
      tx,
      new PublicKey(swap.userB58),
      mintPk
    );
    if (fill) {
      return {
        ok: true,
        overwrite: true,
        row: chainRow(
          {
            mint,
            side: swap.side,
            wallet: swap.userB58,
            sol_amount_raw: fill.sol_amount_raw,
            token_amount_raw: fill.token_amount_raw,
            price_sol: fill.price_sol,
            source: "omnipair",
          },
          tx,
          body.signature
        ),
      };
    }
  }

  const keys = accountKeys(tx);
  const wallet = walletPk.toBase58();
  if (!keys.some((k) => k.pubkey === wallet && k.signer)) {
    return { ok: false, status: 422, error: "Wallet did not sign this transaction" };
  }

  const claimedSide = body.side as CanonicalTradeSide;
  if (claimedSide === "buy" || claimedSide === "sell") {
    const spot = verifiedSpotFromBalances(tx, keys, wallet, mint, body.sol_amount_raw);
    if (!spot) {
      return { ok: false, status: 422, error: "Swap amounts could not be verified" };
    }
    return {
      ok: true,
      overwrite: true,
      row: chainRow(
        {
          mint,
          side: spot.side,
          wallet,
          sol_amount_raw: spot.sol_amount_raw,
          token_amount_raw: spot.token_amount_raw,
          source: body.source === "bonding" ? "bonding" : "omnipair",
        },
        tx,
        body.signature
      ),
    };
  }

  if (!AMOUNT_RE.test(body.sol_amount_raw) || !AMOUNT_RE.test(body.token_amount_raw)) {
    return { ok: false, status: 400, error: "Invalid trade payload" };
  }
  let solRaw: bigint;
  try {
    solRaw = BigInt(body.sol_amount_raw);
  } catch {
    return { ok: false, status: 400, error: "Invalid trade payload" };
  }
  if (solRaw > MAX_SOL_LAMPORTS) {
    return { ok: false, status: 400, error: "Invalid trade payload" };
  }
  const moved =
    tokenDelta(tx, walletPk.toBase58(), mint) !== BigInt(0) ||
    tokenDelta(tx, walletPk.toBase58(), "So11111111111111111111111111111111111111112") !==
      BigInt(0);
  const lamports = (() => {
    const idx = keys.findIndex((k) => k.pubkey === walletPk.toBase58());
    if (idx < 0) return BigInt(0);
    const pre = BigInt(tx.meta?.preBalances?.[idx] ?? 0);
    const post = BigInt(tx.meta?.postBalances?.[idx] ?? 0);
    return post - pre;
  })();
  if (!moved && lamports > BigInt(-20_000) && lamports < BigInt(20_000)) {
    return { ok: false, status: 422, error: "Transaction does not move this token" };
  }
  if (!Number.isFinite(body.price_sol) || body.price_sol < 0 || body.price_sol >= 1e12) {
    return { ok: false, status: 400, error: "Invalid trade payload" };
  }

  const blockTime = tx.blockTime;
  return {
    ok: true,
    overwrite: false,
    row: {
      mint,
      signature: body.signature,
      side: claimedSide,
      sol_amount_raw: body.sol_amount_raw,
      token_amount_raw: body.token_amount_raw,
      timestamp:
        typeof blockTime === "number"
          ? new Date(blockTime * 1000).toISOString()
          : body.timestamp || new Date().toISOString(),
      wallet: walletPk.toBase58(),
      price_sol: body.price_sol,
      source: body.source,
    },
  };
}
