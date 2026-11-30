/**
 * Dry-run a long open against a wallet that already holds the token.
 * Asserts Phantom's view: SOL debited, existing token bag NOT swept.
 * Never signs or broadcasts.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairLeverageStepTx } from "../src/lib/omnipairLending";

const MINT = "9udgnATZQ9o3VxKa5Z8M1Na8kYwe67ACSgc8bEBjPhrD";
const PAIR = "6RnGEqPyvvrYbJHKTzuaVqdfWD67k9NS8emzfkejdNky";

async function main() {
  const rpc =
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");
  const mint = new PublicKey(MINT);
  const largest = await connection.getTokenLargestAccounts(mint);
  let owner: PublicKey | null = null;
  let preTok = BigInt(0);
  for (const acct of largest.value) {
    if (BigInt(acct.amount) < BigInt(1_000_000)) continue;
    const info = await connection.getParsedAccountInfo(acct.address);
    const parsed = info.value?.data;
    if (!parsed || !("parsed" in parsed)) continue;
    const cand = new PublicKey(parsed.parsed.info.owner as string);
    if (!PublicKey.isOnCurve(cand.toBytes())) continue;
    const sol = await connection.getBalance(cand);
    if (sol < 15_000_000) continue;
    owner = cand;
    preTok = BigInt(parsed.parsed.info.tokenAmount.amount as string);
    break;
  }
  if (!owner) throw new Error("no on-curve holder with SOL + tokens");
  const preSol = await connection.getBalance(owner);
  console.log("holder", owner.toBase58(), {
    preTok: preTok.toString(),
    preSol,
  });

  const snap = await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null);
  if (!snap.ok) throw new Error(snap.message);

  const wallet = {
    publicKey: owner,
    signTransaction: async <T,>(tx: T) => tx,
    signAllTransactions: async <T,>(txs: T[]) => txs,
  } as AnchorWallet;

  const { preview } = await sendOmnipairLeverageStepTx({
    connection,
    wallet,
    snapshot: snap.data,
    direction: "long",
    marginUi: 0.01,
    leverage: 1.2,
    slippagePercent: 8,
    dryRun: true,
  });
  if (!preview) throw new Error("no preview");
  console.log("phantom preview", {
    err: preview.err,
    tokenDelta: preview.tokenDelta.toString(),
    solDelta: preview.solDelta.toString(),
    tokenUi: Number(preview.tokenDelta) / 1e6,
    solUi: Number(preview.solDelta) / 1e9,
  });

  if (preview.err) {
    console.error("SIM FAILED", preview.err);
    process.exit(1);
  }
  // Must not sweep the existing bag (the bug was tokenDelta ≈ −preTok).
  const steal = preview.tokenDelta < BigInt(-10_000);
  // Must not leave a meaningful leftover bag either.
  const leftover = preview.tokenDelta > BigInt(10_000);
  const spentSol = preview.solDelta < BigInt(-1_000_000);
  if (steal || leftover || !spentSol) {
    console.error("ASSERT", { steal, leftover, spentSol });
    process.exit(1);
  }
  console.log("PASS long open nets ~0 tokens and debits SOL only");
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
