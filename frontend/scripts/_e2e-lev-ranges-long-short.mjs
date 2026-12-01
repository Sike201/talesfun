/**
 * E2E: isolated-leverage size bands + live long/short open+close across deposits.
 *
 *   npx tsx --env-file=.env.local scripts/_e2e-lev-ranges-long-short.mjs
 *   LIVE=1 npx tsx --env-file=.env.local scripts/_e2e-lev-ranges-long-short.mjs
 */
import assert from "node:assert/strict";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  fetchOmnipairUserPosition,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
} from "../src/lib/omnipairLending.ts";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap.ts";
import {
  maxLeverageFromBorrowHeadroom,
  estimateLongOpenFlows,
  estimateShortOpenFlows,
} from "../src/lib/leverageSizePreview.ts";
import {
  maxLeverageForMargin,
  sizeBasedMaxLeverage,
  sizeBasedInitialMargin,
  clampLeverage,
} from "../src/lib/poolMaxLeverage.ts";

const MINT = process.env.TEST_MINT || "5NY8fTbpfHYhfbxxtyAERd24K5CwUfCeyt2MNTVhxKpN";
const PAIR = process.env.TEST_PAIR || "AD9vQgBtGzQmRwjEcTtvAVHsUoqgAwnCi5pGZ4xaJ8zv";
const LIVE = process.env.LIVE === "1";

function kpWallet(kp) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async tx => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async txs => {
      for (const t of txs) t.partialSign(kp);
      return txs;
    },
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function tokUi(connection, mint, owner) {
  try {
    const ata = getAssociatedTokenAddressSync(new PublicKey(mint), owner);
    return Number(
      (await connection.getTokenAccountBalance(ata)).value.uiAmountString || 0
    );
  } catch {
    return 0;
  }
}

async function clearPos(connection, wallet, snapshot) {
  for (const direction of ["short", "long", "borrow"]) {
    const pos = await fetchOmnipairUserPosition({ connection, wallet, snapshot });
    if (!pos) return snapshot;
    try {
      await sendOmnipairClosePositionTx({
        connection,
        wallet,
        snapshot,
        direction,
        slippagePercent: 22,
      });
      await sleep(2000);
      const next = await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null);
      if (next.ok) snapshot = next.data;
    } catch {
      /* try next direction */
    }
  }
  return snapshot;
}

// ── Docs worked-example unit checks ──────────────────────────────────────
{
  const L = 10_000;
  const rows = [
    { c: 300, want: 10 },
    { c: 1_000, want: 8 },
    { c: 3_000, want: 6 },
  ];
  for (const { c, want } of rows) {
    const got = sizeBasedMaxLeverage({
      positionNotionalSol: c,
      referenceDepthSol: L,
    });
    console.log("[docs band]", { c, got, want });
    assert.ok(Math.abs(got - want) <= 0.2, `c=${c} expected ~${want}× got ${got}`);
  }
  const crowded = sizeBasedMaxLeverage({
    positionNotionalSol: 1_000,
    referenceDepthSol: L,
    sideBookCollateralSol: 2_000,
  });
  assert.ok(Math.abs(crowded - 5) <= 0.2, `crowded expected ~5× got ${crowded}`);
  const im = sizeBasedInitialMargin({
    positionNotionalSol: 300,
    referenceDepthSol: L,
  });
  assert.ok(Math.abs(im.im - 0.1) < 0.002, `IM floor 10% got ${im.im}`);
  // Margin solver: larger deposit → lower max
  const a = maxLeverageForMargin({ marginSol: 0.001, referenceDepthSol: 5 });
  const b = maxLeverageForMargin({ marginSol: 1, referenceDepthSol: 5 });
  assert.ok(a >= b, `tiny margin ${a}× must be ≥ large ${b}×`);
  console.log("[docs] OK", { crowded, tinyMargin: a, largeMargin: b });
}

const connection = new Connection(
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com",
  "confirmed"
);
const snapRes = await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null);
assert.ok(snapRes.ok, snapRes.message);
let snapshot = snapRes.data;
const protocol = snapshot.protocol ?? "v1";
console.log("[pool]", {
  protocol,
  spot: snapshot.spotPriceSol,
  utilSol: snapshot.utilizationSol,
  utilProj: snapshot.utilizationProject,
  reserveSol:
    Number(snapshot.virtualReserveSolRaw ?? snapshot.reserveSolRaw) / 1e9,
});

const deposits = [0.001, 0.01, 0.05, 0.1, 0.5, 1.0];
const longTable = [];
for (const m of deposits) {
  const maxLev = clampLeverage(
    maxLeverageFromBorrowHeadroom({
      direction: "long",
      marginUi: m,
      snapshot,
      protocol,
    }),
    10
  );
  const flows = estimateLongOpenFlows({
    snapshot,
    marginSol: m,
    leverage: maxLev,
    protocol,
  });
  longTable.push({
    depositSol: m,
    sliderMax: +maxLev.toFixed(1),
    previewEff: +flows.effectiveLeverage.toFixed(2),
    borrowSol: +flows.borrowSol.toFixed(4),
  });
}
console.log("[long ranges]");
console.table(longTable);
assert.ok(
  longTable[0].sliderMax >= longTable[longTable.length - 1].sliderMax,
  "tiny deposit must allow ≥ max lev than 1 SOL"
);
assert.ok(
  longTable[0].sliderMax >= 4.5,
  `0.001 SOL should unlock high lev, got ${longTable[0].sliderMax}`
);

