/**
 * Short + pump liquidation on an existing 60s-EMA pool (liq-test-mint.json).
 * Persists every swap to Activity.
 *
 *   npx tsx --env-file=.env.local scripts/prove-live-short-liquidation.ts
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
import {
  NATIVE_MINT,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { createClient } from "@supabase/supabase-js";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  sendOmnipairAddCollateralTx,
  sendOmnipairBorrowTx,
  sendOmnipairLiquidateTx,
} from "../src/lib/omnipairLending";
import { scanAndLiquidatePair } from "../src/lib/omnipairLiquidationKeeper";
import {
  persistOmnipairActivity,
  upsertCanonicalTrade,
} from "../src/lib/persistCanonicalTrade";

const ROOT = path.resolve(__dirname, "..");
const META = path.join(ROOT, ".e2e-tmp/liq-test-mint.json");
const OUT = path.join(ROOT, ".e2e-tmp/live-short-liquidation-proof.json");
const BORROW_PROOF = path.join(ROOT, ".e2e-tmp/live-liquidation-proof.json");

function loadEnv() {
  const p = path.join(ROOT, ".env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    )
      v = v.slice(1, -1);
    if (!process.env[k]) process.env[k] = v;
  }
}
loadEnv();

function kpWallet(kp: Keypair): AnchorWallet {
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
  } as AnchorWallet;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main() {
  const meta = JSON.parse(fs.readFileSync(META, "utf8")) as {
    mint: string;
    gammPool: string;
    halfLifeMs?: string;
  };
  const mint = new PublicKey(meta.mint);
  const pair = meta.gammPool;
  const connection = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com",
    "confirmed"
  );
  const keeper = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON!))
  );
  const keeperW = kpWallet(keeper);
  const victim = Keypair.generate();
  const victimW = kpWallet(victim);

  console.log(`[init] short test on ${mint.toBase58()} halfLife=${meta.halfLifeMs}`);
  console.log(`[init] victim=${victim.publicKey.toBase58()}`);

  await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: keeper.publicKey,
        toPubkey: victim.publicKey,
        lamports: Math.round(0.3 * LAMPORTS_PER_SOL),
      })
    ),
    [keeper],
    { commitment: "confirmed" }
  );

  let snap = await fetchOmnipairPoolSnapshot(
    connection,
    pair,
    mint.toBase58(),
    victim.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);

  await sendOmnipairAddCollateralTx({
    connection,
    wallet: victimW,
    snapshot: snap.data,
    collateralMint: NATIVE_MINT,
    amountRaw: BigInt(100_000_000), // 0.1 SOL
  });
  console.log("[1] posted 0.1 SOL collateral");

  snap = await fetchOmnipairPoolSnapshot(
    connection,
    pair,
    mint.toBase58(),
    victim.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);
  const spot = snap.data.spotPriceSol;
  const hi = Math.floor((0.1 / spot) * 1e6);
  let borrowed = 0n;
  for (const frac of [0.82, 0.7, 0.55, 0.4, 0.28]) {
    const raw = BigInt(Math.max(1_000_000, Math.floor(hi * frac)));
    try {
      const s2 = await fetchOmnipairPoolSnapshot(
        connection,
        pair,
        mint.toBase58(),
        victim.publicKey
      );
      if (!s2.ok) throw new Error(s2.message);
      const shortSig = await sendOmnipairBorrowTx({
        connection,
        wallet: victimW,
        snapshot: s2.data,
        borrowMint: mint,
        amountRaw: raw,
      });
      borrowed = raw;
      console.log(`[1] borrowed ${(Number(raw) / 1e6).toFixed(0)} tokens frac=${frac}`);
      await persistOmnipairActivity({
        mint: mint.toBase58(),
        signature: shortSig,
        side: "short",
        sol_amount_raw: "100000000",
        token_amount_raw: raw.toString(),
        timestamp: new Date().toISOString(),
        wallet: victim.publicKey.toBase58(),
        price_sol: s2.data.spotPriceSol,
        source: "omnipair",
      });
      console.log(`[activity] short ${shortSig.slice(0, 12)}…`);
      break;
    } catch (e) {
      console.warn(`[1] frac=${frac} ${e instanceof Error ? e.message.slice(0, 100) : e}`);
    }
  }
  if (!borrowed) throw new Error("could not open short");

  const persist = async (
    side: "buy" | "sell",
    amountUi: number,
    slip = 20
  ) => {
    const s = await fetchOmnipairPoolSnapshot(
      connection,
      pair,
      mint.toBase58(),
      keeper.publicKey
    );
    if (!s.ok) throw new Error(s.message);
    const r = await sendOmnipairSwapTx({
      connection,
      wallet: keeperW,
      snapshot: s.data,
      side,
      amountUi,
      slippagePercent: slip,
    });
    await upsertCanonicalTrade({
      mint: mint.toBase58(),
      signature: r.signature,
      side,
      sol_amount_raw: r.fill.sol_amount_raw,
      token_amount_raw: r.fill.token_amount_raw,
      timestamp: r.fill.timestamp,
      wallet: keeper.publicKey.toBase58(),
      price_sol: r.fill.price_sol,
      source: "omnipair",
    });
    console.log(`[activity] ${side} ${r.signature.slice(0, 12)}…`);
    return r;
  };

  const spot0 = (
    await fetchOmnipairPoolSnapshot(connection, pair, mint.toBase58(), null)
  );
  if (!spot0.ok) throw new Error(spot0.message);
  for (const amt of [2.0, 1.5, 1.0]) {
    try {
      await persist("buy", amt, 25);
      const s = await fetchOmnipairPoolSnapshot(
        connection,
        pair,
        mint.toBase58(),
        null
      );
      if (s.ok)
        console.log(
          `[2] pump ${amt} SOL → ${s.data.spotPriceSol.toExponential(3)} (${(s.data.spotPriceSol / spot0.data.spotPriceSol).toFixed(2)}x)`
        );
    } catch (e) {
      console.warn(`[2] pump ${amt}: ${e instanceof Error ? e.message.slice(0, 100) : e}`);
    }
  }

  let liq: string | null = null;
  let lastLR: { left: string; right: string; ratio: number } | null = null;
  for (let i = 1; i <= 18 && !liq; i++) {
    const s = await fetchOmnipairPoolSnapshot(
      connection,
      pair,
      mint.toBase58(),
      null
    );
    if (!s.ok) throw new Error(s.message);
    try {
      const r = await sendOmnipairLiquidateTx({
        connection,
        wallet: keeperW,
        snapshot: s.data,
        positionOwner: victim.publicKey,
        collateralMint: NATIVE_MINT,
      });
      liq = r.signature;
      console.log(`\n🔥 SHORT LIQUIDATED pass ${i}: ${r.signature}`);
      await persistOmnipairActivity({
        mint: mint.toBase58(),
        signature: r.signature,
        side: "liquidate",
        sol_amount_raw: "100000000",
        token_amount_raw: borrowed.toString(),
        timestamp: new Date().toISOString(),
        wallet: keeper.publicKey.toBase58(),
        price_sol: s.data.spotPriceSol,
        source: "omnipair",
      });
      console.log(`[activity] liquidate ${r.signature.slice(0, 12)}…`);
      break;
    } catch (e: unknown) {
      const err = e as { message?: string; logs?: string[] };
      const left = err.logs?.find(l => /Left:/.test(l))?.match(/Left:\s*(\d+)/)?.[1];
      const right = err.logs?.find(l => /Right:/.test(l))?.match(/Right:\s*(\d+)/)?.[1];
      if (left && right) {
        lastLR = { left, right, ratio: Number(left) / Number(right) };
        console.log(
          `  [pass ${i}] Left=${left} Right=${right} ratio=${lastLR.ratio.toFixed(4)}`
        );
      } else console.log(`  [pass ${i}] ${String(err.message || e).slice(0, 120)}`);
    }
    const pass = await scanAndLiquidatePair({
      connection,
      keeperWallet: keeperW,
      snapshot: s.data,
      dryRun: false,
    });
    const hit = pass.liquidated.find(l => l.owner === victim.publicKey.toBase58());
    if (hit) {
      liq = hit.signature;
      console.log(`\n🔥 KEEPER SHORT LIQUIDATED: ${hit.signature}`);
      break;
    }
    try {
      await persist("buy", 0.015, 15);
    } catch {
      /* ignore */
    }
    await sleep(12_000);
  }

  if (!liq) throw new Error(`short liquidation failed last=${JSON.stringify(lastLR)}`);

  let activityRows = 0;
  const sbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (sbUrl && sbKey) {
    const sb = createClient(sbUrl, sbKey);
    const { count } = await sb
      .from("trades")
      .select("signature", { count: "exact", head: true })
      .eq("mint", mint.toBase58());
    activityRows = count ?? 0;
  }

  const borrowPrev = fs.existsSync(BORROW_PROOF)
    ? JSON.parse(fs.readFileSync(BORROW_PROOF, "utf8"))
    : null;

  const proof = {
    ok: true,
    mint: mint.toBase58(),
    pair,
    halfLifeMs: meta.halfLifeMs,
    short: {
      ok: true,
      victim: victim.publicKey.toBase58(),
      liquidated: liq,
      explorer: `https://explorer.solana.com/tx/${liq}?cluster=devnet`,
    },
    borrow: borrowPrev
      ? {
          ok: borrowPrev.ok,
          liquidated: borrowPrev.liquidated,
          explorer: borrowPrev.explorer,
        }
      : null,
    activityRows,
    at: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(proof, null, 2));

  // Combined full proof
  fs.writeFileSync(
    path.join(ROOT, ".e2e-tmp/live-liquidation-full-proof.json"),
    JSON.stringify(
      {
        ok: Boolean(borrowPrev?.ok) && true,
        mint: mint.toBase58(),
        pair,
        halfLifeMs: meta.halfLifeMs,
        borrow: proof.borrow,
        short: proof.short,
        activityRows,
        at: new Date().toISOString(),
      },
      null,
      2
    )
  );

  console.log("\n✅ SHORT LIQUIDATION PROVEN");
  console.log(JSON.stringify(proof, null, 2));

  try {
    const bal = await connection.getBalance(victim.publicKey);
    if (bal > 10_000) {
      await sendAndConfirmTransaction(
        connection,
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: victim.publicKey,
            toPubkey: keeper.publicKey,
            lamports: bal - 5_000,
          })
        ),
        [victim],
        { commitment: "confirmed" }
      );
    }
  } catch {
    /* ignore */
  }
}

main()
  .then(() => process.exit(0))
  .catch(e => {
    console.error("FATAL:", e);
    process.exit(1);
  });
