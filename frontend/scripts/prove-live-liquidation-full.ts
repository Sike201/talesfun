/**
 * Full live liquidation proof (V2-aligned 1-minute EMA):
 *   A) Borrow (token coll / SOL debt) → whale DUMP → keeper liquidates
 *   B) Short (SOL coll / token debt) → whale PUMP → keeper liquidates
 * Every swap is upserted to Activity via upsertCanonicalTrade.
 *
 * Resumes `.e2e-tmp/liq-test-mint.json` (60s halfLife pool) by default.
 *
 *   npx tsx --env-file=.env.local scripts/prove-live-liquidation-full.ts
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
  fetchOmnipairUserPosition,
  sendOmnipairAddCollateralTx,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairBorrowTx,
  sendOmnipairLiquidateTx,
} from "../src/lib/omnipairLending";
import { scanAndLiquidatePair } from "../src/lib/omnipairLiquidationKeeper";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade";

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".e2e-tmp/live-liquidation-full-proof.json");
const META = path.join(ROOT, ".e2e-tmp/liq-test-mint.json");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";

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

async function tokBal(
  connection: Connection,
  mint: PublicKey,
  owner: PublicKey
): Promise<bigint> {
  try {
    return (
      await getAccount(connection, getAssociatedTokenAddressSync(mint, owner))
    ).amount;
  } catch {
    return 0n;
  }
}

async function persistSwap(params: {
  mint: string;
  wallet: string;
  side: "buy" | "sell";
  signature: string;
  fill: {
    sol_amount_raw: string;
    token_amount_raw: string;
    timestamp: string;
    price_sol: number;
  };
}) {
  await upsertCanonicalTrade({
    mint: params.mint,
    signature: params.signature,
    side: params.side,
    sol_amount_raw: params.fill.sol_amount_raw,
    token_amount_raw: params.fill.token_amount_raw,
    timestamp: params.fill.timestamp,
    wallet: params.wallet,
    price_sol: params.fill.price_sol,
    source: "omnipair",
  });
  console.log(`[activity] ${params.side} ${params.signature.slice(0, 12)}…`);
}

async function swapAndPersist(params: {
  connection: Connection;
  wallet: AnchorWallet;
  pair: string;
  mint: string;
  side: "buy" | "sell";
  amountUi: number;
  slippagePercent?: number;
}) {
  const snap = await fetchOmnipairPoolSnapshot(
    params.connection,
    params.pair,
    params.mint,
    params.wallet.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);
  const r = await sendOmnipairSwapTx({
    connection: params.connection,
    wallet: params.wallet,
    snapshot: snap.data,
    side: params.side,
    amountUi: params.amountUi,
    slippagePercent: params.slippagePercent ?? 25,
  });
  await persistSwap({
    mint: params.mint,
    wallet: params.wallet.publicKey.toBase58(),
    side: params.side,
    signature: r.signature,
    fill: r.fill,
  });
  return r;
}

async function fund(
  connection: Connection,
  from: Keypair,
  to: PublicKey,
  sol: number
) {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports: Math.round(sol * LAMPORTS_PER_SOL),
    })
  );
  await sendAndConfirmTransaction(connection, tx, [from], {
    commitment: "confirmed",
  });
}

async function liquidateUntil(
  connection: Connection,
  keeperW: AnchorWallet,
  pair: string,
  mint: PublicKey,
  victim: PublicKey,
  collateralMint: PublicKey,
  label: string,
  maxPasses = 16
): Promise<{ sig: string | null; leftRight: { left: string; right: string; ratio: number } | null }> {
  let sig: string | null = null;
  let leftRight: { left: string; right: string; ratio: number } | null = null;

  for (let i = 1; i <= maxPasses && !sig; i++) {
    const snap = await fetchOmnipairPoolSnapshot(
      connection,
      pair,
      mint.toBase58(),
      null
    );
    if (!snap.ok) throw new Error(snap.message);

    try {
      const r = await sendOmnipairLiquidateTx({
        connection,
        wallet: keeperW,
        snapshot: snap.data,
        positionOwner: victim,
        collateralMint,
      });
      sig = r.signature;
      console.log(`\n🔥 [${label}] LIQUIDATED pass ${i}: ${r.signature}`);
      break;
    } catch (e: unknown) {
      const err = e as { message?: string; logs?: string[] };
      const left = err.logs
        ?.find(l => /Left:/.test(l))
        ?.match(/Left:\s*(\d+)/)?.[1];
      const right = err.logs
        ?.find(l => /Right:/.test(l))
        ?.match(/Right:\s*(\d+)/)?.[1];
      if (left && right) {
        leftRight = {
          left,
          right,
          ratio: Number(left) / Number(right),
        };
        console.log(
          `  [${label} pass ${i}] Left=${left} Right=${right} ratio=${leftRight.ratio.toFixed(4)}`
        );
      } else {
        console.log(
          `  [${label} pass ${i}] ${String(err.message || e).slice(0, 140)}`
        );
      }
      if (
        err.message &&
        !/0x178d|NotUndercollateralized/i.test(err.message)
      ) {
        console.warn(`  [${label}] unexpected — continuing`);
      }
    }

    const pass = await scanAndLiquidatePair({
      connection,
      keeperWallet: keeperW,
      snapshot: snap.data,
      dryRun: false,
    });
    const hit = pass.liquidated.find(l => l.owner === victim.toBase58());
    if (hit) {
      sig = hit.signature;
      console.log(`\n🔥 [${label}] KEEPER LIQUIDATED: ${hit.signature}`);
      break;
    }

    // Side-aware EMA poke: sell after dumps, tiny buy after pumps — but keep pressure
    await sleep(12_000);
  }
  return { sig, leftRight };
}

async function main() {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  if (!fs.existsSync(META)) {
    throw new Error(
      `Missing ${META}. Run prove-live-liquidation.ts once to create the 60s pool, or set mint/pair there.`
    );
  }
  const meta = JSON.parse(fs.readFileSync(META, "utf8")) as {
    mint: string;
    gammPool: string;
    ticker?: string;
    halfLifeMs?: string;
  };
  const mint = new PublicKey(meta.mint);
  const pair = meta.gammPool;
  if (!pair) throw new Error("meta.gammPool missing");

  const connection = new Connection(RPC, "confirmed");
  const keeper = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON!))
  );
  const keeperW = kpWallet(keeper);
  console.log(
    `[init] keeper=${keeper.publicKey.toBase58()} mint=${mint.toBase58()} pair=${pair} halfLifeMs=${meta.halfLifeMs}`
  );

  const proof: Record<string, unknown> = {
    mint: mint.toBase58(),
    pair,
    ticker: meta.ticker || null,
    halfLifeMs: meta.halfLifeMs || null,
    at: new Date().toISOString(),
  };

  // ═══════════════════════════════════════════════════════════════════════
  // A) BORROW → DUMP → LIQUIDATE
  // ═══════════════════════════════════════════════════════════════════════
  {
    console.log("\n======== A) BORROW + DUMP ========");
    const victim = Keypair.generate();
    const victimW = kpWallet(victim);
    await fund(connection, keeper, victim.publicKey, 0.22);
    console.log(`[A] victim=${victim.publicKey.toBase58()}`);

    await swapAndPersist({
      connection,
      wallet: victimW,
      pair,
      mint: mint.toBase58(),
      side: "buy",
      amountUi: 0.07,
      slippagePercent: 15,
    });
    const vTok = await tokBal(connection, mint, victim.publicKey);
    const collUi = (Number(vTok) / 1e6) * 0.92;

    let opened = false;
    for (const frac of [0.85, 0.7, 0.55, 0.4]) {
      const snap = await fetchOmnipairPoolSnapshot(
        connection,
        pair,
        mint.toBase58(),
        victim.publicKey
      );
      if (!snap.ok) throw new Error(snap.message);
      try {
        const r = await sendOmnipairBorrowAgainstProjectTx({
          connection,
          wallet: victimW,
          snapshot: snap.data,
          collateralTokenUi: collUi,
          borrowSolUi: collUi * snap.data.spotPriceSol * frac,
        });
        console.log(
          `[A] borrow frac=${frac} sol=${r.borrowedSolUi.toFixed(6)} sig=${r.borrowSig.slice(0, 12)}…`
        );
        opened = true;
        break;
      } catch (e) {
        console.warn(
          `[A] borrow frac=${frac} rejected: ${e instanceof Error ? e.message.slice(0, 100) : e}`
        );
      }
    }
    if (!opened) throw new Error("[A] could not open borrow");

    // Whale dumps hard (sell-only)
    let remaining = await tokBal(connection, mint, keeper.publicKey);
    for (let i = 0; i < 5 && remaining > 1_000_000n; i++) {
      const ui = Math.min(Number(remaining) / 1e6, Number(remaining) / 1e6 / 2);
      if (ui < 100) break;
      try {
        await swapAndPersist({
          connection,
          wallet: keeperW,
          pair,
          mint: mint.toBase58(),
          side: "sell",
          amountUi: ui * 0.95,
          slippagePercent: 45,
        });
        remaining = await tokBal(connection, mint, keeper.publicKey);
        const s = await fetchOmnipairPoolSnapshot(
          connection,
          pair,
          mint.toBase58(),
          null
        );
        if (s.ok)
          console.log(
            `[A] dump#${i + 1} spot=${s.data.spotPriceSol.toExponential(3)}`
          );
      } catch (e) {
        console.warn(
          `[A] dump#${i + 1} ${e instanceof Error ? e.message.slice(0, 100) : e}`
        );
        break;
      }
    }

    // sell-only pokes while waiting
    const borrowLiq = await (async () => {
      for (let poke = 0; poke < 12; poke++) {
        const r = await liquidateUntil(
          connection,
          keeperW,
          pair,
          mint,
          victim.publicKey,
          mint,
          "BORROW",
          1
        );
        if (r.sig) return r;
        const pokeTok = await tokBal(connection, mint, keeper.publicKey);
        if (pokeTok > 50_000n) {
          try {
            await swapAndPersist({
              connection,
              wallet: keeperW,
              pair,
              mint: mint.toBase58(),
              side: "sell",
              amountUi: Math.min(Number(pokeTok) / 1e6, 3000),
              slippagePercent: 40,
            });
          } catch {
            /* ignore */
          }
        }
        await sleep(10_000);
      }
      return liquidateUntil(
        connection,
        keeperW,
        pair,
        mint,
        victim.publicKey,
        mint,
        "BORROW",
        1
      );
    })();

    proof.borrow = {
      ok: Boolean(borrowLiq.sig),
      victim: victim.publicKey.toBase58(),
      liquidated: borrowLiq.sig,
      explorer: borrowLiq.sig
        ? `https://explorer.solana.com/tx/${borrowLiq.sig}?cluster=devnet`
        : null,
      lastLeftRight: borrowLiq.leftRight,
    };
    if (!borrowLiq.sig) throw new Error("[A] borrow liquidation failed");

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

  // ═══════════════════════════════════════════════════════════════════════
  // B) SHORT → PUMP → LIQUIDATE
  // ═══════════════════════════════════════════════════════════════════════
  {
    console.log("\n======== B) SHORT + PUMP ========");
    const victim = Keypair.generate();
    const victimW = kpWallet(victim);
    await fund(connection, keeper, victim.publicKey, 0.28);
    console.log(`[B] victim=${victim.publicKey.toBase58()}`);

    // Post SOL collateral, borrow project tokens (= short)
    let snap = await fetchOmnipairPoolSnapshot(
      connection,
      pair,
      mint.toBase58(),
      victim.publicKey
    );
    if (!snap.ok) throw new Error(snap.message);
    const collLamports = BigInt(90_000_000); // 0.09 SOL
    await sendOmnipairAddCollateralTx({
      connection,
      wallet: victimW,
      snapshot: snap.data,
      collateralMint: NATIVE_MINT,
      amountRaw: collLamports,
    });
    console.log(`[B] deposited 0.09 SOL collateral`);

    snap = await fetchOmnipairPoolSnapshot(
      connection,
      pair,
      mint.toBase58(),
      victim.publicKey
    );
    if (!snap.ok) throw new Error(snap.message);
    const spot = snap.data.spotPriceSol;
    const hiGuess = Math.floor((0.09 / spot) * 1e6);
    let borrowedRaw = 0n;
    for (const frac of [0.8, 0.65, 0.5, 0.35, 0.25]) {
      const tryRaw = BigInt(Math.max(1_000_000, Math.floor(hiGuess * frac)));
      try {
        const s2 = await fetchOmnipairPoolSnapshot(
          connection,
          pair,
          mint.toBase58(),
          victim.publicKey
        );
        if (!s2.ok) throw new Error(s2.message);
        await sendOmnipairBorrowTx({
          connection,
          wallet: victimW,
          snapshot: s2.data,
          borrowMint: mint,
          amountRaw: tryRaw,
        });
        borrowedRaw = tryRaw;
        console.log(
          `[B] short-borrow ${(Number(tryRaw) / 1e6).toFixed(0)} tokens frac=${frac}`
        );
        break;
      } catch (e) {
        console.warn(
          `[B] borrow frac=${frac}: ${e instanceof Error ? e.message.slice(0, 100) : e}`
        );
      }
    }
    if (borrowedRaw <= 0n) throw new Error("[B] could not open short borrow");

    // Whale pumps with SOL buys
    const spotBefore = (
      await fetchOmnipairPoolSnapshot(connection, pair, mint.toBase58(), null)
    );
    if (!spotBefore.ok) throw new Error(spotBefore.message);
    for (const amt of [1.2, 1.0, 0.8]) {
      try {
        await swapAndPersist({
          connection,
          wallet: keeperW,
          pair,
          mint: mint.toBase58(),
          side: "buy",
          amountUi: amt,
          slippagePercent: 20,
        });
        const s = await fetchOmnipairPoolSnapshot(
          connection,
          pair,
          mint.toBase58(),
          null
        );
        if (s.ok)
          console.log(
            `[B] pump ${amt} SOL → spot=${s.data.spotPriceSol.toExponential(3)} (${(s.data.spotPriceSol / spotBefore.data.spotPriceSol).toFixed(2)}x)`
          );
      } catch (e) {
        console.warn(
          `[B] pump warn: ${e instanceof Error ? e.message.slice(0, 100) : e}`
        );
      }
    }

    const shortLiq = await (async () => {
      for (let poke = 0; poke < 14; poke++) {
        const r = await liquidateUntil(
          connection,
          keeperW,
          pair,
          mint,
          victim.publicKey,
          NATIVE_MINT,
          "SHORT",
          1
        );
        if (r.sig) return r;
        // tiny buy poke keeps EMA rising toward pumped spot
        try {
          await swapAndPersist({
            connection,
            wallet: keeperW,
            pair,
            mint: mint.toBase58(),
            side: "buy",
            amountUi: 0.01,
            slippagePercent: 15,
          });
        } catch {
          /* ignore */
        }
        await sleep(12_000);
      }
      return { sig: null as string | null, leftRight: null };
    })();

    proof.short = {
      ok: Boolean(shortLiq.sig),
      victim: victim.publicKey.toBase58(),
      liquidated: shortLiq.sig,
      explorer: shortLiq.sig
        ? `https://explorer.solana.com/tx/${shortLiq.sig}?cluster=devnet`
        : null,
      lastLeftRight: shortLiq.leftRight,
    };
    if (!shortLiq.sig) throw new Error("[B] short liquidation failed");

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

  // Activity count
  const sbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (sbUrl && sbKey) {
    const sb = createClient(sbUrl, sbKey);
    const { data, count } = await sb
      .from("trades")
      .select("signature,side", { count: "exact" })
      .eq("mint", mint.toBase58())
      .order("timestamp", { ascending: false })
      .limit(30);
    proof.activityRows = count ?? data?.length ?? 0;
    proof.activitySample = (data || []).slice(0, 10).map(r => ({
      side: r.side,
      signature: String(r.signature).slice(0, 12),
    }));
    console.log(
      `\n[activity] ${proof.activityRows} rows for mint (showing ${(data || []).length})`
    );
  }

  proof.ok =
    Boolean((proof.borrow as { ok?: boolean })?.ok) &&
    Boolean((proof.short as { ok?: boolean })?.ok);
  fs.writeFileSync(OUT, JSON.stringify(proof, null, 2));
  console.log("\n✅ FULL LIVE LIQUIDATION PROOF");
  console.log(JSON.stringify(proof, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch(e => {
    console.error("FATAL:", e);
    try {
      if (fs.existsSync(OUT)) {
        /* keep partial */
      }
    } catch {
      /* ignore */
    }
    process.exit(1);
  });
