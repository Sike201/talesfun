/**
 * Thorough E2E suite:
 *  1) Bonding buy/sell (pre-bond PREGRAD)
 *  2) Omnipair buy/sell (post-bond TALESFUN)
 *  3) Borrow open → adjust (partial repay) → close
 *  4) Leverage long + short open/close
 *
 * Follow with self-liquidate + multi-trader stress separately.
 *
 *   npx tsx --env-file=.env.local scripts/devnet-e2e-full-suite.ts
 */
import fs from "node:fs";
import path from "node:path";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  NATIVE_MINT,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Wallet } from "@coral-xyz/anchor";
import {
  getProgram,
  getReadOnlyProgram,
  getTokenStatePDA,
  tokenStateToToken,
} from "../src/lib/program";
import { sendBondingSwapTx } from "../src/lib/bondingSwap";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  fetchOmnipairUserPosition,
  sendOmnipairAdjustPositionTx,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
} from "../src/lib/omnipairLending";
import { poolMaxLeverage } from "../src/lib/poolMaxLeverage";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade";

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".e2e-tmp/FULL_SUITE_PROOF.json");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";

type Check = { id: string; ok: boolean; detail?: string };

function walletOf(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction>(tx: T) => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async <T extends Transaction>(txs: T[]) => {
      txs.forEach(t => t.partialSign(kp));
      return txs;
    },
  };
}

function loadPhantom() {
  return Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(
        fs.readFileSync(
          path.join(process.env.HOME!, ".config/solana/phantom.json"),
          "utf8"
        )
      ) as number[]
    )
  );
}

function readMint(file: string) {
  return JSON.parse(
    fs.readFileSync(path.join(ROOT, ".e2e-tmp", file), "utf8")
  ) as { mint: string; gammPool?: string; ticker?: string };
}

async function fund(
  connection: Connection,
  payer: Keypair,
  to: Keypair,
  sol: number
) {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: to.publicKey,
      lamports: Math.floor(sol * LAMPORTS_PER_SOL),
    })
  );
  await sendAndConfirmTransaction(connection, tx, [payer], {
    commitment: "confirmed",
  });
}

async function tokenUi(
  connection: Connection,
  mint: string,
  owner: PublicKey
) {
  try {
    const ata = getAssociatedTokenAddressSync(new PublicKey(mint), owner, true);
    const bal = await connection.getTokenAccountBalance(ata);
    return Number(bal.value.uiAmountString || "0");
  } catch {
    return 0;
  }
}

