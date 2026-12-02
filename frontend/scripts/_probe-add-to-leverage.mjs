/**
 * Open long → add to same PDA → close quote vs wallet.
 *   npx tsx --env-file=.env.local scripts/_probe-add-to-leverage.mjs
 */
import fs from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  fetchDuskPoolSnapshot,
  sendDuskOpenLeverageTx,
  sendDuskAddToLeverageTx,
  sendDuskCloseLeverageTx,
  quoteDuskCloseLive,
} from "../src/lib/duskMarket.ts";

const MINT = new PublicKey("92ut93oxD3gFWD8ckCsnSoqcGqD6yhDWZcuHmYExz4uq");
const MARKET = new PublicKey("8NT9iXMeAHF6kZxsgHK7coUzhLt3GpFPqRVYQQ4JRetW");
const connection = new Connection(
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com",
  "confirmed"
);
const kp = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(
      fs.readFileSync(
        process.env.HOME + "/.config/solana/phantom.json",
        "utf8"
      )
    )
  )
);
const wallet = {
  publicKey: kp.publicKey,
  signTransaction: async (tx) => {
    if (tx.sign && tx.message) {
      tx.sign([kp]);
      return tx;
    }
    tx.partialSign(kp);
    return tx;
  },
  signAllTransactions: async (txs) => {
    for (const tx of txs) {
      if (tx.sign && tx.message) tx.sign([kp]);
      else tx.partialSign(kp);
    }
    return txs;
  },
};

const snap = await fetchDuskPoolSnapshot(
  connection,
  MARKET.toBase58(),
  MINT.toBase58(),
  kp.publicKey
);
if (!snap.ok) throw new Error(snap.message);
const snapshot = snap.data;

console.log("1) open long 0.04 @ 1.4x");
const opened = await sendDuskOpenLeverageTx({
  connection,
  wallet,
  snapshot,
  direction: "long",
  marginUi: 0.04,
  leverage: 1.4,
  slippagePercent: 15,
});
console.log("opened", opened.positionId, "debt", opened.debtRaw.toString());

console.log("2) add to same position 0.03");
const added = await sendDuskAddToLeverageTx({
  connection,
  wallet,
  snapshot,
  direction: "long",
  positionId: opened.positionId,
  marginUi: 0.03,
  leverage: 1.4,
  slippagePercent: 15,
});
console.log(
  "added debt",
  added.debtRaw.toString(),
  "coll",
  added.collateralRaw?.toString()
);

const q = await quoteDuskCloseLive({
  connection,
  wallet,
  snapshot,
  direction: "long",
  positionId: opened.positionId,
  owner: kp.publicKey,
  marginUi: 0.07,
  leverage: 1.4,
  entrySpotSol: snapshot.spotPriceSol,
  solUsd: 140,
  markSpotSol: snapshot.spotPriceSol,
});
console.log("close quote receive", q.receiveUi, "pnl", q.realizedPnlUsd);

const closed = await sendDuskCloseLeverageTx({
  connection,
  wallet,
  snapshot,
  direction: "long",
  positionId: new PublicKey(opened.positionId),
  slippagePercent: 8,
});
console.log("actual receive", closed.receivedUi);
const err = Math.abs((q.receiveUi || 0) - (closed.receivedUi || 0));
const ok = err < 0.025 && (q.receiveUi || 0) > 0.01;
console.log(ok ? "PASS add+close" : "FAIL add+close", { err, receive: q.receiveUi });
process.exit(ok ? 0 : 1);
