import { Connection, PublicKey } from "@solana/web3.js";
import { getTokenStatePDA } from "@/lib/program";

function clusterRpcUrl(): string {
  return (
    process.env.SOLANA_RPC_URL ||
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL ||
    "https://api.mainnet-beta.solana.com"
  );
}

/** Mints whose launchpad token account exists on the RPC this deployment uses. */
export async function mintsOnThisCluster(mints: string[]): Promise<Set<string>> {
  const unique = [...new Set(mints.map((m) => m.trim()).filter(Boolean))];
  const present = new Set<string>();
  if (unique.length === 0) return present;

  const pairs: { mint: string; pda: PublicKey }[] = [];
  for (const mint of unique) {
    try {
      pairs.push({ mint, pda: getTokenStatePDA(new PublicKey(mint))[0] });
    } catch {
      // Skip malformed mint strings.
    }
  }

  const connection = new Connection(clusterRpcUrl(), "confirmed");
  for (let i = 0; i < pairs.length; i += 100) {
    const chunk = pairs.slice(i, i + 100);
    const infos = await connection.getMultipleAccountsInfo(
      chunk.map((row) => row.pda)
    );
    infos.forEach((info, idx) => {
      if (info) present.add(chunk[idx]!.mint);
    });
  }
  return present;
}
