/**
 * Open tiny long + short on test69, compare sync/live close quotes vs wallet delta.
 */
import fs from "node:fs";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  fetchDuskPoolSnapshot,
  sendDuskOpenLeverageTx,
  sendDuskCloseLeverageTx,
  quoteDuskCloseFromPosition,
  quoteDuskCloseLive,
} from "../src/lib/duskMarket.ts";

const MINT = new PublicKey(
  process.env.PROBE_MINT || "92ut93oxD3gFWD8ckCsnSoqcGqD6yhDWZcuHmYExz4uq"
);
const MARKET = new PublicKey(
  process.env.PROBE_MARKET || "8NT9iXMeAHF6kZxsgHK7coUzhLt3GpFPqRVYQQ4JRetW"
);
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const connection = new Connection(RPC, "confirmed");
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

const SOL_USD = 140;
const report = { mint: MINT.toBase58(), market: MARKET.toBase58(), checks: [] };

function check(id, ok, detail) {
  report.checks.push({ id, ok, detail });
  console.log(ok ? "PASS" : "FAIL", id, detail ?? "");
}

const snapRes = await fetchDuskPoolSnapshot(
  connection,
  MARKET.toBase58(),
  MINT.toBase58(),
  kp.publicKey
);
if (!snapRes.ok) throw new Error(snapRes.message);
const snapshot = snapRes.data;
console.log("spot", snapshot.spotPriceSol, "protocol", snapshot.protocol);

async function roundTrip(direction, marginUi, leverage) {
  console.log("\n===", direction, "margin", marginUi, "x", leverage, "===");
  const opened = await sendDuskOpenLeverageTx({
    connection,
    wallet,
    snapshot,
    direction,
    marginUi,
    leverage,
    slippagePercent: 15,
  });
  console.log("opened", {
    positionId: opened.positionId,
    debtRaw: opened.debtRaw?.toString(),
    lev: leverage,
  });

  const syncQ = quoteDuskCloseFromPosition({
    direction,
    leverage,
    marginUi,
    entrySpotSol: snapshot.spotPriceSol,
    debtRaw: opened.debtRaw?.toString(),
    snapshot,
    slippagePercent: 8,
    solUsd: SOL_USD,
    markSpotSol: snapshot.spotPriceSol,
  });
  const liveQ = await quoteDuskCloseLive({
    connection,
    wallet,
    snapshot,
    direction,
    positionId: opened.positionId,
    owner: kp.publicKey,
    marginUi,
    leverage,
    entrySpotSol: snapshot.spotPriceSol,
    debtRaw: opened.debtRaw?.toString(),
    slippagePercent: 8,
    solUsd: SOL_USD,
    markSpotSol: snapshot.spotPriceSol,
  });
  console.log("sync quote", {
    receive: syncQ.receiveUi,
    pnlUsd: syncQ.realizedPnlUsd,
    impact: syncQ.priceImpactPct,
    debt: syncQ.debtUi,
  });
  console.log("live quote", {
    receive: liveQ.receiveUi,
    pnlUsd: liveQ.realizedPnlUsd,
    impact: liveQ.priceImpactPct,
    debt: liveQ.debtUi,
    marginCost: liveQ.marginCostUi,
  });

  const balBefore =
    direction === "long"
      ? await connection.getBalance(kp.publicKey, "confirmed")
      : 0;
  const closed = await sendDuskCloseLeverageTx({
    connection,
    wallet,
    snapshot,
    direction,
    positionId: new PublicKey(opened.positionId),
    slippagePercent: 8,
  });
  let actualReceive = closed.receivedUi ?? 0;
  if (direction === "long" && !(actualReceive > 0)) {
    const balAfter = await connection.getBalance(kp.publicKey, "confirmed");
    const delta = (balAfter - balBefore) / LAMPORTS_PER_SOL;
    if (delta > 0.001) actualReceive = delta;
  }
  console.log("actual receive", actualReceive, closed.receivedSymbol);

  const liveErr = Math.abs(liveQ.receiveUi - actualReceive);
  const syncErr = Math.abs(syncQ.receiveUi - actualReceive);
  check(
    `${direction}_live_vs_wallet`,
    liveErr <= Math.max(0.02, actualReceive * 0.15),
    { live: liveQ.receiveUi, actual: actualReceive, err: liveErr, pnlUsd: liveQ.realizedPnlUsd }
  );
  check(
    `${direction}_live_better_than_sync`,
    liveErr <= syncErr + 0.01,
    { liveErr, syncErr }
  );
  // Near-immediate close should be near break-even (fees eat a little).
  check(
    `${direction}_pnl_near_zero`,
    Math.abs(liveQ.realizedPnlUsd) < 8,
    { pnlUsd: liveQ.realizedPnlUsd, marginUi }
  );
  return { syncQ, liveQ, actualReceive };
}

try {
  await roundTrip("long", 0.05, 1.5);
  // Short needs project tokens — skip if wallet has none; try tiny anyway.
  try {
    await roundTrip("short", 50_000, 1.5);
  } catch (e) {
    console.warn("short skipped/failed", e instanceof Error ? e.message : e);
    check("short_roundtrip", false, String(e instanceof Error ? e.message : e));
  }
} catch (e) {
  console.error(e);
  check("fatal", false, String(e instanceof Error ? e.message : e));
}

const out =
  "/Users/Bubble/Desktop/higherdotrun/frontend/.e2e-tmp/close-pnl-accuracy.json";
fs.mkdirSync(
  "/Users/Bubble/Desktop/higherdotrun/frontend/.e2e-tmp",
  { recursive: true }
);
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log("\nwrote", out);
const failed = report.checks.filter((c) => !c.ok);
process.exit(failed.length ? 1 : 0);
