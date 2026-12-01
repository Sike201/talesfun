/**
 * Prove:
 *  1) V2 size-based max leverage (smaller size → higher lev)
 *  2) Short close quote residual is TOKEN (debt asset), not SOL
 *  3) Live EXC short close on LIQ6468 leaves Borrow token coll intact
 *     and credits TOKEN residual only (no project-coll withdrawal).
 *
 *   npx tsx --env-file=.env.local scripts/test-isolated-short-close.mjs
 *   RUN_CLOSE=1 npx tsx --env-file=.env.local scripts/test-isolated-short-close.mjs
 */
import assert from "node:assert/strict";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  sizeBasedMaxLeverage,
  sizeBasedInitialMargin,
  maxLeverageForMargin,
  poolMaxLeverage,
} from "../src/lib/poolMaxLeverage.ts";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  fetchOmnipairUserPosition,
  quoteOmnipairClosePosition,
  sendOmnipairClosePositionTx,
} from "../src/lib/omnipairLending.ts";

const MINT = process.env.TEST_MINT || "5NY8fTbpfHYhfbxxtyAERd24K5CwUfCeyt2MNTVhxKpN";
const PAIR = process.env.TEST_PAIR || "AD9vQgBtGzQmRwjEcTtvAVHsUoqgAwnCi5pGZ4xaJ8zv";
const RUN_CLOSE = process.env.RUN_CLOSE === "1";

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

async function tokBal(connection, mint, owner) {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  try {
    const b = await connection.getTokenAccountBalance(ata);
    return BigInt(b.value.amount);
  } catch {
    return 0n;
  }
}

// ── 1) Size-based leverage unit checks (Omnipair docs worked example) ──
{
  const L = 10_000;
  const tiny = sizeBasedMaxLeverage({ positionNotionalSol: 300, referenceDepthSol: L });
  const mid = sizeBasedMaxLeverage({ positionNotionalSol: 1_000, referenceDepthSol: L });
  const large = sizeBasedMaxLeverage({ positionNotionalSol: 3_000, referenceDepthSol: L });
  console.log("[size-lev]", { tiny, mid, large });
  assert.ok(tiny >= mid, "smaller size must allow >= leverage than mid");
  assert.ok(mid >= large, "mid size must allow >= leverage than large");
  assert.ok(tiny >= 9.5 && tiny <= 10, `tiny≈10× got ${tiny}`);
  assert.ok(large <= 6.1 && large >= 5.5, `large≈6× got ${large}`);
  // Crowding: c=1000 onto E=2000 → IM 20% → 5× (docs row 4).
  const crowded = sizeBasedMaxLeverage({
    positionNotionalSol: 1_000,
    referenceDepthSol: L,
    sideBookCollateralSol: 2_000,
  });
  assert.ok(crowded <= 5.1 && crowded >= 4.5, `crowded≈5× got ${crowded}`);
  // Margin solver: deposit m, collateral c≈m·L must still meet IM.
  const mTiny = maxLeverageForMargin({ marginSol: 30, referenceDepthSol: L });
  assert.ok(mTiny >= 9.5, `margin 30 on L=10k → ~10× got ${mTiny}`);
  const mLarge = maxLeverageForMargin({ marginSol: 500, referenceDepthSol: L });
  assert.ok(mLarge < mTiny, "larger margin must unlock lower max than tiny");
  const imCheck = sizeBasedInitialMargin({
    positionNotionalSol: 300,
    referenceDepthSol: L,
  });
  assert.ok(imCheck.im >= 0.099 && imCheck.im <= 0.101, `IM≈10% got ${imCheck.im}`);
  // Tiny deposit vs thin pool must still unlock high size-based max (not CF-flattened).
  const tinyThin = poolMaxLeverage(2.5, {
    marginSol: 0.01,
    referenceDepthSol: 2.5,
    utilization: 0.3,
  });
  assert.ok(tinyThin >= 9.5, `0.01 SOL margin on 2.5 SOL depth → ~10× got ${tinyThin}`);
  const mixed = poolMaxLeverage(5, {
    positionNotionalSol: 300,
    referenceDepthSol: L,
  });
  assert.equal(mixed, tiny, "poolMaxLeverage follows size bands (no CF flatten)");
  console.log("[size-lev] OK", { mixed, tinyThin, crowded, mTiny, mLarge });
}