const spot = snapshot.spotPriceSol;
const shortTable = [];
for (const solNotional of [0.01, 0.05, 0.1]) {
  const marginTok = spot > 0 ? solNotional / spot : 0;
  const maxLev = clampLeverage(
    maxLeverageFromBorrowHeadroom({
      direction: "short",
      marginUi: marginTok,
      snapshot,
      protocol,
    }),
    10
  );
  const flows = estimateShortOpenFlows({
    snapshot,
    marginTokenUi: marginTok,
    leverage: maxLev,
    protocol,
  });
  shortTable.push({
    solNotional,
    marginTok: Math.round(marginTok),
    sliderMax: +maxLev.toFixed(1),
    previewEff: +flows.effectiveLeverage.toFixed(2),
  });
}
console.log("[short ranges]");
console.table(shortTable);

if (!LIVE) {
  console.log("Dry-run complete. Set LIVE=1 to open+close on-chain.");
  process.exit(0);
}

const exc = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON))
);
const wallet = kpWallet(exc);
snapshot = (await clearPos(connection, wallet, snapshot)) || snapshot;

// Live long at tiny margin — target inside fillable band (V1 CF loops).
{
  snapshot = (await clearPos(connection, wallet, snapshot)) || snapshot;
  await sleep(1500);
  snapshot = (await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null)).data;
  const marginSol = 0.012;
  const maxLev = clampLeverage(
    maxLeverageFromBorrowHeadroom({
      direction: "long",
      marginUi: marginSol,
      snapshot,
      protocol,
    }),
    10
  );
  const target = clampLeverage(
    Math.min(maxLev, Math.max(2.2, +(maxLev * 0.75).toFixed(1))),
    maxLev
  );
  console.log("[live long] opening", { marginSol, maxLev, target });
  const opened = await sendOmnipairLeverageStepTx({
    connection,
    wallet,
    snapshot,
    direction: "long",
    marginUi: marginSol,
    leverage: target,
    slippagePercent: 14,
  });
  await sleep(3000);
  snapshot = (await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null)).data;
  const pos = await fetchOmnipairUserPosition({ connection, wallet, snapshot });
  assert.ok(pos, "long position missing after open");
  const debtRaw = NATIVE_MINT.equals(pos.token0) ? pos.debt0Raw : pos.debt1Raw;
  const debtSol = Number(debtRaw.toString()) / 1e9;
  const eff = 1 + debtSol / marginSol;
  console.log("[live long] filled", {
    sigs: opened.sigs?.length,
    debtSol: +debtSol.toFixed(4),
    eff: +eff.toFixed(2),
    target,
  });
  assert.ok(eff >= 1.4, `long eff lev too low: ${eff}`);
  await sendOmnipairClosePositionTx({
    connection,
    wallet,
    snapshot,
    direction: "long",
    slippagePercent: 22,
  });
  await sleep(3000);
  snapshot = (await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null)).data;
  console.log("[live long] closed");
}

// Live short: buy a fresh bag, margin ≈ 0.012 SOL notional (well under wallet).
{
  snapshot = (await clearPos(connection, wallet, snapshot)) || snapshot;
  const buySol = 0.04;
  await sendOmnipairSwapTx({
    connection,
    wallet,
    snapshot,
    side: "buy",
    amountUi: buySol,
    slippagePercent: 14,
  });
  await sleep(3000);
  snapshot = (await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null)).data;
  const tokBal = await tokUi(connection, MINT, wallet.publicKey);
  const spotNow = Math.max(snapshot.spotPriceSol, 1e-18);
  const wantSol = 0.012;
  const marginTok = Math.min(tokBal * 0.35, wantSol / spotNow);
  assert.ok(marginTok > 0 && marginTok <= tokBal, "short margin exceeds wallet");
  const maxLev = clampLeverage(
    maxLeverageFromBorrowHeadroom({
      direction: "short",
      marginUi: marginTok,
      snapshot,
      protocol,
    }),
    10
  );
  // Stay inside fillable band; V1 recursive short is cash+CF limited.
  const target = clampLeverage(Math.min(maxLev, Math.max(2, maxLev * 0.85)), maxLev);
  console.log("[live short] opening", {
    tokBal: Math.round(tokBal),
    marginTok: Math.round(marginTok),
    marginSolApprox: +(marginTok * spotNow).toFixed(4),
    maxLev,
    target,
  });
  const opened = await sendOmnipairLeverageStepTx({
    connection,
    wallet,
    snapshot,
    direction: "short",
    marginUi: marginTok,
    leverage: target,
    slippagePercent: 14,
  });
  await sleep(3000);
  snapshot = (await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null)).data;
  const pos = await fetchOmnipairUserPosition({ connection, wallet, snapshot });
  assert.ok(pos, "short position missing after open");
  console.log("[live short] filled", { sigs: opened.sigs?.length, target });
  await sendOmnipairClosePositionTx({
    connection,
    wallet,
    snapshot,
    direction: "short",
    slippagePercent: 22,
  });
  await sleep(2500);
  console.log("[live short] closed");
}

console.log("E2E long/short ranges PASSED");
