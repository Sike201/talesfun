/**
 * Prove long wallet debit math vs Phantom net (collateral − buyback).
 *   npx tsx --env-file=.env.local scripts/devnet-check-long-debit.ts
 */
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { poolSafeCf } from "../src/lib/poolMaxLeverage";
import { fetchOmnipairUserPosition } from "../src/lib/omnipairLending";
import { estimateLongOpenTokenFlows } from "../src/lib/leverageSizePreview";

const ROOT = path.resolve(__dirname, "..");
const meta = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".e2e-tmp/talesfun-test-mint.json"), "utf8")
);
const MARGIN_UI = Number(process.env.MARGIN_UI || "21077561");
const LEV = Number(process.env.LEV || "1.8");
const PHANTOM_NET = Number(process.env.PHANTOM_NET || "14541553.8");

async function main() {
  const conn = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL!,
    "confirmed"
  );
  const payer = Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(
        fs.readFileSync(
          path.join(process.env.HOME!, ".config/solana/phantom.json"),
          "utf8"
        )
      )
    )
  );
  const wallet = {
    publicKey: payer.publicKey,
    signTransaction: async <T extends { partialSign: (k: Keypair) => void }>(
      tx: T
    ) => {
      tx.partialSign(payer);
      return tx;
    },
    signAllTransactions: async <
      T extends { partialSign: (k: Keypair) => void },
    >(
      txs: T[]
    ) => {
      txs.forEach(t => t.partialSign(payer));
      return txs;
    },
  };

  const snap = await fetchOmnipairPoolSnapshot(
    conn,
    meta.gammPool,
    meta.mint,
    null
  );
  if (!snap.ok) throw new Error(snap.message);
  const s = snap.data;
  const dec = s.projectTokenDecimals;

  const pos = await fetchOmnipairUserPosition({
    connection: conn,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wallet: wallet as any,
    snapshot: s,
  });
  const haveColl = pos
    ? pos.token0.equals(s.projectMint)
      ? pos.collateral0
      : pos.collateral1
    : BigInt(0);
  const haveCollUi = Number(haveColl) / 10 ** dec;

  const flows = estimateLongOpenTokenFlows({
    snapshot: s,
    collateralUi: MARGIN_UI,
    leverage: LEV,
    existingCollateralUi: haveCollUi,
  });

  const oldDelta = Math.max(0, MARGIN_UI - haveCollUi);
  const deltaMatches =
    Math.abs(oldDelta - PHANTOM_NET) < 2 ||
    Math.abs(oldDelta - PHANTOM_NET) / PHANTOM_NET < 1e-6;
  const netErr = Math.abs(flows.netWalletDebitUi - PHANTOM_NET) / PHANTOM_NET;
  const netMatches = netErr < 0.02; // within 2% of screenshot / sim

  const out = {
    wallet: payer.publicKey.toBase58(),
    haveCollUi,
    collateralPostedUi: MARGIN_UI,
    oldStyleDeltaAdd: oldDelta,
    phantomNetScreenshot: PHANTOM_NET,
    deltaMatchesPhantomExactly: deltaMatches,
    preview: flows,
    netErrPct: +(netErr * 100).toFixed(3),
    netMatchesPhantomApprox: netMatches,
    diagnosis: deltaMatches
      ? "Phantom matches OLD delta(collateral − alreadyPosted)."
      : netMatches
        ? "PASS: Phantom ≈ NET (collateral − swap buyback)."
        : "FAIL: Neither exact delta nor approx net matched.",
  };
  console.log(JSON.stringify(out, null, 2));

  if (!netMatches && !deltaMatches) process.exit(2);
  if (!netMatches) process.exit(2);
  process.exit(0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
