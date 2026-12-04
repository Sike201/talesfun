import { Connection, PublicKey } from "@solana/web3.js";
import { parseDuskActivityFromParsedTx } from "@/lib/duskActivity";
import { parseBondingTradeFromTx } from "@/lib/parseBondingTrade";
import { getSolVaultPDA, PROGRAM_ID } from "@/lib/program";

export type LiveChainTrade = {
  mint: string;
  signature: string;
  side: string;
  wallet: string;
  sol_amount_raw: string;
  token_amount_raw: string;
  price_sol: number;
  timestamp: string;
  source: "bonding" | "omnipair";
};

const DEFAULT_PUBKEY = PublicKey.default.toBase58();

/**
 * Newest confirmed buys/sells for a mint, straight from RPC.
 * Bonding fills are on the SOL vault. After the Dusk market is linked, swaps
 * are on that market account. Skips signatures already in `known`.
 */
export async function fetchNewChainTrades(
  connection: Connection,
  mint: string,
  market: string | null | undefined,
  known: Set<string>,
  limit = 12,
  /** Signatures from a log notification, parsed before signature-index lag. */
  hints: readonly string[] = []
): Promise<LiveChainTrade[]> {
  const mintPk = new PublicKey(mint);
  const [solVault] = getSolVaultPDA(mintPk);
  const addresses: PublicKey[] = [solVault];
  const marketPk =
    market && market !== DEFAULT_PUBKEY ? market : null;
  if (marketPk) {
    try {
      addresses.push(new PublicKey(marketPk));
    } catch {
      /* ignore a bad pool id */
    }
  }

  const sigLists = await Promise.all(
    addresses.map(address =>
      connection
        .getSignaturesForAddress(address, { limit }, "confirmed")
        .catch(() => [])
    )
  );
  const fresh = new Map<string, number | null>();
  for (const signature of hints) {
    if (signature && !known.has(signature)) fresh.set(signature, null);
  }
  for (const list of sigLists) {
    for (const info of list) {
      if (info.err || known.has(info.signature)) continue;
      if (!fresh.has(info.signature)) fresh.set(info.signature, info.blockTime ?? null);
    }
  }
  if (fresh.size === 0) return [];

  const signatures = [...fresh.keys()];
  const parsed: {
    signature: string;
    tx: Awaited<ReturnType<Connection["getParsedTransaction"]>>;
    blockTime: number | null;
  }[] = [];
  // One JSON-RPC batch per chunk. A loop of getParsedTransaction is a separate
  // HTTP call per signature and is what trips the rate limit on a fresh page.
  for (let i = 0; i < signatures.length; i += 8) {
    const batch = signatures.slice(i, i + 8);
    try {
      const txs = await connection.getParsedTransactions(batch, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      batch.forEach((signature, idx) => {
        const tx = txs[idx] ?? null;
        parsed.push({
          signature,
          tx,
          blockTime: fresh.get(signature) ?? null,
        });
        // A landed transaction that is not a trade should not be fetched again.
        if (tx) known.add(signature);
      });
    } catch {
      /* the next poll retries signatures that did not parse */
    }
  }

  const rows: LiveChainTrade[] = [];
  for (const item of parsed) {
    if (!item.tx?.meta || item.tx.meta.err) continue;
    const timestamp = new Date(
      (item.blockTime ?? item.tx.blockTime ?? Math.floor(Date.now() / 1000)) * 1000
    ).toISOString();

    const bonding = parseBondingTradeFromTx(item.tx, PROGRAM_ID, mint);
    if (bonding) {
      rows.push({
        mint,
        signature: item.signature,
        side: bonding.side,
        wallet: bonding.wallet,
        sol_amount_raw: bonding.sol_amount_raw,
        token_amount_raw: bonding.token_amount_raw,
        price_sol: bonding.price_sol,
        timestamp,
        source: "bonding",
      });
      continue;
    }

    if (!marketPk) continue;
    const dusk = parseDuskActivityFromParsedTx(item.tx, {
      mint,
      market: marketPk,
    });
    if (!dusk?.signature) continue;
    rows.push({
      mint,
      signature: dusk.signature,
      side: dusk.side,
      wallet: dusk.wallet,
      sol_amount_raw: dusk.sol_amount_raw || "0",
      token_amount_raw: dusk.token_amount_raw || "0",
      price_sol: dusk.price_sol,
      timestamp: dusk.timestamp || timestamp,
      source: "omnipair",
    });
  }

  rows.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return rows;
}
