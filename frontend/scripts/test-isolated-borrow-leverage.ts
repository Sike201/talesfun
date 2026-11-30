/**
 * Live devnet verification for:
 *   1. Closing Borrow returns 100% of deposited $TALES tokens back to wallet (no swap!).
 *   2. Simultaneous Borrow + Leverage Long on the SAME wallet, isolated partial close of Borrow
 *      (returns Borrow's tokens while leaving Long intact on-chain), then closing Long (leaves
 *      returned Borrow tokens untouched!).
 *   3. Simultaneous Borrow + Leverage Short on the SAME wallet, closing Short leaves Borrow
 *      intact, then closing Borrow returns deposited tokens.
 *   4. Sweeps remaining SOL back to EXC keeper.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  fetchOmnipairUserPosition,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
} from "../src/lib/omnipairLending";

function loadEnv() {
  const p = path.resolve(__dirname, "../.env.local");
  const raw = fs.readFileSync(p, "utf8");
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    if (!process.env[k]) process.env[k] = v;
  }
}
loadEnv();

const RPC = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const TALES_MINT = new PublicKey("9VhC6TeLC82h6Zb4CRqgUfstkPFCnU4Ds9nbw6tVqeZz");
const TALES_PAIR = new PublicKey("9yeaAQd52QtLqbNCTdnAu8YkE627GsfPqeWR647yrYzg");

function kpWallet(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction>(tx: T): Promise<T> => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async <T extends Transaction[]>(txs: T): Promise<T> => {
      for (const tx of txs) tx.partialSign(kp);
      return txs;
    },
  };
}

async function tokBal(connection: Connection, owner: PublicKey): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(TALES_MINT, owner);
  try {
    return (await getAccount(connection, ata)).amount;
  } catch {
    return BigInt(0);
  }
}

async function snap(connection: Connection) {
  const r = await fetchOmnipairPoolSnapshot(
    connection,
    TALES_PAIR.toBase58(),
    TALES_MINT.toBase58(),
    null
  );
  if (!r.ok) throw new Error(r.message);
  return r.data;
}

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const keeper = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON!))
  );
  // Use trader[0] from /tmp/tales-stress-traders.json so keypair is persisted
  const traders: Keypair[] = JSON.parse(
    fs.readFileSync("/tmp/tales-stress-traders.json", "utf8")
  ).map((sk: number[]) => Keypair.fromSecretKey(Uint8Array.from(sk)));
  const trader = traders[0];
  const w = kpWallet(trader);

  const keeperBefore = await connection.getBalance(keeper.publicKey);
  console.log(
    `[init] Keeper ${(keeperBefore / LAMPORTS_PER_SOL).toFixed(4)} SOL | Trader ${trader.publicKey.toBase58()}`
  );

  // Fund trader with 0.25 SOL
  {
    const bal = await connection.getBalance(trader.publicKey);
    const need = Math.round(0.25 * LAMPORTS_PER_SOL) - bal;
    if (need > 10_000) {
      const tx = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: keeper.publicKey,
          toPubkey: trader.publicKey,
          lamports: need,
        })
      );
      await sendAndConfirmTransaction(connection, tx, [keeper], {
        commitment: "confirmed",
      });
    }
  }

  try {
    // Ensure clean slate on trader[0] before running tests
    {
      const s0 = await snap(connection);
      const p0 = await fetchOmnipairUserPosition({ connection, wallet: w as any, snapshot: s0 });
      if (p0) {
        const pIs0 = p0.token0.equals(TALES_MINT);
        const dSol = pIs0 ? p0.debt1Raw : p0.debt0Raw;
        const cProj = pIs0 ? p0.collateral0 : p0.collateral1;
        if (dSol > BigInt(0) || cProj > BigInt(0)) {
          await sendOmnipairClosePositionTx({ connection, wallet: w as any, snapshot: s0, direction: "borrow" });
        }
      }
    }

    // Acquire $TALES tokens
    let s = await snap(connection);
    await sendOmnipairSwapTx({
      connection,
      wallet: w as any,
      snapshot: s,
      side: "buy",
      amountUi: 0.06,
      slippagePercent: 6,
    });
    const bag0 = await tokBal(connection, trader.publicKey);
    console.log(`[setup] Acquired ${(Number(bag0) / 1e6).toFixed(2)} $TALES`);

    // ─── TEST 1: Borrow Close returns 100% of deposited tokens (NO swap!) ───
    console.log("\n--- TEST 1: Borrow Close Returns Deposited Tokens ---");
    s = await snap(connection);
    const coll1Ui = (Number(bag0) / 1e6) * 0.5;
    const borrow1Sol = Math.max(0.005, coll1Ui * s.spotPriceSol * 0.35);
    const b1 = await sendOmnipairBorrowAgainstProjectTx({
      connection,
      wallet: w as any,
      snapshot: s,
      collateralTokenUi: coll1Ui,
      borrowSolUi: borrow1Sol,
    });
    const bagAfterBorrow1 = await tokBal(connection, trader.publicKey);
    console.log(
      `  Deposited ${(Number(b1.addedCollateralRaw) / 1e6).toFixed(2)} TALES, borrowed ${b1.borrowedSolUi.toFixed(4)} SOL`
    );

    s = await snap(connection);
    const cl1 = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "borrow",
    });
    const bagAfterClose1 = await tokBal(connection, trader.publicKey);
    const returned1 = bagAfterClose1 - bagAfterBorrow1;
    console.log(
      `  Closed Borrow -> receivedSymbol=${cl1.receivedSymbol}, returned ${(Number(returned1) / 1e6).toFixed(2)} TALES (deposited ${(Number(b1.addedCollateralRaw) / 1e6).toFixed(2)})`
    );
    if (cl1.receivedSymbol !== "TOKEN") {
      throw new Error(`Expected receivedSymbol=TOKEN, got ${cl1.receivedSymbol}`);
    }
    if (returned1 < b1.addedCollateralRaw) {
      throw new Error(
        `Did NOT get deposited tokens back! deposited=${b1.addedCollateralRaw} returned=${returned1}`
      );
    }
    console.log("  ✅ [PASS] TEST 1: Got 100% of deposited $TALES back!");

    // ─── TEST 2: Simultaneous Borrow + Leverage Long (Isolated Partial Close) ───
    console.log("\n--- TEST 2: Simultaneous Borrow + Leverage Long (Isolated) ---");
    s = await snap(connection);
    const coll2Ui = (Number(bagAfterClose1) / 1e6) * 0.4;
    const borrow2Sol = Math.max(0.005, coll2Ui * s.spotPriceSol * 0.3);
    const b2 = await sendOmnipairBorrowAgainstProjectTx({
      connection,
      wallet: w as any,
      snapshot: s,
      collateralTokenUi: coll2Ui,
      borrowSolUi: borrow2Sol,
    });
    const b2DebtRaw = BigInt(Math.floor(b2.borrowedSolUi * 1e9));
    console.log(
      `  Opened Borrow: coll=${(Number(b2.addedCollateralRaw) / 1e6).toFixed(2)} TALES, debt=${b2.borrowedSolUi.toFixed(4)} SOL`
    );

    // Now open a 1.5x Leverage Long ON THE SAME WALLET while Borrow is open!
    s = await snap(connection);
    const l2 = await sendOmnipairLeverageStepTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      marginUi: 0.03,
      leverage: 1.5,
      slippagePercent: 8,
    });
    console.log(
      `  Opened 1.5x Long alongside Borrow! coll=${(Number(l2.collateralRaw ?? 0n) / 1e6).toFixed(2)} TALES, debt=${(Number(l2.debtRaw ?? 0n) / 1e9).toFixed(4)} SOL`
    );

    // Close ONLY the Borrow loan (passing targetCollateralRaw & targetDebtRaw)
    const tokBeforePartialBorrowClose = await tokBal(connection, trader.publicKey);
    s = await snap(connection);
    const clB2 = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "borrow",
      targetCollateralRaw: b2.addedCollateralRaw,
      targetDebtRaw: b2DebtRaw,
    });
    const tokAfterPartialBorrowClose = await tokBal(connection, trader.publicKey);
    const returned2 = tokAfterPartialBorrowClose - tokBeforePartialBorrowClose;
    console.log(
      `  Closed ONLY Borrow -> returned ${(Number(returned2) / 1e6).toFixed(2)} TALES (symbol=${clB2.receivedSymbol})`
    );
    if (returned2 < b2.addedCollateralRaw) {
      throw new Error(
        `Isolated Borrow close did not return tokens! expected=${b2.addedCollateralRaw} got=${returned2}`
      );
    }

    // Verify Long is STILL OPEN on-chain!
    const posAfterBorrowClose = await fetchOmnipairUserPosition({
      connection,
      wallet: w as any,
      snapshot: s,
    });
    if (!posAfterBorrowClose) throw new Error("Expected Long to remain open on-chain!");
    const pIs0 = posAfterBorrowClose.token0.equals(TALES_MINT);
    const remColl = pIs0
      ? posAfterBorrowClose.collateral0
      : posAfterBorrowClose.collateral1;
    console.log(
      `  Verified Long still open on-chain! remaining coll=${(Number(remColl) / 1e6).toFixed(2)} TALES`
    );
    if (remColl <= BigInt(0)) {
      throw new Error("Isolated Borrow close accidentally wiped out the open Long!");
    }

    // Now close the remaining Leverage Long
    s = await snap(connection);
    await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      slippagePercent: 10,
    });
    const tokAfterLongClose = await tokBal(connection, trader.publicKey);
    if (tokAfterLongClose < tokAfterPartialBorrowClose) {
      throw new Error("Closing Long ate into the returned Borrow tokens!");
    }
    console.log(
      "  ✅ [PASS] TEST 2: Simultaneous Borrow + Long isolated cleanly & returned Borrow tokens!"
    );

    // ─── TEST 3: Simultaneous Borrow + Leverage Short (Disjoint Legs) ───
    console.log("\n--- TEST 3: Simultaneous Borrow + Leverage Short (Isolated) ---");
    s = await snap(connection);
    const coll3Ui = (Number(tokAfterLongClose) / 1e6) * 0.35;
    const borrow3Sol = Math.max(0.004, coll3Ui * s.spotPriceSol * 0.3);
    const b3 = await sendOmnipairBorrowAgainstProjectTx({
      connection,
      wallet: w as any,
      snapshot: s,
      collateralTokenUi: coll3Ui,
      borrowSolUi: borrow3Sol,
    });
    console.log(
      `  Opened Borrow: coll=${(Number(b3.addedCollateralRaw) / 1e6).toFixed(2)} TALES`
    );

    const remTokForShort = await tokBal(connection, trader.publicKey);
    const shortMarginUi = (Number(remTokForShort) / 1e6) * 0.5;
    s = await snap(connection);
    await sendOmnipairLeverageStepTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "short",
      marginUi: shortMarginUi,
      leverage: 1.3,
      slippagePercent: 8,
    });
    console.log(`  Opened 1.3x Short alongside Borrow!`);

    // Close ONLY Short first
    s = await snap(connection);
    await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "short",
      slippagePercent: 12,
    });
    const posAfterShortClose = await fetchOmnipairUserPosition({
      connection,
      wallet: w as any,
      snapshot: s,
    });
    const remBorrowColl = posAfterShortClose
      ? posAfterShortClose.token0.equals(TALES_MINT)
        ? posAfterShortClose.collateral0
        : posAfterShortClose.collateral1
      : BigInt(0);
    if (remBorrowColl < b3.addedCollateralRaw) {
      throw new Error("Closing Short disturbed the active Borrow loan!");
    }
    console.log(
      `  Closed Short -> Borrow still intact on-chain (${(Number(remBorrowColl) / 1e6).toFixed(2)} TALES)!`
    );

    // Now close Borrow and verify tokens returned
    const tokBeforeB3Close = await tokBal(connection, trader.publicKey);
    s = await snap(connection);
    await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "borrow",
    });
    const tokAfterB3Close = await tokBal(connection, trader.publicKey);
    if (tokAfterB3Close - tokBeforeB3Close < b3.addedCollateralRaw) {
      throw new Error("Borrow close after Short did not return deposited tokens!");
    }
    console.log(
      "  ✅ [PASS] TEST 3: Simultaneous Borrow + Short isolated cleanly & returned Borrow tokens!"
    );

    // Sell leftover TALES back to SOL and sweep to keeper
    const finalTok = await tokBal(connection, trader.publicKey);
    if (Number(finalTok) / 1e6 > 10) {
      s = await snap(connection);
      await sendOmnipairSwapTx({
        connection,
        wallet: w as any,
        snapshot: s,
        side: "sell",
        amountUi: (Number(finalTok) / 1e6) * 0.999,
        slippagePercent: 12,
      });
    }
  } finally {
    const bal = await connection.getBalance(trader.publicKey);
    const sendAmt = bal - 5000;
    if (sendAmt > 0) {
      const tx = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: trader.publicKey,
          toPubkey: keeper.publicKey,
          lamports: sendAmt,
        })
      );
      await sendAndConfirmTransaction(connection, tx, [trader], {
        commitment: "confirmed",
      });
      console.log(
        `\n[cleanup] Swept ${(sendAmt / LAMPORTS_PER_SOL).toFixed(4)} SOL back to keeper.`
      );
    }
  }
}

main().catch(e => {
  console.error("FAIL:", e);
  process.exit(1);
});
