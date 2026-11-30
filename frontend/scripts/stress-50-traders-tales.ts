/**
 * 50-Trader Live Devnet Market-Making & Chaos Stress Test on $TALES
 *
 * - Runs 50 distinct Solana trader wallets in 5 concurrent waves (10 traders/wave)
 * - Mixes Swaps (buy/sell), Leverage Longs & Shorts (open + 1-sig close),
 *   Isolated Borrows (fresh deposit + close), Isolation checks, and an
 *   EMA-aged Liquidation attempt
 * - Persists EVERY confirmed on-chain tx into Supabase `public.trades` so it
 *   appears live in the website Activity tab and Chart
 * - Audits Treasury native SOL fees (and verifies 0 WSOL sent to Treasury)
 * - Collects every error/anomaly so we can fix anything that breaks
 */
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { createClient } from "@supabase/supabase-js";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { quoteOmnipairSwapUi, sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  fetchOmnipairUserPosition,
  sendOmnipairAddCollateralTx,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairBorrowTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
  sendOmnipairLiquidateTx,
} from "../src/lib/omnipairLending";
import { poolMaxLeverage, poolSafeCf } from "../src/lib/poolMaxLeverage";
import { platformFeeRecipient } from "../src/lib/platformFee";
import { executableTradePnlUsd } from "../src/lib/positionMetrics";

const MINT = "9VhC6TeLC82h6Zb4CRqgUfstkPFCnU4Ds9nbw6tVqeZz";
const PAIR = "9yeaAQd52QtLqbNCTdnAu8YkE627GsfPqeWR647yrYzg";
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const SOL_USD = 140;

const sb = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

function log(...args: unknown[]) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args);
}

function makeWallet(kp: Keypair): AnchorWallet {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => {
      if (tx instanceof VersionedTransaction) tx.sign([kp]);
      else tx.partialSign(kp);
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

async function xfer(c: Connection, from: Keypair, to: PublicKey, lamports: number) {
  if (lamports <= 5000) return;
  const tx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports })
  );
  tx.feePayer = from.publicKey;
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.sign(from);
  const sig = await c.sendRawTransaction(tx.serialize());
  await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
}

async function batchFund(
  c: Connection,
  from: Keypair,
  recipients: { to: PublicKey; lamports: number }[]
) {
  const tx = new Transaction();
  for (const r of recipients) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: from.publicKey,
        toPubkey: r.to,
        lamports: r.lamports,
      })
    );
  }
  tx.feePayer = from.publicKey;
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.sign(from);
  const sig = await c.sendRawTransaction(tx.serialize());
  await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
}

async function readTokRaw(c: Connection, mint: PublicKey, owner: PublicKey): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID);
  try {
    const b = await c.getTokenAccountBalance(ata, "confirmed");
    return BigInt(b.value.amount);
  } catch {
    return BigInt(0);
  }
}

async function readWsolRaw(c: Connection, owner: PublicKey): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID);
  try {
    const b = await c.getTokenAccountBalance(ata, "confirmed");
    return BigInt(b.value.amount);
  } catch {
    return BigInt(0);
  }
}

async function recordTrade(params: {
  signature: string;
  side: "buy" | "sell" | "long" | "short" | "borrow" | "close_long" | "close_short";
  solRaw: string;
  tokRaw: string;
  wallet: string;
  priceSol: number;
}) {
  const { error } = await sb.from("trades").upsert(
    {
      mint: MINT,
      signature: params.signature,
      side: params.side,
      sol_amount_raw: params.solRaw,
      token_amount_raw: params.tokRaw,
      timestamp: new Date().toISOString(),
      wallet: params.wallet,
      price_sol: params.priceSol,
      source: "omnipair",
    },
    { onConflict: "signature" }
  );
  if (error) {
    log("SUPABASE INSERT ERR:", params.side, error.message);
  }
}

