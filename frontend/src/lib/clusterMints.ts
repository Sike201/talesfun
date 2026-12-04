import { PublicKey } from "@solana/web3.js";
import { getTokenStatePDA } from "@/lib/program";
import { getServerConnection } from "@/lib/serverConnection";
import { readThrough } from "@/lib/readCache";

/** Mints whose launchpad token account exists on the RPC this deployment uses. */
export async function mintsOnThisCluster(mints: string[]): Promise<Set<string>> {
  const unique = [...new Set(mints.map((m) => m.trim()).filter(Boolean))].sort();
  if (unique.length === 0) return new Set();
  // Membership barely changes. A homepage full of visitors should not each
  // re-read every token account.
  const present = await readThrough(
    "cluster-mints",
    unique.join(","),
    120_000,
    () => readMints(unique)
  );
  return new Set(present);
}

async function readMints(unique: string[]): Promise<string[]> {
  const present = new Set<string>();

  const pairs: { mint: string; pda: PublicKey }[] = [];
  for (const mint of unique) {
    try {
      pairs.push({ mint, pda: getTokenStatePDA(new PublicKey(mint))[0] });
    } catch {
      // Skip malformed mint strings.
    }
  }

  const connection = getServerConnection();
  for (let i = 0; i < pairs.length; i += 100) {
    const chunk = pairs.slice(i, i + 100);
    const infos = await connection.getMultipleAccountsInfo(
      chunk.map((row) => row.pda)
    );
    infos.forEach((info, idx) => {
      if (info) present.add(chunk[idx]!.mint);
    });
  }
  return [...present];
}
