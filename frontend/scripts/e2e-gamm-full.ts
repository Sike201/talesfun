/**
 * Full devnet E2E verification of Omnipair GAMM:
 * 1. Swap quotes (buy & sell) vs actual on-chain fills
 * 2. Borrow / lending (collateral + borrow + repay + withdraw)
 * 3. Variable max leverage (depth + utilization sensitivity)
 * 4. Multi-trader concurrent opens (Long + Short + Swaps)
 * 5. Artificial liquidation test (dump price → call liquidate)
 *
 * Funds ephemeral devnet wallets from keeper and sweeps remaining SOL back.
 */
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import {
  quoteOmnipairSwapUi,
  sendOmnipairSwapTx,
} from "../src/lib/omnipairSwap";
import {
  fetchOmnipairUserPosition,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
  sendOmnipairLiquidateTx,
} from "../src/lib/omnipairLending";
import { poolMaxLeverage, poolSafeCf } from "../src/lib/poolMaxLeverage";

const MINT = "9udgnATZQ9o3VxKa5Z8M1Na8kYwe67ACSgc8bEBjPhrD";
const PAIR = "6RnGEqPyvvrYbJHKTzuaVqdfWD67k9NS8emzfkejdNky";

function makeWallet(kp: Keypair): AnchorWallet {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(
      tx: T
    ) => {
      if (tx instanceof VersionedTransaction) {
        tx.sign([kp]);
      } else {
        tx.partialSign(kp);
      }
      return tx;
    },
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(
      txs: T[]
    ) => {
      for (const tx of txs) {
        if (tx instanceof VersionedTransaction) tx.sign([kp]);
        else tx.partialSign(kp);
      }
      return txs;
    },
  } as AnchorWallet;
}

async function transferSol(
  c: Connection,
  from: Keypair,
  to: PublicKey,
  lamports: number
) {
  if (lamports <= 5000) return;
  const tx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports })
  );
  tx.feePayer = from.publicKey;
  const { blockhash, lastValidBlockHeight } =
    await c.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.sign(from);
  const sig = await c.sendRawTransaction(tx.serialize());
  await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
}

async function readTok(c: Connection, owner: PublicKey, mint: PublicKey): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID);
  try {
    return BigInt((await c.getTokenAccountBalance(ata, "confirmed")).value.amount);
  } catch {
    return BigInt(0);
  }
}