async function main() {
  const checks: Check[] = [];
  const connection = new Connection(RPC, "confirmed");
  const payer = loadPhantom();
  const payerSol = (await connection.getBalance(payer.publicKey)) / 1e9;
  console.log("payer", payer.publicKey.toBase58(), "SOL", payerSol.toFixed(4));
  if (payerSol < 1.5) throw new Error(`Need ≥1.5 SOL on EXC, have ${payerSol}`);

  const pregrad = readMint("hackathon-pregrad-mint.json");
  const tales = readMint("talesfun-test-mint.json");

  // ─── 1. Bonding swaps (pre-bond) ───────────────────────────────────────
  console.log("\n══ 1) Bonding buy/sell on PREGRAD ══");
  {
    const trader = Keypair.generate();
    await fund(connection, payer, trader, 0.12);
    const wallet = new Wallet(trader);
    // getProgram(wallet, connection) — arg order matters for Anchor provider.
    const program = getProgram(wallet as never, connection);

    const ro = getReadOnlyProgram(connection);
    const [pda] = getTokenStatePDA(new PublicKey(pregrad.mint));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = await (ro.account as any).tokenState.fetch(pda);
    const tok = tokenStateToToken(state, pregrad.mint);
    checks.push({
      id: "pregrad-still-bonding",
      ok: tok.phase === "bonding",
      detail: `phase=${tok.phase} raised=${tok.solRaised.toFixed(3)}`,
    });

    try {
      const buy = await sendBondingSwapTx({
        program,
        mint: pregrad.mint,
        user: trader.publicKey,
        side: "buy",
        amountUi: 0.04,
      });
      checks.push({
        id: "bonding-buy",
        ok: Boolean(buy.signature),
        detail: `${buy.signature.slice(0, 16)} tokens=${buy.token_amount_raw}`,
      });
      await upsertCanonicalTrade({
        mint: pregrad.mint,
        signature: buy.signature,
        side: "buy",
        sol_amount_raw: buy.sol_amount_raw,
        token_amount_raw: buy.token_amount_raw,
        timestamp: buy.timestamp,
        wallet: trader.publicKey.toBase58(),
        price_sol: buy.price_sol,
        source: "bonding",
      }).catch(() => undefined);

      const held = await tokenUi(connection, pregrad.mint, trader.publicKey);
      const sellAmt = held * 0.45;
      if (sellAmt > 0) {
        const sell = await sendBondingSwapTx({
          program,
          mint: pregrad.mint,
          user: trader.publicKey,
          side: "sell",
          amountUi: sellAmt,
        });
        checks.push({
          id: "bonding-sell",
          ok: Boolean(sell.signature),
          detail: `${sell.signature.slice(0, 16)} solOut=${sell.sol_amount_raw}`,
        });
        await upsertCanonicalTrade({
          mint: pregrad.mint,
          signature: sell.signature,
          side: "sell",
          sol_amount_raw: sell.sol_amount_raw,
          token_amount_raw: sell.token_amount_raw,
          timestamp: sell.timestamp,
          wallet: trader.publicKey.toBase58(),
          price_sol: sell.price_sol,
          source: "bonding",
        }).catch(() => undefined);
      } else {
        checks.push({ id: "bonding-sell", ok: false, detail: "no tokens after buy" });
      }
    } catch (e) {
      checks.push({
        id: "bonding-swap",
        ok: false,
        detail: e instanceof Error ? e.message.slice(0, 240) : String(e),
      });
    }
  }

  // ─── 2. Omnipair swaps (post-bond) ─────────────────────────────────────
  console.log("\n══ 2) Omnipair buy/sell on TALESFUN ══");
  {
    const trader = Keypair.generate();
    await fund(connection, payer, trader, 0.08);
    const w = walletOf(trader);
    const pool = tales.gammPool!;
    try {
      let snap = await fetchOmnipairPoolSnapshot(
        connection,
        pool,
        tales.mint,
        trader.publicKey
      );
      if (!snap.ok) throw new Error(snap.message);
      const buy = await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: w as any,
        snapshot: snap.data,
        side: "buy",
        amountUi: 0.025,
        slippagePercent: 12,
      });
      checks.push({
        id: "omnipair-buy",
        ok: Boolean(buy.signature),
        detail: buy.signature.slice(0, 16),
      });

      snap = await fetchOmnipairPoolSnapshot(
        connection,
        pool,
        tales.mint,
        trader.publicKey
      );
      if (!snap.ok) throw new Error(snap.message);
      const held = await tokenUi(connection, tales.mint, trader.publicKey);
      const sellAmt = held * 0.5;
      if (!(sellAmt > 0)) throw new Error("no tokens after omnipair buy");
      const sell = await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: w as any,
        snapshot: snap.data,
        side: "sell",
        amountUi: sellAmt,
        slippagePercent: 12,
      });
      checks.push({
        id: "omnipair-sell",
        ok: Boolean(sell.signature),
        detail: `${sell.signature.slice(0, 16)} sold=${sellAmt.toFixed(2)}`,
      });
    } catch (e) {
      checks.push({
        id: "omnipair-swap",
        ok: false,
        detail: e instanceof Error ? e.message.slice(0, 240) : String(e),
      });
    }
  }

  // ─── 3. Borrow open → adjust → close ───────────────────────────────────
  console.log("\n══ 3) Borrow open / adjust / close ══");
  {
    const trader = Keypair.generate();
    await fund(connection, payer, trader, 0.12);
    const w = walletOf(trader);
    const pool = tales.gammPool!;
    try {
      let snap = await fetchOmnipairPoolSnapshot(
        connection,
        pool,
        tales.mint,
        trader.publicKey
      );
      if (!snap.ok) throw new Error(snap.message);
      await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: w as any,
        snapshot: snap.data,
        side: "buy",
        amountUi: 0.04,
        slippagePercent: 12,
      });
      await new Promise(r => setTimeout(r, 800));
      snap = await fetchOmnipairPoolSnapshot(
        connection,
        pool,
        tales.mint,
        trader.publicKey
      );
      if (!snap.ok) throw new Error(snap.message);
      const held = await tokenUi(connection, tales.mint, trader.publicKey);
      const coll = held * 0.8;
      if (!(coll > 0)) throw new Error("no collateral tokens");

      const opened = await sendOmnipairBorrowAgainstProjectTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: w as any,
        snapshot: snap.data,
        collateralTokenUi: coll,
      });
      checks.push({
        id: "borrow-open",
        ok: opened.sigs.length >= 1,
        detail: `sigs=${opened.sigs.length} ${opened.sigs[0]?.slice(0, 12) ?? ""}`,
      });

      snap = await fetchOmnipairPoolSnapshot(
        connection,
        pool,
        tales.mint,
        trader.publicKey
      );
      if (!snap.ok) throw new Error(snap.message);
      const mid = await fetchOmnipairUserPosition({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: w as any,
        snapshot: snap.data,
      });
      if (!mid) throw new Error("no position after borrow open");

      // Adjust: repay ~40% of SOL debt (borrow is SOL against project coll)
      const debtSol =
        mid.debt0Raw > BigInt(0) && mid.token0.equals(NATIVE_MINT)
          ? mid.debt0Raw
          : mid.debt1Raw > BigInt(0) && mid.token1.equals(NATIVE_MINT)
            ? mid.debt1Raw
            : BigInt(0);
      if (debtSol > BigInt(0)) {
        const repay = debtSol / BigInt(3);
        const adjusted = await sendOmnipairAdjustPositionTx({
          connection,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          wallet: w as any,
          snapshot: snap.data,
          repayMint: NATIVE_MINT,
          repayAmountRaw: repay,
        });
        checks.push({
          id: "borrow-adjust-repay",
          ok: adjusted.sigs.length >= 1,
          detail: `repayRaw=${repay.toString()} sig=${adjusted.sigs[0]?.slice(0, 12)}`,
        });
      } else {
        checks.push({
          id: "borrow-adjust-repay",
          ok: false,
          detail: "no SOL debt found to partially repay",
        });
      }

      snap = await fetchOmnipairPoolSnapshot(
        connection,
        pool,
        tales.mint,
        trader.publicKey
      );
      if (!snap.ok) throw new Error(snap.message);
      const closed = await sendOmnipairClosePositionTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: w as any,
        snapshot: snap.data,
        direction: "borrow",
      });
      checks.push({
        id: "borrow-close",
        ok: closed.alreadyClosed || closed.sigs.length >= 1,
        detail: closed.alreadyClosed
          ? "already-closed"
          : `sigs=${closed.sigs.length}`,
      });
    } catch (e) {
      checks.push({
        id: "borrow-flow",
        ok: false,
        detail: e instanceof Error ? e.message.slice(0, 280) : String(e),
      });
    }
  }

  // ─── 4. Leverage long + short ──────────────────────────────────────────
  console.log("\n══ 4) Leverage long + short open/close ══");
  {
    const pool = tales.gammPool!;
    const snap0 = await fetchOmnipairPoolSnapshot(
      connection,
      pool,
      tales.mint,
      null
    );
    if (!snap0.ok) throw new Error(snap0.message);
    const reserveSol = Number(snap0.data.reserveSolRaw) / 1e9;
    const maxLev = poolMaxLeverage(reserveSol);
    const lev = Math.min(1.25, maxLev);

    for (const direction of ["long", "short"] as const) {
      const trader = Keypair.generate();
      // Long: SOL quote-margin. Short: TOKEN margin (buy tokens first).
      await fund(connection, payer, trader, direction === "short" ? 0.1 : 0.08);
      const w = walletOf(trader);
      try {
        let snap = await fetchOmnipairPoolSnapshot(
          connection,
          pool,
          tales.mint,
          trader.publicKey
        );
        if (!snap.ok) throw new Error(snap.message);

        let marginUi = 0.025; // SOL for long
        if (direction === "short") {
          await sendOmnipairSwapTx({
            connection,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            wallet: w as any,
            snapshot: snap.data,
            side: "buy",
            amountUi: 0.035,
            slippagePercent: 12,
          });
          await new Promise(r => setTimeout(r, 800));
          snap = await fetchOmnipairPoolSnapshot(
            connection,
            pool,
            tales.mint,
            trader.publicKey
          );
          if (!snap.ok) throw new Error(snap.message);
          const held = await tokenUi(connection, tales.mint, trader.publicKey);
          marginUi = Math.max(held * 0.75, 1); // TOKEN units for short
          if (!(marginUi > 1)) throw new Error("short needs token margin after buy");
        }

        const opened = await sendOmnipairLeverageStepTx({
          connection,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          wallet: w as any,
          snapshot: snap.data,
          direction,
          marginUi,
          leverage: lev,
          slippagePercent: 14,
        });
        checks.push({
          id: `lev-${direction}-open`,
          ok: opened.sigs.length >= 1,
          detail: `lev=${lev} sigs=${opened.sigs.length}`,
        });

        const mid = await fetchOmnipairUserPosition({
          connection,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          wallet: w as any,
          snapshot: snap.data,
        });
        const live =
          mid &&
          (mid.collateral0 > BigInt(0) ||
            mid.collateral1 > BigInt(0) ||
            mid.debt0Raw > BigInt(0) ||
            mid.debt1Raw > BigInt(0));
        checks.push({
          id: `lev-${direction}-onchain`,
          ok: Boolean(live),
          detail: live ? "position live" : "missing after open",
        });

        snap = await fetchOmnipairPoolSnapshot(
          connection,
          pool,
          tales.mint,
          trader.publicKey
        );
        if (!snap.ok) throw new Error(snap.message);
        const closed = await sendOmnipairClosePositionTx({
          connection,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          wallet: w as any,
          snapshot: snap.data,
          direction,
        });
        checks.push({
          id: `lev-${direction}-close`,
          ok: closed.alreadyClosed || closed.sigs.length >= 1,
          detail: closed.alreadyClosed
            ? "already-closed"
            : `sigs=${closed.sigs.length}`,
        });
      } catch (e) {
        checks.push({
          id: `lev-${direction}`,
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 280) : String(e),
        });
      }
    }
  }

  const failed = checks.filter(c => !c.ok);
  const report = {
    at: new Date().toISOString(),
    payer: payer.publicKey.toBase58(),
    pregrad: pregrad.mint,
    talesfun: tales.mint,
    checks,
    summary: {
      pass: checks.filter(c => c.ok).length,
      fail: failed.length,
      failedIds: failed.map(c => c.id),
    },
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log("\n══ SUMMARY ══");
  console.log(JSON.stringify(report.summary, null, 2));
  for (const c of checks) {
    console.log(`${c.ok ? "✓" : "✗"} ${c.id}${c.detail ? ` — ${c.detail}` : ""}`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