const exc = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON))
);
const connection = new Connection(
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com",
  "confirmed"
);
const wallet = kpWallet(exc);

const snapRes = await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null);
assert.ok(snapRes.ok, snapRes.message || "snapshot failed");
const snapshot = snapRes.data;
const pos = await fetchOmnipairUserPosition({ connection, wallet, snapshot });
assert.ok(pos, "EXC has no on-chain position on this mint");

const projectIs0 = pos.token0.equals(snapshot.projectMint);
const debtTok = projectIs0 ? pos.debt0Raw : pos.debt1Raw;
const debtSol = NATIVE_MINT.equals(pos.token0) ? pos.debt0Raw : pos.debt1Raw;
const collSol = NATIVE_MINT.equals(pos.token0) ? pos.collateral0 : pos.collateral1;
const collTok = projectIs0 ? pos.collateral0 : pos.collateral1;
console.log("[pos]", {
  debtTok: debtTok.toString(),
  debtSol: debtSol.toString(),
  collSol: collSol.toString(),
  collTok: collTok.toString(),
});
assert.ok(debtTok > 0n, "expected short token debt on EXC");
assert.ok(collTok > 0n && debtSol > 0n, "expected sibling Borrow leg (token coll + SOL debt)");

const q = quoteOmnipairClosePosition({
  pos,
  snapshot,
  direction: "short",
  slippagePercent: 8,
  solUsd: 73,
  totalSupply: 1e9,
});
console.log("[quote short]", q);
assert.equal(q.receiveSymbol, "TOKEN", "short residual must be debt token");
assert.equal(q.debtSymbol, "TOKEN");
assert.equal(q.collateralSymbol, "SOL");
assert.ok(q.receiveUi >= 0, "residual tokens >= 0");

if (!RUN_CLOSE) {
  console.log(
    "\nQuote + size checks passed. Re-run with RUN_CLOSE=1 to execute isolated short close on EXC."
  );
  process.exit(0);
}

const tokBefore = await tokBal(connection, snapshot.projectMint, exc.publicKey);
const solBefore = await connection.getBalance(exc.publicKey, "confirmed");
const collTokBefore = collTok;

const result = await sendOmnipairClosePositionTx({
  connection,
  wallet,
  snapshot,
  direction: "short",
  slippagePercent: 12,
});
console.log("[close result]", result);

const after = await fetchOmnipairUserPosition({ connection, wallet, snapshot });
const tokAfter = await tokBal(connection, snapshot.projectMint, exc.publicKey);
const solAfter = await connection.getBalance(exc.publicKey, "confirmed");

assert.equal(result.receivedSymbol, "TOKEN", "close must report TOKEN residual");
assert.ok((after ? (projectIs0 ? after.debt0Raw : after.debt1Raw) : 0n) === 0n, "short debt cleared");

if (after) {
  const afterCollTok = projectIs0 ? after.collateral0 : after.collateral1;
  const afterDebtSol = NATIVE_MINT.equals(after.token0)
    ? after.debt0Raw
    : after.debt1Raw;
  console.log("[after borrow leg]", {
    collTok: afterCollTok.toString(),
    debtSol: afterDebtSol.toString(),
  });
  assert.ok(
    afterCollTok > 0n,
    "Borrow token collateral must remain after isolated short close"
  );
  assert.ok(afterDebtSol > 0n, "Borrow SOL debt must remain");
  // Token coll should not have been fully withdrawn
  assert.ok(
    afterCollTok >= (collTokBefore * 95n) / 100n,
    "Borrow coll must not be drained by short close"
  );
}

const tokDelta = Number(tokAfter - tokBefore) / 10 ** (snapshot.projectTokenDecimals || 6);
const solDelta = (solAfter - solBefore) / 1e9;
console.log("[wallet deltas]", { tokDelta, solDelta, receivedUi: result.receivedUi });
assert.ok(tokDelta > 0 || (result.receivedUi ?? 0) > 0, "must receive TOKEN residual");
// Allow small SOL fee burn; reject large SOL credit from unwinding short as SOL.
assert.ok(
  solDelta < 0.05,
  `short close must not credit meaningful SOL residual (solDelta=${solDelta})`
);

console.log("\n✅ isolated short close OK");