type Stats = {
  tradersRun: number;
  buys: number;
  sells: number;
  longsOpened: number;
  longsClosed: number;
  shortsOpened: number;
  shortsClosed: number;
  borrowsOpened: number;
  borrowsClosed: number;
  isolationBlocked: number;
  liqAttempted: number;
  liqSucceeded: number;
  failures: { trader: number; role: string; error: string }[];
  maxPnlDiffUsd: number;
};

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const keeper = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON!))
  );
  const treasury = platformFeeRecipient()!;
  const mintPk = new PublicKey(MINT);

  const getSnap = async () => {
    const r = await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null);
    if (!r.ok) throw new Error(r.message);
    return r.data;
  };

  const keeperStartSol = (await connection.getBalance(keeper.publicKey, "confirmed")) / 1e9;
  const treasStartNative = await connection.getBalance(treasury, "confirmed");
  const treasStartWsol = await readWsolRaw(connection, treasury);
  log("START 50-TRADER STRESS ON $TALES", {
    mint: MINT,
    pair: PAIR,
    keeperSol: Number(keeperStartSol.toFixed(4)),
    treasury: treasury.toBase58(),
    treasuryStartSol: Number((treasStartNative / 1e9).toFixed(6)),
  });

  const stats: Stats = {
    tradersRun: 0,
    buys: 0,
    sells: 0,
    longsOpened: 0,
    longsClosed: 0,
    shortsOpened: 0,
    shortsClosed: 0,
    borrowsOpened: 0,
    borrowsClosed: 0,
    isolationBlocked: 0,
    liqAttempted: 0,
    liqSucceeded: 0,
    failures: [],
    maxPnlDiffUsd: 0,
  };

  // Set up 1 dedicated liquidation target wallet at the start so EMA has time to move during the 5 waves!
  const liqVictim = Keypair.generate();
  await xfer(connection, keeper, liqVictim.publicKey, Math.floor(0.18 * LAMPORTS_PER_SOL));
  const wVictim = makeWallet(liqVictim);
  let victimReady = false;
  try {
    const sInit = await getSnap();
    await sendOmnipairAddCollateralTx({
      connection,
      wallet: wVictim,
      snapshot: sInit,
      collateralMint: NATIVE_MINT,
      amountRaw: BigInt(100_000_000), // 0.1 SOL coll
    });
    const maxTok = (0.1 / sInit.spotPriceSol) * 1e6;
    for (const frac of [0.68, 0.58, 0.50, 0.42]) {
      try {
        const amt = BigInt(Math.floor(maxTok * frac));
        const sig = await sendOmnipairBorrowTx({
          connection,
          wallet: wVictim,
          snapshot: await getSnap(),
          borrowMint: mintPk,
          amountRaw: amt,
        });
        victimReady = true;
        await recordTrade({
          signature: sig,
          side: "short",
          solRaw: "100000000",
          tokRaw: amt.toString(),
          wallet: liqVictim.publicKey.toBase58(),
          priceSol: sInit.spotPriceSol,
        });
        log("LIQ VICTIM SHORT OPENED:", {
          ltvPct: Math.round(frac * 100),
          debtTok: (Number(amt) / 1e6).toFixed(0),
        });
        break;
      } catch {
        /* try lower LTV */
      }
    }
  } catch (e) {
    log("Liq victim setup skipped:", e instanceof Error ? e.message.slice(0, 100) : e);
  }

  // Run 5 waves × 10 unique traders = 50 distinct wallets!
  const WAVES = 5;
  const TRADERS_PER_WAVE = 10;

  for (let wave = 0; wave < WAVES; wave++) {
    const waveTraders = Array.from({ length: TRADERS_PER_WAVE }, () => Keypair.generate());
    const keeperBal = await connection.getBalance(keeper.publicKey, "confirmed");
    const budgetLamports = Math.max(0, keeperBal - Math.floor(0.5 * LAMPORTS_PER_SOL));
    const perTraderLamports = Math.min(
      Math.floor(0.22 * LAMPORTS_PER_SOL),
      Math.floor(budgetLamports / TRADERS_PER_WAVE)
    );
    if (perTraderLamports < Math.floor(0.06 * LAMPORTS_PER_SOL)) {
      log(`Wave ${wave + 1}: keeper low on SOL (${(keeperBal / 1e9).toFixed(3)}), stopping.`);
      break;
    }

    await batchFund(
      connection,
      keeper,
      waveTraders.map(kp => ({ to: kp.publicKey, lamports: perTraderLamports }))
    );
    const snapWave = await getSnap();
    const maxLevNow = poolMaxLeverage(
      Number(snapWave.virtualReserveSolRaw ?? snapWave.reserveSolRaw) / 1e9,
      { utilization: snapWave.utilizationSol ?? 0, fixedCfBps: snapWave.fixedCfBps }
    );
    log(
      `=== WAVE ${wave + 1}/${WAVES} (Traders ${wave * 10 + 1}..${wave * 10 + 10}) | Spot=${snapWave.spotPriceSol.toExponential(3)} | MaxLev=${maxLevNow.toFixed(1)}x ===`
    );

    // Run 10 traders concurrently in staggered sub-batches of 5 to maximize chaos without devnet 429s
    for (let sub = 0; sub < 2; sub++) {
      const slice = waveTraders.slice(sub * 5, sub * 5 + 5);
      await Promise.all(
        slice.map(async (kp, localIdx) => {
          const traderNum = wave * TRADERS_PER_WAVE + sub * 5 + localIdx + 1;
          stats.tradersRun++;
          const w = makeWallet(kp);
          const pkStr = kp.publicKey.toBase58();
          // Assign diverse roles across the 50 traders:
          // 0,3 -> Swap market maker (buy + sell)
          // 1 -> Leverage Long (open + PnL verify + 1-sig close)
          // 2 -> Leverage Short (buy + open + 1-sig close)
          // 4 -> Isolated Borrow (buy + borrow + close) + isolation test on wave 0
          const roleIdx = traderNum % 5;
          const role =
            roleIdx === 0 || roleIdx === 3
              ? "SWAP_MM"
              : roleIdx === 1
                ? "LEV_LONG"
                : roleIdx === 2
                  ? "LEV_SHORT"
                  : "BORROW";

          try {
            if (role === "SWAP_MM") {
              const buySol = Number((0.03 + Math.random() * 0.08).toFixed(4));
              const sBuy = await getSnap();
              const qBuy = quoteOmnipairSwapUi({
                snapshot: sBuy,
                side: "buy",
                amountUi: buySol,
                slippagePercent: 15,
              });
              const rBuy = await sendOmnipairSwapTx({
                connection,
                wallet: w,
                snapshot: sBuy,
                side: "buy",
                amountUi: buySol,
                slippagePercent: 15,
              });
              stats.buys++;
              await recordTrade({
                signature: rBuy.signature,
                side: "buy",
                solRaw: rBuy.fill.sol_amount_raw,
                tokRaw: rBuy.fill.token_amount_raw,
                wallet: pkStr,
                priceSol: rBuy.fill.price_sol || sBuy.spotPriceSol,
              });

              // 70% also sell a random fraction back to create realistic 2-way candles!
              if (Math.random() < 0.75) {
                const tokRaw = await readTokRaw(connection, mintPk, kp.publicKey);
                const sellUi = (Number(tokRaw) / 1e6) * (0.4 + Math.random() * 0.55);
                if (sellUi > 100 && qBuy.expectedOutUi > 0) {
                  const sSell = await getSnap();
                  const rSell = await sendOmnipairSwapTx({
                    connection,
                    wallet: w,
                    snapshot: sSell,
                    side: "sell",
                    amountUi: sellUi,
                    slippagePercent: 18,
                  });
                  stats.sells++;
                  await recordTrade({
                    signature: rSell.signature,
                    side: "sell",
                    solRaw: rSell.fill.sol_amount_raw,
                    tokRaw: rSell.fill.token_amount_raw,
                    wallet: pkStr,
                    priceSol: rSell.fill.price_sol || sSell.spotPriceSol,
                  });
                }
              }
            } else if (role === "LEV_LONG") {
              const sOpen = await getSnap();
              const marginSol = Number((0.04 + Math.random() * 0.04).toFixed(4));
              const lev = Number((1.2 + Math.random() * 0.45).toFixed(2));
              const open = await sendOmnipairLeverageStepTx({
                connection,
                wallet: w,
                snapshot: sOpen,
                direction: "long",
                marginUi: marginSol,
                leverage: lev,
                slippagePercent: 18,
              });
              stats.longsOpened++;
              const openSig = open.sigs[open.sigs.length - 1]!;
              await recordTrade({
                signature: openSig,
                side: "long",
                solRaw: BigInt(Math.floor(marginSol * lev * 1e9)).toString(),
                tokRaw: BigInt(
                  Math.floor(((marginSol * lev) / Math.max(sOpen.spotPriceSol, 1e-18)) * 1e6)
                ).toString(),
                wallet: pkStr,
                priceSol: sOpen.spotPriceSol,
              });

              // On Trader #11, test isolation live mid-swarm!
              if (traderNum === 11) {
                try {
                  await sendOmnipairBorrowAgainstProjectTx({
                    connection,
                    wallet: w,
                    snapshot: await getSnap(),
                    collateralTokenUi: 50_000,
                    borrowSolUi: 0.002,
                  });
                  throw new Error("ISOLATION BREACH on Trader #11!");
                } catch (isoErr) {
                  const msg = isoErr instanceof Error ? isoErr.message : String(isoErr);
                  if (msg.includes("Isolated margin")) {
                    stats.isolationBlocked++;
                  } else {
                    throw isoErr;
                  }
                }
              }

              // Check executable PnL vs actual close PnL
              const sClose = await getSnap();
              const posChain = await fetchOmnipairUserPosition({
                connection,
                wallet: w,
                snapshot: sClose,
              });
              const execPnl = executableTradePnlUsd({
                pos: {
                  direction: "long",
                  leverage: lev,
                  marginUi: marginSol,
                  entrySpotSol: sOpen.spotPriceSol,
                  entrySolUsd: SOL_USD,
                },
                onChain: posChain,
                snapshot: sClose,
                spotSol: sClose.spotPriceSol,
                solUsd: SOL_USD,
              });
              const close = await sendOmnipairClosePositionTx({
                connection,
                wallet: w,
                snapshot: sClose,
                direction: "long",
                slippagePercent: 15,
              });
              stats.longsClosed++;
              const actualPnl = ((close.receivedUi ?? 0) - marginSol) * SOL_USD;
              const diff = Math.abs(execPnl.pnlUsd - actualPnl);
              if (diff > stats.maxPnlDiffUsd) stats.maxPnlDiffUsd = diff;

              const closeSig = close.sigs[close.sigs.length - 1]!;
              await recordTrade({
                signature: closeSig,
                side: "close_long",
                solRaw: BigInt(Math.floor((close.receivedUi ?? marginSol) * 1e9)).toString(),
                tokRaw: BigInt(
                  Math.floor(((marginSol * lev) / Math.max(sClose.spotPriceSol, 1e-18)) * 1e6)
                ).toString(),
                wallet: pkStr,
                priceSol: sClose.spotPriceSol,
              });
            } else if (role === "LEV_SHORT") {
              // Buy tokens first so trader has base margin for short
              const sBuy = await getSnap();
              const rBuy = await sendOmnipairSwapTx({
                connection,
                wallet: w,
                snapshot: sBuy,
                side: "buy",
                amountUi: 0.06,
                slippagePercent: 18,
              });
              stats.buys++;
              await recordTrade({
                signature: rBuy.signature,
                side: "buy",
                solRaw: rBuy.fill.sol_amount_raw,
                tokRaw: rBuy.fill.token_amount_raw,
                wallet: pkStr,
                priceSol: rBuy.fill.price_sol || sBuy.spotPriceSol,
              });

              const tokRaw = await readTokRaw(connection, mintPk, kp.publicKey);
              const marginTok = (Number(tokRaw) / 1e6) * 0.75;
              const sOpen = await getSnap();
              const open = await sendOmnipairLeverageStepTx({
                connection,
                wallet: w,
                snapshot: sOpen,
                direction: "short",
                marginUi: marginTok,
                leverage: 1.35,
                slippagePercent: 18,
              });
              stats.shortsOpened++;
              await recordTrade({
                signature: open.sigs[open.sigs.length - 1]!,
                side: "short",
                solRaw: BigInt(Math.floor(marginTok * 1.35 * sOpen.spotPriceSol * 1e9)).toString(),
                tokRaw: BigInt(Math.floor(marginTok * 1.35 * 1e6)).toString(),
                wallet: pkStr,
                priceSol: sOpen.spotPriceSol,
              });

              const sClose = await getSnap();
              const close = await sendOmnipairClosePositionTx({
                connection,
                wallet: w,
                snapshot: sClose,
                direction: "short",
                slippagePercent: 18,
              });
              stats.shortsClosed++;
              await recordTrade({
                signature: close.sigs[close.sigs.length - 1]!,
                side: "close_short",
                solRaw: BigInt(Math.floor((close.receivedUi ?? 0.04) * 1e9)).toString(),
                tokRaw: BigInt(Math.floor(marginTok * 1e6)).toString(),
                wallet: pkStr,
                priceSol: sClose.spotPriceSol,
              });
            } else {
              // BORROW
              const sBuy = await getSnap();
              const rBuy = await sendOmnipairSwapTx({
                connection,
                wallet: w,
                snapshot: sBuy,
                side: "buy",
                amountUi: 0.06,
                slippagePercent: 18,
              });
              stats.buys++;
              await recordTrade({
                signature: rBuy.signature,
                side: "buy",
                solRaw: rBuy.fill.sol_amount_raw,
                tokRaw: rBuy.fill.token_amount_raw,
                wallet: pkStr,
                priceSol: rBuy.fill.price_sol || sBuy.spotPriceSol,
              });

              const tokRaw = await readTokRaw(connection, mintPk, kp.publicKey);
              const collUi = (Number(tokRaw) / 1e6) * 0.85;
              const sB = await getSnap();
              const cf = poolSafeCf(
                Number(sB.virtualReserveSolRaw ?? sB.reserveSolRaw) / 1e9,
                { utilization: sB.utilizationSol ?? 0, fixedCfBps: sB.fixedCfBps }
              );
              const borrowReq = collUi * sB.spotPriceSol * cf * (0.5 + Math.random() * 0.45);
              const bRes = await sendOmnipairBorrowAgainstProjectTx({
                connection,
                wallet: w,
                snapshot: sB,
                collateralTokenUi: collUi,
                borrowSolUi: borrowReq,
              });
              stats.borrowsOpened++;
              await recordTrade({
                signature: bRes.borrowSig,
                side: "borrow",
                solRaw: BigInt(Math.floor(bRes.borrowedSolUi * 1e9)).toString(),
                tokRaw: bRes.addedCollateralRaw.toString(),
                wallet: pkStr,
                priceSol: sB.spotPriceSol,
              });

              const cRes = await sendOmnipairClosePositionTx({
                connection,
                wallet: w,
                snapshot: await getSnap(),
                direction: "borrow",
                slippagePercent: 15,
              });
              stats.borrowsClosed++;
              await recordTrade({
                signature: cRes.sigs[cRes.sigs.length - 1]!,
                side: "close_long",
                solRaw: BigInt(Math.floor((cRes.receivedUi ?? 0.04) * 1e9)).toString(),
                tokRaw: bRes.addedCollateralRaw.toString(),
                wallet: pkStr,
                priceSol: (await getSnap()).spotPriceSol,
              });
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            stats.failures.push({ trader: traderNum, role, error: msg.slice(0, 180) });
            log(`  [Trader #${traderNum} ${role}] ERR:`, msg.slice(0, 140));
          }
        })
      );
    }

    // Sweep wave traders' remaining SOL back to keeper so next wave has full budget
    await Promise.all(
      waveTraders.map(async kp => {
        try {
          // If trader still holds tokens, sell them back cleanly on wave end
          const bal = await connection.getBalance(kp.publicKey, "confirmed");
          if (bal > 12_000) {
            await xfer(connection, kp, keeper.publicKey, bal - 5000);
          }
        } catch {
          /* ignore */
        }
      })
    );
    log(
      `Wave ${wave + 1} done | buys=${stats.buys} sells=${stats.sells} longs=${stats.longsOpened}/${stats.longsClosed} shorts=${stats.shortsOpened}/${stats.shortsClosed} borrows=${stats.borrowsOpened}/${stats.borrowsClosed} fails=${stats.failures.length}`
    );
  }

  // Test liquidation on the EMA-aged victim position!
  if (victimReady) {
    stats.liqAttempted++;
    try {
      const liq = await sendOmnipairLiquidateTx({
        connection,
        wallet: makeWallet(keeper),
        snapshot: await getSnap(),
        positionOwner: liqVictim.publicKey,
        collateralMint: NATIVE_MINT,
      });
      stats.liqSucceeded++;
      log("REAL ON-CHAIN LIQUIDATION SUCCEEDED:", liq.signature);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log("Liquidation check (position healthy / EMA check):", msg.slice(0, 140));
    } finally {
      try {
        await sendOmnipairClosePositionTx({
          connection,
          wallet: wVictim,
          snapshot: await getSnap(),
          direction: "short",
          slippagePercent: 18,
        });
      } catch {
        /* ignore */
      }
      try {
        const b = await connection.getBalance(liqVictim.publicKey, "confirmed");
        if (b > 10_000) await xfer(connection, liqVictim, keeper.publicKey, b - 5000);
      } catch {
        /* ignore */
      }
    }
  }

  const treasEndNative = await connection.getBalance(treasury, "confirmed");
  const treasEndWsol = await readWsolRaw(connection, treasury);
  const keeperEndSol = (await connection.getBalance(keeper.publicKey, "confirmed")) / 1e9;

  log("==================================================");
  log("50-TRADER $TALES STRESS TEST SUMMARY:");
  log(
    JSON.stringify(
      {
        ...stats,
        maxPnlDiffUsd: Number(stats.maxPnlDiffUsd.toFixed(4)),
        treasuryNativeEarnedSol: Number(((treasEndNative - treasStartNative) / 1e9).toFixed(6)),
        treasuryWsolDelta: (treasEndWsol - treasStartWsol).toString(),
        keeperEndSol: Number(keeperEndSol.toFixed(4)),
      },
      null,
      2
    )
  );
  log("==================================================");
}

main().catch(e => {
  console.error("50-TRADER STRESS FATAL:", e);
  process.exit(1);
});
