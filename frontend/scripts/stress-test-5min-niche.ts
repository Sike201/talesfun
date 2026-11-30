/**
 * 5-minute concurrent multi-trader + niche real-world edge-case stress test on $TALES (devnet).
 *
 * Tests:
 *   Phase 1 (Niche Edge Cases):
 *     A. Borrow isolation (Borrow produces token-collateral + SOL-debt only; closes cleanly)
 *     B. Existing token bag preservation (opening + closing Leverage Long does NOT touch pre-existing bag)
 *     C. Same-wallet flip cycle: Long -> Close -> Short -> Close -> Borrow -> Close
 *     D. Double-close idempotency (second close returns alreadyClosed: true, sigs: [])
 *     E. Dust / micro trades (0.002 SOL buy, tiny sell, 0.02 SOL 1.2x Long + close)
 *     F. Low-SOL wallet close fallback (drains spare SOL to ~0.008 SOL before closing Long)
 *
 *   Phase 2 (~4 min concurrent multi-trader load):
 *     6 simultaneous traders executing Swaps, Leverage Longs/Shorts, and Borrow/Repay cycles
 *     in parallel against the same live Omnipair GAMM pool, persisting all trades to Supabase.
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
import { createClient } from "@supabase/supabase-js";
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

const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL ||
  process.env.NEXT_PUBLIC_RPC_URL ||
  "https://api.devnet.solana.com";
const TALES_MINT = new PublicKey("9VhC6TeLC82h6Zb4CRqgUfstkPFCnU4Ds9nbw6tVqeZz");
const TALES_PAIR = new PublicKey("9yeaAQd52QtLqbNCTdnAu8YkE627GsfPqeWR647yrYzg");

const supabase =
  process.env.NEXT_PUBLIC_SUPABASE_URL &&
  (process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)
    ? createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY ||
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
      )
    : null;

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

async function getTokenBalanceRaw(
  connection: Connection,
  owner: PublicKey,
  mint: PublicKey
): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  try {
    const acc = await getAccount(connection, ata);
    return acc.amount;
  } catch {
    return BigInt(0);
  }
}

async function transferSol(
  connection: Connection,
  from: Keypair,
  to: PublicKey,
  lamports: number
) {
  if (lamports <= 0) return;
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports,
    })
  );
  await sendAndConfirmTransaction(connection, tx, [from], {
    commitment: "confirmed",
  });
}

async function recordTrade(row: {
  signature: string;
  side: string;
  wallet: string;
  sol_amount_raw: string;
  token_amount_raw: string;
  price_sol: number;
}) {
  if (!supabase) return;
  await supabase.from("trades").upsert(
    {
      mint: TALES_MINT.toBase58(),
      signature: row.signature,
      side: row.side,
      wallet: row.wallet,
      sol_amount_raw: row.sol_amount_raw,
      token_amount_raw: row.token_amount_raw,
      price_sol: row.price_sol,
      source: "omnipair",
      timestamp: new Date().toISOString(),
    },
    { onConflict: "signature", ignoreDuplicates: true }
  );
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let cachedSnap: { at: number; val: any } | null = null;
async function snap(connection: Connection, force = false) {
  if (!force && cachedSnap && Date.now() - cachedSnap.at < 2000) {
    return cachedSnap.val;
  }
  const res = await fetchOmnipairPoolSnapshot(
    connection,
    TALES_PAIR.toBase58(),
    TALES_MINT.toBase58(),
    null
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch $TALES Omnipair pool snapshot: ${res.message}`);
  }
  cachedSnap = { at: Date.now(), val: res.data };
  return res.data;
}

type Stats = {
  passed: string[];
  failed: { label: string; error: string }[];
  counts: {
    buy: number;
    sell: number;
    long: number;
    close_long: number;
    short: number;
    close_short: number;
    borrow: number;
    close_borrow: number;
  };
};

async function main() {
  const startMs = Date.now();
  const connection = new Connection(RPC, "confirmed");
  const keeperRaw = process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON;
  if (!keeperRaw) throw new Error("Missing OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON");
  const keeper = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(keeperRaw)));
  const keeperBal = await connection.getBalance(keeper.publicKey);
  console.log(
    `[init] Keeper ${keeper.publicKey.toBase58()} balance = ${(keeperBal / LAMPORTS_PER_SOL).toFixed(4)} SOL`
  );

  const stats: Stats = {
    passed: [],
    failed: [],
    counts: {
      buy: 0,
      sell: 0,
      long: 0,
      close_long: 0,
      short: 0,
      close_short: 0,
      borrow: 0,
      close_borrow: 0,
    },
  };

  // Verify pool snapshot BEFORE spending any SOL on trader funding
  const initialSnap = await snap(connection, true);
  console.log(
    `[init] Pool live! spotPriceSol=${initialSnap.spotPriceSol.toExponential(3)} feeBps=${initialSnap.swapFeeBps ?? 30}`
  );

  // Reuse or create 6 trader wallets (persisted to /tmp so SOL is never stranded)
  const tradersFile = "/tmp/tales-stress-traders.json";
  let traders: Keypair[];
  if (fs.existsSync(tradersFile)) {
    const rawArr: number[][] = JSON.parse(fs.readFileSync(tradersFile, "utf8"));
    traders = rawArr.map(sk => Keypair.fromSecretKey(Uint8Array.from(sk)));
  } else {
    traders = Array.from({ length: 6 }, () => Keypair.generate());
    fs.writeFileSync(
      tradersFile,
      JSON.stringify(traders.map(t => Array.from(t.secretKey)))
    );
  }
  const targetSol = 0.12;
  console.log(`[init] Topping up 6 trader wallets to ${targetSol} SOL each...`);
  {
    const tx = new Transaction();
    let count = 0;
    for (const t of traders) {
      const bal = await connection.getBalance(t.publicKey);
      const need = Math.round(targetSol * LAMPORTS_PER_SOL) - bal;
      if (need > 5_000_000) {
        tx.add(
          SystemProgram.transfer({
            fromPubkey: keeper.publicKey,
            toPubkey: t.publicKey,
            lamports: need,
          })
        );
        count++;
      }
    }
    if (count > 0) {
      await sendAndConfirmTransaction(connection, tx, [keeper], {
        commitment: "confirmed",
      });
    }
  }
  console.log(`[init] 6 traders ready.`);

  const runScenario = async (name: string, fn: () => Promise<void>) => {
    const t0 = Date.now();
    try {
      await fn();
      const dt = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`  ✅ [PASS] ${name} (${dt}s)`);
      stats.passed.push(name);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`  ❌ [FAIL] ${name}: ${msg}`);
      stats.failed.push({ label: name, error: msg });
    }
  };

  console.log("\n=== PHASE 1: NICHE REAL-WORLD EDGE-CASE SCENARIOS ===");

  // Scenario A: Borrow isolation
  await runScenario("A. Borrow isolation (no fake Long, clean close)", async () => {
    const kp = traders[0];
    const w = kpWallet(kp);
    let s = await snap(connection);
    const buy = await sendOmnipairSwapTx({
      connection,
      wallet: w as any,
      snapshot: s,
      side: "buy",
      amountUi: 0.05,
      slippagePercent: 5,
    });
    stats.counts.buy++;
    await recordTrade({
      signature: buy.signature,
      side: "buy",
      wallet: kp.publicKey.toBase58(),
      sol_amount_raw: buy.fill.sol_amount_raw,
      token_amount_raw: buy.fill.token_amount_raw,
      price_sol: s.spotPriceSol,
    });

    const tokBal = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
    const collUi = (Number(tokBal) / 1e6) * 0.8;
    s = await snap(connection);
    const borrowSol = Math.max(0.005, collUi * s.spotPriceSol * 0.35);
    const br = await sendOmnipairBorrowAgainstProjectTx({
      connection,
      wallet: w as any,
      snapshot: s,
      collateralTokenUi: collUi,
      borrowSolUi: borrowSol,
    });
    stats.counts.borrow++;
    await recordTrade({
      signature: br.sigs[br.sigs.length - 1]!,
      side: "borrow",
      wallet: kp.publicKey.toBase58(),
      sol_amount_raw: String(Math.round(borrowSol * 1e9)),
      token_amount_raw: String(Math.round(collUi * 1e6)),
      price_sol: s.spotPriceSol,
    });

    const pos = await fetchOmnipairUserPosition({
      connection,
      wallet: w as any,
      snapshot: s,
    });
    if (!pos) throw new Error("Expected on-chain UserPosition after borrow");
    const projectIs0 = pos.token0.equals(TALES_MINT);
    const debtProject = projectIs0 ? pos.debt0Raw : pos.debt1Raw;
    if (debtProject > BigInt(0)) {
      throw new Error("Borrow unexpectedly created token debt (short shape)");
    }

    s = await snap(connection);
    const cl = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "borrow",
      slippagePercent: 8,
    });
    if (cl.sigs.length === 0) throw new Error("Borrow close returned 0 sigs");
    stats.counts.close_borrow++;
  });

  // Scenario B: Existing token bag preservation across Leverage Long open & close
  await runScenario("B. Existing $TALES bag preserved across Long open+close", async () => {
    const kp = traders[1];
    const w = kpWallet(kp);
    let s = await snap(connection);
    const buy = await sendOmnipairSwapTx({
      connection,
      wallet: w as any,
      snapshot: s,
      side: "buy",
      amountUi: 0.04,
      slippagePercent: 5,
    });
    stats.counts.buy++;
    await recordTrade({
      signature: buy.signature,
      side: "buy",
      wallet: kp.publicKey.toBase58(),
      sol_amount_raw: buy.fill.sol_amount_raw,
      token_amount_raw: buy.fill.token_amount_raw,
      price_sol: s.spotPriceSol,
    });

    const bagBefore = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
    if (bagBefore <= BigInt(0)) throw new Error("Failed to acquire initial $TALES bag");

    s = await snap(connection);
    const lng = await sendOmnipairLeverageStepTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      marginUi: 0.04,
      leverage: 1.6,
      slippagePercent: 5,
    });
    stats.counts.long++;
    await recordTrade({
      signature: lng.sigs[lng.sigs.length - 1]!,
      side: "long",
      wallet: kp.publicKey.toBase58(),
      sol_amount_raw: String(Math.round(0.04 * 1e9)),
      token_amount_raw: String(Math.round((0.04 * 1.6 / s.spotPriceSol) * 1e6)),
      price_sol: s.spotPriceSol,
    });

    s = await snap(connection);
    const cl = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      slippagePercent: 8,
    });
    if (cl.sigs.length === 0) throw new Error("Long close returned 0 sigs");
    stats.counts.close_long++;
    await recordTrade({
      signature: cl.sigs[cl.sigs.length - 1]!,
      side: "close_long",
      wallet: kp.publicKey.toBase58(),
      sol_amount_raw: String(Math.round((cl.receivedUi ?? 0.04) * 1e9)),
      token_amount_raw: String(Math.round((0.04 * 1.6 / s.spotPriceSol) * 1e6)),
      price_sol: s.spotPriceSol,
    });

    const bagAfter = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
    if (bagAfter < bagBefore) {
      throw new Error(
        `Existing $TALES bag shrunk! before=${bagBefore} after=${bagAfter}`
      );
    }
  });

  // Scenario C: Same-wallet full flip cycle (Long -> Close -> Short -> Close -> Borrow -> Close)
  await runScenario("C. Same-wallet flip cycle (Long->Close->Short->Close->Borrow->Close)", async () => {
    const kp = traders[2];
    const w = kpWallet(kp);

    // 1. Long + Close
    let s = await snap(connection);
    const l1 = await sendOmnipairLeverageStepTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      marginUi: 0.03,
      leverage: 1.5,
      slippagePercent: 5,
    });
    stats.counts.long++;
    await recordTrade({
      signature: l1.sigs[l1.sigs.length - 1]!,
      side: "long",
      wallet: kp.publicKey.toBase58(),
      sol_amount_raw: String(Math.round(0.03 * 1e9)),
      token_amount_raw: String(Math.round((0.03 * 1.5 / s.spotPriceSol) * 1e6)),
      price_sol: s.spotPriceSol,
    });

    s = await snap(connection);
    const cl1 = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      slippagePercent: 8,
    });
    if (cl1.sigs.length === 0) throw new Error("Flip step 1 close_long failed");
    stats.counts.close_long++;

    // 2. Buy token margin for Short, then Short + Close
    s = await snap(connection);
    const buy = await sendOmnipairSwapTx({
      connection,
      wallet: w as any,
      snapshot: s,
      side: "buy",
      amountUi: 0.04,
      slippagePercent: 5,
    });
    stats.counts.buy++;
    const tokBal = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
    const shortMarginTok = (Number(tokBal) / 1e6) * 0.7;

    s = await snap(connection);
    const sh1 = await sendOmnipairLeverageStepTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "short",
      marginUi: shortMarginTok,
      leverage: 1.4,
      slippagePercent: 6,
    });
    stats.counts.short++;
    await recordTrade({
      signature: sh1.sigs[sh1.sigs.length - 1]!,
      side: "short",
      wallet: kp.publicKey.toBase58(),
      sol_amount_raw: String(Math.round(shortMarginTok * s.spotPriceSol * 1e9)),
      token_amount_raw: String(Math.round(shortMarginTok * 1e6)),
      price_sol: s.spotPriceSol,
    });

    s = await snap(connection);
    const cl2 = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "short",
      slippagePercent: 10,
    });
    if (cl2.sigs.length === 0) throw new Error("Flip step 2 close_short failed");
    stats.counts.close_short++;

    // 3. Borrow + Close on the exact same PDA
    const tokBal2 = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
    const collUi = (Number(tokBal2) / 1e6) * 0.7;
    s = await snap(connection);
    const borrowSol = Math.max(0.004, collUi * s.spotPriceSol * 0.3);
    await sendOmnipairBorrowAgainstProjectTx({
      connection,
      wallet: w as any,
      snapshot: s,
      collateralTokenUi: collUi,
      borrowSolUi: borrowSol,
    });
    stats.counts.borrow++;

    s = await snap(connection);
    const cl3 = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "borrow",
      slippagePercent: 8,
    });
    if (cl3.sigs.length === 0) throw new Error("Flip step 3 close_borrow failed");
    stats.counts.close_borrow++;
  });

  // Scenario D: Double-close idempotency
  await runScenario("D. Double-close idempotency returns alreadyClosed: true", async () => {
    const kp = traders[2];
    const w = kpWallet(kp);
    const s = await snap(connection);
    const res = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      slippagePercent: 8,
    });
    if (!res.alreadyClosed || res.sigs.length !== 0) {
      throw new Error(`Expected alreadyClosed=true, sigs=[], got ${JSON.stringify(res)}`);
    }
  });

  // Scenario E: Dust / micro amounts
  await runScenario("E. Dust / micro swap + 1.2x micro-long + close", async () => {
    const kp = traders[3];
    const w = kpWallet(kp);
    let s = await snap(connection);
    const buy = await sendOmnipairSwapTx({
      connection,
      wallet: w as any,
      snapshot: s,
      side: "buy",
      amountUi: 0.002,
      slippagePercent: 5,
    });
    stats.counts.buy++;
    const tokBal = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
    if (tokBal <= BigInt(0)) throw new Error("Dust buy produced 0 tokens");

    s = await snap(connection);
    await sendOmnipairSwapTx({
      connection,
      wallet: w as any,
      snapshot: s,
      side: "sell",
      amountUi: (Number(tokBal) / 1e6) * 0.5,
      slippagePercent: 5,
    });
    stats.counts.sell++;

    s = await snap(connection);
    await sendOmnipairLeverageStepTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      marginUi: 0.02,
      leverage: 1.2,
      slippagePercent: 5,
    });
    stats.counts.long++;

    s = await snap(connection);
    const cl = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      slippagePercent: 8,
    });
    if (cl.sigs.length === 0) throw new Error("Micro-long close failed");
    stats.counts.close_long++;
  });

  // Scenario F: Low-SOL wallet close fallback
  await runScenario("F. Low-SOL wallet close fallback (~0.008 SOL spare)", async () => {
    const kp = traders[4];
    const w = kpWallet(kp);
    let s = await snap(connection);
    await sendOmnipairLeverageStepTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      marginUi: 0.05,
      leverage: 1.8,
      slippagePercent: 5,
    });
    stats.counts.long++;

    // Drain spare SOL down to ~0.008 SOL (far less than the ~0.04 SOL debt!)
    const balNow = await connection.getBalance(kp.publicKey);
    const keepLamports = Math.round(0.008 * LAMPORTS_PER_SOL);
    const drain = balNow - keepLamports - 10_000;
    if (drain > 0) {
      await transferSol(connection, kp, keeper.publicKey, drain);
    }

    s = await snap(connection);
    const cl = await sendOmnipairClosePositionTx({
      connection,
      wallet: w as any,
      snapshot: s,
      direction: "long",
      slippagePercent: 8,
    });
    if (cl.sigs.length === 0) throw new Error("Low-SOL close produced 0 sigs");
    stats.counts.close_long++;

    // Re-top trader 4 for Phase 2
    await transferSol(
      connection,
      keeper,
      kp.publicKey,
      Math.round(0.09 * LAMPORTS_PER_SOL)
    );
  });

  console.log("\n=== PHASE 2: 4-MINUTE CONCURRENT MULTI-TRADER CHAOS (6 TRADERS IN PARALLEL) ===");
  const phase2DurationMs = 4 * 60 * 1000;
  const endAt = Date.now() + phase2DurationMs;
  let phase2Errors = 0;

  // Trader 0 & 1: Concurrent Swappers (Buy / Sell)
  const runSwapper = async (idx: number) => {
    const kp = traders[idx];
    const w = kpWallet(kp);
    let round = 0;
    while (Date.now() < endAt) {
      round++;
      try {
        const s = await snap(connection);
        const balSol = (await connection.getBalance(kp.publicKey)) / 1e9;
        const tokRaw = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
        const tokUi = Number(tokRaw) / 1e6;
        const doBuy = round % 2 === 1 || tokUi * s.spotPriceSol < 0.008;
        if (doBuy && balSol > 0.04) {
          const amt = Number((0.012 + Math.random() * 0.025).toFixed(4));
          const r = await sendOmnipairSwapTx({
            connection,
            wallet: w as any,
            snapshot: s,
            side: "buy",
            amountUi: amt,
            slippagePercent: 6,
          });
          stats.counts.buy++;
          await recordTrade({
            signature: r.signature,
            side: "buy",
            wallet: kp.publicKey.toBase58(),
            sol_amount_raw: r.fill.sol_amount_raw,
            token_amount_raw: r.fill.token_amount_raw,
            price_sol: s.spotPriceSol,
          });
          console.log(`  [T${idx} SWAP] Buy ${amt} SOL -> ok`);
        } else if (tokUi > 10) {
          const sellUi = tokUi * (0.4 + Math.random() * 0.4);
          const r = await sendOmnipairSwapTx({
            connection,
            wallet: w as any,
            snapshot: s,
            side: "sell",
            amountUi: sellUi,
            slippagePercent: 6,
          });
          stats.counts.sell++;
          await recordTrade({
            signature: r.signature,
            side: "sell",
            wallet: kp.publicKey.toBase58(),
            sol_amount_raw: r.fill.sol_amount_raw,
            token_amount_raw: r.fill.token_amount_raw,
            price_sol: s.spotPriceSol,
          });
          console.log(`  [T${idx} SWAP] Sell ${Math.round(sellUi)} TALES -> ok`);
        }
      } catch (e) {
        phase2Errors++;
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`  ⚠️ [T${idx} SWAP ERR]: ${msg}`);
        stats.failed.push({ label: `T${idx} swap r${round}`, error: msg });
      }
      await sleep(7000 + Math.random() * 5000);
    }
  };

  // Trader 2 & 3: Concurrent Leverage Long / Short traders
  const runLeverager = async (idx: number) => {
    const kp = traders[idx];
    const w = kpWallet(kp);
    let round = 0;
    while (Date.now() < endAt - 18_000) {
      round++;
      const dir: "long" | "short" = (round + idx) % 2 === 0 ? "long" : "short";
      try {
        let s = await snap(connection);
        if (dir === "long") {
          const margin = Number((0.025 + Math.random() * 0.02).toFixed(4));
          const lev = Number((1.3 + Math.random() * 0.7).toFixed(1));
          const r = await sendOmnipairLeverageStepTx({
            connection,
            wallet: w as any,
            snapshot: s,
            direction: "long",
            marginUi: margin,
            leverage: lev,
            slippagePercent: 6,
          });
          stats.counts.long++;
          await recordTrade({
            signature: r.sigs[r.sigs.length - 1]!,
            side: "long",
            wallet: kp.publicKey.toBase58(),
            sol_amount_raw: String(Math.round(margin * 1e9)),
            token_amount_raw: String(Math.round((margin * lev / s.spotPriceSol) * 1e6)),
            price_sol: s.spotPriceSol,
          });
          console.log(`  [T${idx} LEV] Open ${lev}x Long (${margin} SOL) -> ok`);
          await sleep(10_000 + Math.random() * 6000);

          s = await snap(connection);
          const cl = await sendOmnipairClosePositionTx({
            connection,
            wallet: w as any,
            snapshot: s,
            direction: "long",
            slippagePercent: 10,
          });
          if (cl.sigs.length > 0) {
            stats.counts.close_long++;
            await recordTrade({
              signature: cl.sigs[cl.sigs.length - 1]!,
              side: "close_long",
              wallet: kp.publicKey.toBase58(),
              sol_amount_raw: String(Math.round((cl.receivedUi ?? margin) * 1e9)),
              token_amount_raw: String(Math.round((margin * lev / s.spotPriceSol) * 1e6)),
              price_sol: s.spotPriceSol,
            });
            console.log(`  [T${idx} LEV] Close Long -> ok (${cl.receivedUi?.toFixed(4) ?? "?"} SOL)`);
          }
        } else {
          // Ensure token margin for short
          let tokRaw = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
          if (Number(tokRaw) / 1e6 * s.spotPriceSol < 0.02) {
            await sendOmnipairSwapTx({
              connection,
              wallet: w as any,
              snapshot: s,
              side: "buy",
              amountUi: 0.03,
              slippagePercent: 6,
            });
            stats.counts.buy++;
            tokRaw = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
            s = await snap(connection);
          }
          const marginTok = (Number(tokRaw) / 1e6) * 0.65;
          const lev = Number((1.3 + Math.random() * 0.4).toFixed(1));
          const r = await sendOmnipairLeverageStepTx({
            connection,
            wallet: w as any,
            snapshot: s,
            direction: "short",
            marginUi: marginTok,
            leverage: lev,
            slippagePercent: 8,
          });
          stats.counts.short++;
          await recordTrade({
            signature: r.sigs[r.sigs.length - 1]!,
            side: "short",
            wallet: kp.publicKey.toBase58(),
            sol_amount_raw: String(Math.round(marginTok * s.spotPriceSol * 1e9)),
            token_amount_raw: String(Math.round(marginTok * 1e6)),
            price_sol: s.spotPriceSol,
          });
          console.log(`  [T${idx} LEV] Open ${lev}x Short (${Math.round(marginTok)} TALES) -> ok`);
          await sleep(10_000 + Math.random() * 6000);

          s = await snap(connection);
          const cl = await sendOmnipairClosePositionTx({
            connection,
            wallet: w as any,
            snapshot: s,
            direction: "short",
            slippagePercent: 12,
          });
          if (cl.sigs.length > 0) {
            stats.counts.close_short++;
            await recordTrade({
              signature: cl.sigs[cl.sigs.length - 1]!,
              side: "close_short",
              wallet: kp.publicKey.toBase58(),
              sol_amount_raw: String(Math.round(marginTok * s.spotPriceSol * 1e9)),
              token_amount_raw: String(Math.round((cl.receivedUi ?? marginTok) * 1e6)),
              price_sol: s.spotPriceSol,
            });
            console.log(`  [T${idx} LEV] Close Short -> ok`);
          }
        }
      } catch (e) {
        phase2Errors++;
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`  ⚠️ [T${idx} LEV ${dir} ERR]: ${msg}`);
        stats.failed.push({ label: `T${idx} lev-${dir} r${round}`, error: msg });
        // Attempt cleanup if partially open
        try {
          const s2 = await snap(connection);
          await sendOmnipairClosePositionTx({
            connection,
            wallet: w as any,
            snapshot: s2,
            direction: dir,
            slippagePercent: 12,
          });
        } catch { /* ignore */ }
      }
      await sleep(6000);
    }
  };

  // Trader 4 & 5: Concurrent Borrowers
  const runBorrower = async (idx: number) => {
    const kp = traders[idx];
    const w = kpWallet(kp);
    let round = 0;
    while (Date.now() < endAt - 18_000) {
      round++;
      try {
        let s = await snap(connection);
        let tokRaw = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
        if ((Number(tokRaw) / 1e6) * s.spotPriceSol < 0.025) {
          const b = await sendOmnipairSwapTx({
            connection,
            wallet: w as any,
            snapshot: s,
            side: "buy",
            amountUi: 0.035,
            slippagePercent: 6,
          });
          stats.counts.buy++;
          await recordTrade({
            signature: b.signature,
            side: "buy",
            wallet: kp.publicKey.toBase58(),
            sol_amount_raw: b.fill.sol_amount_raw,
            token_amount_raw: b.fill.token_amount_raw,
            price_sol: s.spotPriceSol,
          });
          tokRaw = await getTokenBalanceRaw(connection, kp.publicKey, TALES_MINT);
          s = await snap(connection);
        }
        const collUi = (Number(tokRaw) / 1e6) * 0.75;
        const borrowSol = Number(Math.max(0.005, collUi * s.spotPriceSol * 0.3).toFixed(4));
        const br = await sendOmnipairBorrowAgainstProjectTx({
          connection,
          wallet: w as any,
          snapshot: s,
          collateralTokenUi: collUi,
          borrowSolUi: borrowSol,
        });
        stats.counts.borrow++;
        await recordTrade({
          signature: br.sigs[br.sigs.length - 1]!,
          side: "borrow",
          wallet: kp.publicKey.toBase58(),
          sol_amount_raw: String(Math.round(borrowSol * 1e9)),
          token_amount_raw: String(Math.round(collUi * 1e6)),
          price_sol: s.spotPriceSol,
        });
        console.log(`  [T${idx} BORROW] Borrow ${borrowSol} SOL -> ok`);
        await sleep(10_000 + Math.random() * 6000);

        s = await snap(connection);
        const cl = await sendOmnipairClosePositionTx({
          connection,
          wallet: w as any,
          snapshot: s,
          direction: "borrow",
          slippagePercent: 10,
        });
        if (cl.sigs.length > 0) {
          stats.counts.close_borrow++;
          console.log(`  [T${idx} BORROW] Close loan -> ok`);
        }
      } catch (e) {
        phase2Errors++;
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`  ⚠️ [T${idx} BORROW ERR]: ${msg}`);
        stats.failed.push({ label: `T${idx} borrow r${round}`, error: msg });
        try {
          const s2 = await snap(connection);
          await sendOmnipairClosePositionTx({
            connection,
            wallet: w as any,
            snapshot: s2,
            direction: "borrow",
            slippagePercent: 12,
          });
        } catch { /* ignore */ }
      }
      await sleep(7000);
    }
  };

  await Promise.all([
    runSwapper(0),
    runSwapper(1),
    runLeverager(2),
    runLeverager(3),
    runBorrower(4),
    runBorrower(5),
  ]);

  // Sweep remaining SOL back to keeper
  console.log("\n[cleanup] Sweeping remaining SOL from 6 traders back to keeper...");
  let swept = 0;
  for (const kp of traders) {
    try {
      const bal = await connection.getBalance(kp.publicKey);
      const sendAmt = bal - 10_000;
      if (sendAmt > 0) {
        await transferSol(connection, kp, keeper.publicKey, sendAmt);
        swept += sendAmt;
      }
    } catch { /* ignore */ }
  }
  const totalSec = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log(`\n================ FINAL STRESS TEST SUMMARY (${totalSec}s) ================`);
  console.log(`Phase 1 Niche Scenarios Passed: ${stats.passed.length}/6`);
  console.log(`Total Operations:`, stats.counts);
  console.log(
    `Total Executed Ops: ${Object.values(stats.counts).reduce((a, b) => a + b, 0)}`
  );
  console.log(`Phase 2 Errors: ${phase2Errors}`);
  console.log(`Swept back to keeper: ${(swept / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
  if (stats.failed.length > 0) {
    console.log("Failures:");
    for (const f of stats.failed) {
      console.log(`  - ${f.label}: ${f.error}`);
    }
    process.exitCode = 1;
  }
}

main().catch(e => {
  console.error("FATAL:", e);
  process.exit(1);
});