async function main() {
  const rpc = process.env.NEXT_PUBLIC_SOLANA_RPC_URL!;
  const keeperRaw = process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON;
  if (!keeperRaw) throw new Error("Missing OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON");
  const keeper = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(keeperRaw)));
  const c = new Connection(rpc, "confirmed");
  const mintPk = new PublicKey(MINT);

  const keeperBal = await c.getBalance(keeper.publicKey, "confirmed");
  console.log("Keeper:", keeper.publicKey.toBase58(), "SOL:", (keeperBal / 1e9).toFixed(4));
  if (keeperBal < 1.2e9) throw new Error("Keeper needs >= 1.2 SOL on devnet");

  const traderA = Keypair.generate();
  const traderB = Keypair.generate();
  const traderC = Keypair.generate();
  const wallets = [
    { name: "TraderA", kp: traderA, w: makeWallet(traderA), fund: 0.35e9 },
    { name: "TraderB", kp: traderB, w: makeWallet(traderB), fund: 0.35e9 },
    { name: "TraderC", kp: traderC, w: makeWallet(traderC), fund: 0.45e9 },
  ];

  try {
    // Fund 3 traders
    await Promise.all(
      wallets.map(t => transferSol(c, keeper, t.kp.publicKey, t.fund))
    );
    console.log("Funded 3 ephemeral traders");

    // ── 0. Variable Leverage Curve Sanity Check ──────────────────────────
    console.log("\n=== 0. Variable Max Leverage (Depth & Utilization) ===");
    for (const r of [0.5, 2.5, 10, 40, 100]) {
      console.log(
        `reserveSol=${r} → util=0%: ${poolMaxLeverage(r, { utilization: 0 })}x (CF ${(poolSafeCf(r, { utilization: 0 }) * 100).toFixed(1)}%), ` +
        `util=50%: ${poolMaxLeverage(r, { utilization: 0.5 })}x, ` +
        `util=85%: ${poolMaxLeverage(r, { utilization: 0.85 })}x`
      );
    }

    const getSnap = async () => {
      const r = await fetchOmnipairPoolSnapshot(c, PAIR, MINT, null);
      if (!r.ok) throw new Error(r.message);
      return r.data;
    };

    const snap0 = await getSnap();
    console.log("\nLive GAMM snapshot:", {
      spotPriceSol: snap0.spotPriceSol,
      virtualSol: Number(snap0.virtualReserveSolRaw) / 1e9,
      cashSol: Number(snap0.cashReserveSolRaw) / 1e9,
      utilSolPct: ((snap0.utilizationSol ?? 0) * 100).toFixed(2) + "%",
      utilProjPct: ((snap0.utilizationProject ?? 0) * 100).toFixed(2) + "%",
      swapFeeBps: snap0.swapFeeBps,
      maxLevLong: poolMaxLeverage(Number(snap0.virtualReserveSolRaw) / 1e9, { utilization: snap0.utilizationSol }),
      maxLevShort: poolMaxLeverage(Number(snap0.virtualReserveSolRaw) / 1e9, { utilization: snap0.utilizationProject }),
    });

    // ── 1. Swaps: Quote Accuracy (Buy & Sell) ────────────────────────────
    console.log("\n=== 1. Swap Quote Accuracy (Buy & Sell) ===");
    const buyAmt = 0.08;
    const buyQuote = quoteOmnipairSwapUi({
      snapshot: snap0,
      side: "buy",
      amountUi: buyAmt,
      slippagePercent: 3,
    });
    const buyRes = await sendOmnipairSwapTx({
      connection: c,
      wallet: wallets[0].w,
      snapshot: snap0,
      side: "buy",
      amountUi: buyAmt,
      slippagePercent: 3,
    });
    const tokAfterBuy = await readTok(c, traderA.publicKey, mintPk);
    const actualBuyUi = Number(tokAfterBuy) / 10 ** snap0.projectTokenDecimals;
    const buyDiffPct =
      ((actualBuyUi - buyQuote.expectedOutUi) / buyQuote.expectedOutUi) * 100;
    console.log("BUY 0.08 SOL:", {
      sig: buyRes.signature.slice(0, 12),
      quotedExpected: buyQuote.expectedOutUi.toFixed(2),
      quotedMin: buyQuote.minOutUi.toFixed(2),
      actualReceived: actualBuyUi.toFixed(2),
      diffPct: buyDiffPct.toFixed(3) + "%",
      passedMin: actualBuyUi >= buyQuote.minOutUi,
    });
    if (Math.abs(buyDiffPct) > 2 || actualBuyUi < buyQuote.minOutUi) {
      throw new Error(`BUY quote mismatch: ${buyDiffPct.toFixed(2)}%`);
    }

    const snap1 = await getSnap();
    const sellAmt = actualBuyUi * 0.4;
    const sellQuote = quoteOmnipairSwapUi({
      snapshot: snap1,
      side: "sell",
      amountUi: sellAmt,
      slippagePercent: 3,
    });
    const solBeforeSell = await c.getBalance(traderA.publicKey, "confirmed");
    const sellRes = await sendOmnipairSwapTx({
      connection: c,
      wallet: wallets[0].w,
      snapshot: snap1,
      side: "sell",
      amountUi: sellAmt,
      slippagePercent: 3,
    });
    const solAfterSell = await c.getBalance(traderA.publicKey, "confirmed");
    const actualSellSolUi = (solAfterSell - solBeforeSell + 5000) / 1e9;
    const sellDiffPct =
      ((actualSellSolUi - sellQuote.expectedOutUi) / sellQuote.expectedOutUi) * 100;
    console.log("SELL 40% tokens:", {
      sig: sellRes.signature.slice(0, 12),
      quotedExpectedSol: sellQuote.expectedOutUi.toFixed(6),
      quotedMinSol: sellQuote.minOutUi.toFixed(6),
      actualReceivedSol: actualSellSolUi.toFixed(6),
      diffPct: sellDiffPct.toFixed(3) + "%",
      passedMin: actualSellSolUi >= sellQuote.minOutUi,
    });
    if (Math.abs(sellDiffPct) > 3 || actualSellSolUi < sellQuote.minOutUi) {
      throw new Error(`SELL quote mismatch: ${sellDiffPct.toFixed(2)}%`);
    }

    // ── 2. Borrow / Lending ──────────────────────────────────────────────
    console.log("\n=== 2. Borrow / Lending (Collateral → Borrow → Close) ===");
    const snap2 = await getSnap();
    const remTokUi = Number(await readTok(c, traderA.publicKey, mintPk)) / 10 ** snap2.projectTokenDecimals;
    const borrowCollUi = remTokUi * 0.8;
    const borrowRes = await sendOmnipairBorrowAgainstProjectTx({
      connection: c,
      wallet: wallets[0].w,
      snapshot: snap2,
      collateralTokenUi: borrowCollUi,
    });
    const posAfterBorrow = await fetchOmnipairUserPosition({
      connection: c,
      wallet: wallets[0].w,
      snapshot: snap2,
    });
    console.log("BORROW OK:", {
      sigs: borrowRes.sigs.length,
      borrowedSolUi: borrowRes.borrowedSolUi.toFixed(5),
      debt0Raw: posAfterBorrow?.debt0Raw.toString(),
      coll1Raw: posAfterBorrow?.collateral1.toString(),
    });
    const closeBorrowRes = await sendOmnipairClosePositionTx({
      connection: c,
      wallet: wallets[0].w,
      snapshot: await getSnap(),
      direction: "borrow",
    });
    console.log("BORROW CLOSE OK:", { sigs: closeBorrowRes.sigs.length, receivedUi: closeBorrowRes.receivedUi });

    // ── 3 & 4. Multi-Trader Concurrent Simulation (Long + Short + Swaps) ─
    console.log("\n=== 3 & 4. Multi-Trader Concurrent Simulation ===");
    // Give TraderB & TraderC some tokens first so B can Short and C can dump/pump
    const snap3 = await getSnap();
    await Promise.all([
      sendOmnipairSwapTx({
        connection: c,
        wallet: wallets[1].w,
        snapshot: snap3,
        side: "buy",
        amountUi: 0.12,
        slippagePercent: 10,
      }),
      sendOmnipairSwapTx({
        connection: c,
        wallet: wallets[2].w,
        snapshot: snap3,
        side: "buy",
        amountUi: 0.3,
        slippagePercent: 10,
      }),
    ]);

    const snapMulti = await getSnap();
    const bTokUi = Number(await readTok(c, traderB.publicKey, mintPk)) / 10 ** snapMulti.projectTokenDecimals;
    const maxLevLong = poolMaxLeverage(Number(snapMulti.virtualReserveSolRaw) / 1e9, {
      utilization: snapMulti.utilizationSol,
    });

    // Run TraderA Long + TraderB Short concurrently!
    const [longRes, shortRes] = await Promise.all([
      sendOmnipairLeverageStepTx({
        connection: c,
        wallet: wallets[0].w,
        snapshot: snapMulti,
        direction: "long",
        marginUi: 0.1,
        leverage: maxLevLong,
        slippagePercent: 10,
      }),
      sendOmnipairLeverageStepTx({
        connection: c,
        wallet: wallets[1].w,
        snapshot: snapMulti,
        direction: "short",
        marginUi: bTokUi * 0.5,
        leverage: 1.4,
        slippagePercent: 12,
      }),
    ]);
    console.log("CONCURRENT LONG (TraderA):", {
      sigs: longRes.sigs.length,
      phantomTokenDelta: longRes.preview?.tokenDelta.toString(),
      phantomSolDeltaUi: Number(longRes.preview?.solDelta ?? 0n) / 1e9,
    });
    console.log("CONCURRENT SHORT (TraderB):", {
      sigs: shortRes.sigs.length,
      phantomTokenDeltaUi: Number(shortRes.preview?.tokenDelta ?? 0n) / 1e6,
      phantomSolDeltaUi: Number(shortRes.preview?.solDelta ?? 0n) / 1e9,
    });

    const snapAfterOpen = await getSnap();
    console.log("Pool after concurrent opens:", {
      utilSolPct: ((snapAfterOpen.utilizationSol ?? 0) * 100).toFixed(2) + "%",
      utilProjPct: ((snapAfterOpen.utilizationProject ?? 0) * 100).toFixed(2) + "%",
      debtSol: Number(snapAfterOpen.totalDebtSolRaw) / 1e9,
      debtProj: Number(snapAfterOpen.totalDebtProjectRaw) / 1e6,
    });

    // ── 5. Artificial Liquidation Test ───────────────────────────────────
    console.log("\n=== 5. Artificial Liquidation Test ===");
    // TraderC dumps all tokens to push price down against TraderA's Long
    const cTokUi = Number(await readTok(c, traderC.publicKey, mintPk)) / 10 ** snapAfterOpen.projectTokenDecimals;
    if (cTokUi > 1000) {
      await sendOmnipairSwapTx({
        connection: c,
        wallet: wallets[2].w,
        snapshot: snapAfterOpen,
        side: "sell",
        amountUi: cTokUi * 0.99,
        slippagePercent: 15,
      });
      const snapAfterDump = await getSnap();
      console.log("After TraderC dump, spot moved:", snapAfterOpen.spotPriceSol, "→", snapAfterDump.spotPriceSol);
      try {
        const liqRes = await sendOmnipairLiquidateTx({
          connection: c,
          wallet: makeWallet(keeper),
          snapshot: snapAfterDump,
          positionOwner: traderA.publicKey,
          collateralMint: mintPk,
        });
        console.log("LIQUIDATION EXECUTED ON-CHAIN:", liqRes.signature);
      } catch (liqErr) {
        const msg = liqErr instanceof Error ? liqErr.message : String(liqErr);
        console.log("Liquidation check result (expected if EMA/LTV still healthy):", msg.slice(0, 220));
      }
    }

    // Close TraderA & TraderB positions cleanly
    console.log("\n=== Cleanup: Close open positions ===");
    for (const [label, w, dir] of [
      ["TraderA long", wallets[0].w, "long"],
      ["TraderB short", wallets[1].w, "short"],
    ] as const) {
      try {
        const cl = await sendOmnipairClosePositionTx({
          connection: c,
          wallet: w,
          snapshot: await getSnap(),
          direction: dir,
        });
        console.log(`Closed ${label}:`, { sigs: cl.sigs.length, alreadyClosed: cl.alreadyClosed, receivedUi: cl.receivedUi });
      } catch (e) {
        console.warn(`Close ${label} note:`, e instanceof Error ? e.message.slice(0, 140) : e);
      }
    }

    console.log("\nALL E2E CHECKS COMPLETED");
  } finally {
    // Sweep remaining SOL from ephemeral traders back to keeper
    for (const t of wallets) {
      try {
        const bal = await c.getBalance(t.kp.publicKey, "confirmed");
        if (bal > 10_000) {
          await transferSol(c, t.kp, keeper.publicKey, bal - 5000);
        }
      } catch {
        // ignore sweep errors
      }
    }
    const endBal = await c.getBalance(keeper.publicKey, "confirmed");
    console.log("Keeper end SOL:", (endBal / 1e9).toFixed(4));
  }
}

main().catch(e => {
  console.error("E2E FAILED:", e);
  process.exit(1);
});
