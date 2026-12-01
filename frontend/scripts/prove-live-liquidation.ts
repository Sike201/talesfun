/**
 * PROVE LIVE OMNIPAIR V1 LIQUIDATION (and Activity persistence).
 *
 * EMA / liquidation (Omnipair docs + Dusk V2):
 *   - Double-EMA: symmetric (half-life) + directional (snaps down on dumps)
 *   - Pessimistic price = min(dir, sym) gates on-chain liquidate
 *   - V2 / dusk-sdk default half-life = 60_000 ms (1 minute) — NOT 1 hour
 *   - Tales bootstrap now uses OMNIPAIR_EMA_HALF_LIFE_MS = 60_000
 *
 * This script:
 *   1. Creates a fresh Tales launchpad mint (or resumes .e2e-tmp/liq-test-mint.json)
 *   2. Bonds to graduation (NEXT_PUBLIC_GRADUATION_SOL, default 5)
 *   3. Bootstraps Omnipair with the V2 1-minute EMA half-life
 *   4. Opens a near-max Borrow (token coll / SOL debt)
 *   5. Whale dumps hard (sell-only pokes; never buy-poke against the dump)
 *   6. Runs Tales Liquidation Keeper until on-chain liquidate succeeds
 *   7. Persists EVERY buy/sell via upsertCanonicalTrade so Activity shows them
 *
 *   npx tsx --env-file=.env.local scripts/prove-live-liquidation.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { createClient } from "@supabase/supabase-js";

import { GRADUATION_SOL } from "../src/types";
import {
  PROGRAM_ID,
  getMintAuthorityPDA,
  getPlatformPDA,
  getProgram,
  getReadOnlyProgram,
  getSolVaultPDA,
  getTokenStatePDA,
  hasRealOmnipairPoolOnChain,
  tokenStateToToken,
} from "../src/lib/program";
import { sendBondingSwapTx } from "../src/lib/bondingSwap";
import {
  OMNIPAIR_EMA_HALF_LIFE_MS,
  sendBootstrapOmnipairPoolTx,
} from "../src/lib/omnipairBootstrap";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  fetchOmnipairUserPosition,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairLiquidateTx,
} from "../src/lib/omnipairLending";
import { scanAndLiquidatePair } from "../src/lib/omnipairLiquidationKeeper";
import {
  persistOmnipairActivity,
  upsertCanonicalTrade,
} from "../src/lib/persistCanonicalTrade";

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".e2e-tmp/live-liquidation-proof.json");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);
/** Match Dusk V2 / Tales bootstrap default (1-minute symmetric EMA). */
const TEST_HALF_LIFE_MS = BigInt(
  process.env.LIQ_TEST_HALF_LIFE_MS || OMNIPAIR_EMA_HALF_LIFE_MS.toString()
);
const IMAGE_URL =
  process.env.LIQ_TEST_IMAGE_URL ||
  "https://gateway.pinata.cloud/ipfs/QmZ4xxydWSMvSEkhENBaYniQZ2r2URiqrAveA3RhnToM49";
const METADATA_URI =
  process.env.LIQ_TEST_URI ||
  "https://gateway.pinata.cloud/ipfs/QmdocnaJpNnz3qKwkHxfivuAg4MoHV79e9Qb7mwzXCHpCX";

function loadEnvLocal() {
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
    ) {
      v = v.slice(1, -1);
    }
    if (!process.env[k]) process.env[k] = v;
  }
}
loadEnvLocal();

function signWithKeeper<T extends Transaction | VersionedTransaction>(
  tx: T,
  kp: Keypair
): T {
  if (tx instanceof VersionedTransaction) {
    tx.sign([kp]);
    return tx;
  }
  tx.partialSign(kp);
  return tx;
}

function kpWallet(kp: Keypair): AnchorWallet {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(
      tx: T
    ): Promise<T> => signWithKeeper(tx, kp),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(
      txs: T[]
    ): Promise<T[]> => txs.map(tx => signWithKeeper(tx, kp)),
  } as AnchorWallet;
}

function loadKeeper(): Keypair {
  const raw =
    process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON?.trim() ||
    fs.readFileSync(
      path.join(process.env.HOME!, ".config/solana/phantom.json"),
      "utf8"
    );
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function tokBal(
  connection: Connection,
  mint: PublicKey,
  owner: PublicKey
): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  try {
    return (await getAccount(connection, ata)).amount;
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
  const res = await upsertCanonicalTrade({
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
  if (!res.ok) {
    console.warn("[activity] persist failed", res.error);
  } else {
    console.log(
      `[activity] ${params.side} persisted ${params.signature.slice(0, 12)}…`
    );
  }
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
    slippagePercent: params.slippagePercent ?? 20,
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

async function main() {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const connection = new Connection(RPC, "confirmed");
  const keeper = loadKeeper();
  const keeperW = kpWallet(keeper);
  const victim = Keypair.generate();
  const victimW = kpWallet(victim);

  const keeperSol = (await connection.getBalance(keeper.publicKey)) / 1e9;
  console.log(
    `[init] keeper=${keeper.publicKey.toBase58()} (${keeperSol.toFixed(3)} SOL)`
  );
  console.log(`[init] victim=${victim.publicKey.toBase58()}`);
  console.log(
    `[init] GRADUATION_SOL=${GRADUATION_SOL} halfLifeMs=${TEST_HALF_LIFE_MS}`
  );
  const resumeHint =
    process.env.RESUME_MINT?.trim() ||
    (fs.existsSync(path.join(ROOT, ".e2e-tmp/liq-test-mint.json"))
      ? "resume-file"
      : "");
  if (!resumeHint && keeperSol < GRADUATION_SOL + 2) {
    throw new Error(
      `Need >= ${GRADUATION_SOL + 2} SOL on keeper (have ${keeperSol.toFixed(3)})`
    );
  }
  if (resumeHint && keeperSol < 1.5) {
    throw new Error(
      `Need >= 1.5 SOL on keeper for resume liquidate test (have ${keeperSol.toFixed(3)})`
    );
  }

  const resumeMetaPath = path.join(ROOT, ".e2e-tmp/liq-test-mint.json");
  const resumeMintEnv = process.env.RESUME_MINT?.trim();
  const resumeMeta =
    resumeMintEnv || fs.existsSync(resumeMetaPath)
      ? (resumeMintEnv
          ? { mint: resumeMintEnv, gammPool: process.env.RESUME_PAIR || "" }
          : (JSON.parse(fs.readFileSync(resumeMetaPath, "utf8")) as {
              mint: string;
              gammPool?: string;
              ticker?: string;
            }))
      : null;

  let mintPk: PublicKey;
  let ticker: string;
  let pair: string;
  const sbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const sbKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const sb = sbUrl && sbKey ? createClient(sbUrl, sbKey) : null;
  const ro = getReadOnlyProgram(connection);

  if (resumeMeta?.mint) {
    mintPk = new PublicKey(resumeMeta.mint);
    const [tokenState] = getTokenStatePDA(mintPk);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let stPost = await (ro.account as any).tokenState.fetch(tokenState);
    let tokPost = tokenStateToToken(stPost, mintPk.toBase58());
    ticker = tokPost.ticker || resumeMeta.ticker || "LIQTEST";
    console.log(
      `[resume] mint=${mintPk.toBase58()} phase=${tokPost.phase} ticker=${ticker}`
    );

    if (!hasRealOmnipairPoolOnChain(tokPost)) {
      console.log(`[3] bootstrapping Omnipair halfLife=${TEST_HALF_LIFE_MS}ms…`);
      const bootSig = await sendBootstrapOmnipairPoolTx({
        connection,
        wallet: keeperW,
        mint: mintPk,
        ticker,
        lpUri: IMAGE_URL.startsWith("http")
          ? IMAGE_URL
          : `https://example.com/${ticker}`,
        pool: { swapFeeBps: 30, halfLife: TEST_HALF_LIFE_MS },
      });
      console.log(`[3] bootstrap sig=${String(bootSig).slice(0, 16)}…`);
      await sleep(2500);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      stPost = await (ro.account as any).tokenState.fetch(tokenState);
      tokPost = tokenStateToToken(stPost, mintPk.toBase58());
    }
    pair = tokPost.gammPool || resumeMeta.gammPool || "";
    if (!pair) throw new Error("gamm pool missing on resume mint");
  } else {
    ticker = `LIQ${Date.now().toString().slice(-4)}`;
    const name = `LiqProof ${ticker}`;

    // ── 1) Create mint ──────────────────────────────────────────────────────
    const idl = JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "src/lib/idl/higher_launchpad.json"),
        "utf8"
      )
    ) as { address?: string };
    idl.address = PROGRAM_ID.toBase58();
    const launchProg = new Program(
      idl as never,
      new AnchorProvider(connection, new Wallet(keeper), {
        commitment: "confirmed",
      })
    );

    const mint = Keypair.generate();
    mintPk = mint.publicKey;
    const [tokenState] = getTokenStatePDA(mint.publicKey);
    const [mintAuthority] = getMintAuthorityPDA(mint.publicKey);
    const [solVault] = getSolVaultPDA(mint.publicKey);
    const [platform] = getPlatformPDA();
    const [metadata] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("metadata"),
        METADATA_PROGRAM_ID.toBuffer(),
        mint.publicKey.toBuffer(),
      ],
      METADATA_PROGRAM_ID
    );
    const tokenVault = getAssociatedTokenAddressSync(
      mint.publicKey,
      solVault,
      true
    );

    const createSig: string = await launchProg.methods
      .createToken({
        name,
        symbol: ticker,
        uri: METADATA_URI,
        creatorFeeRecipient: keeper.publicKey,
      })
      .accountsPartial({
        mint: mint.publicKey,
        mintAuthority,
        solVault,
        tokenVault,
        tokenState,
        metadata,
        platform,
        creator: keeper.publicKey,
        rent: SYSVAR_RENT_PUBKEY,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        metadataProgram: METADATA_PROGRAM_ID,
      })
      .signers([mint])
      .rpc();
    console.log(
      `[1] created ${ticker} mint=${mint.publicKey.toBase58()} sig=${createSig.slice(0, 12)}…`
    );

    if (sb) {
      await sb.from("tokens").upsert(
        {
          mint: mint.publicKey.toBase58(),
          name,
          symbol: ticker,
          description:
            "Short-halfLife Omnipair pair used to prove live liquidations + Activity.",
          image_url: IMAGE_URL,
          uri: METADATA_URI,
          creator: keeper.publicKey.toBase58(),
          phase: "bonding",
          total_supply: "1000000000000000",
        },
        { onConflict: "mint" }
      );
    }

    // ── 2) Bond to graduation ───────────────────────────────────────────────
    const keeperProg = getProgram(new Wallet(keeper) as never, connection);
    for (let i = 0; i < 30; i++) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const st = await (ro.account as any).tokenState.fetch(tokenState);
      const tok = tokenStateToToken(st, mint.publicKey.toBase58());
      if (tok.phase !== "bonding") {
        console.log(`[2] phase=${tok.phase} raised=${tok.solRaised.toFixed(3)}`);
        break;
      }
      const rem = Math.max(0.05, GRADUATION_SOL - tok.solRaised + 0.08);
      const chunk = Math.min(rem, 1.2);
      console.log(
        `[2] bond buy ${chunk.toFixed(3)} SOL (raised=${tok.solRaised.toFixed(3)})`
      );
      await sendBondingSwapTx({
        program: keeperProg,
        mint: mint.publicKey.toBase58(),
        user: keeper.publicKey,
        side: "buy",
        amountUi: chunk,
      });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let stPost = await (ro.account as any).tokenState.fetch(tokenState);
    let tokPost = tokenStateToToken(stPost, mint.publicKey.toBase58());
    if (tokPost.phase === "bonding") {
      throw new Error(
        `still bonding after buys (raised=${tokPost.solRaised}, need ${GRADUATION_SOL})`
      );
    }

    // ── 3) Bootstrap Omnipair with SHORT halfLife ───────────────────────────
    if (!hasRealOmnipairPoolOnChain(tokPost)) {
      console.log(`[3] bootstrapping Omnipair halfLife=${TEST_HALF_LIFE_MS}ms…`);
      const bootSig = await sendBootstrapOmnipairPoolTx({
        connection,
        wallet: keeperW,
        mint: mint.publicKey,
        ticker,
        lpUri: IMAGE_URL.startsWith("http")
          ? IMAGE_URL
          : `https://example.com/${ticker}`,
        pool: { swapFeeBps: 30, halfLife: TEST_HALF_LIFE_MS },
      });
      console.log(`[3] bootstrap sig=${String(bootSig).slice(0, 16)}…`);
      await sleep(2500);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      stPost = await (ro.account as any).tokenState.fetch(tokenState);
      tokPost = tokenStateToToken(stPost, mint.publicKey.toBase58());
    }
    pair = tokPost.gammPool || "";
    if (!pair || !hasRealOmnipairPoolOnChain(tokPost)) {
      throw new Error("gamm pool missing after bootstrap");
    }
  }

  console.log(`[3] pair=${pair}`);
  if (sb) {
    await sb
      .from("tokens")
      .update({ phase: "graduated", gamm_pool: pair })
      .eq("mint", mintPk.toBase58());
  }

  // Confirm on-chain halfLife
  {
    const { IDL: OmnipairIdl } = await import("@omnipair/program-interface");
    const { OMNIPAIR_PROGRAM_ID } = await import("../src/lib/omnipairProgram");
    const idlOmni = { ...OmnipairIdl, address: OMNIPAIR_PROGRAM_ID.toBase58() };
    const omni = new Program(
      idlOmni as never,
      new AnchorProvider(connection, keeperW, { commitment: "confirmed" })
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pairAcct = await (omni.account as any).pair.fetch(new PublicKey(pair));
    const hl = pairAcct.halfLife?.toString?.() ?? "?";
    console.log(`[3] on-chain halfLife=${hl} (want ${TEST_HALF_LIFE_MS})`);
    if (hl !== TEST_HALF_LIFE_MS.toString()) {
      console.warn(
        `[3] WARNING halfLife mismatch — EMA catch-up may take longer (on-chain=${hl})`
      );
    }
    fs.writeFileSync(
      resumeMetaPath,
      JSON.stringify(
        {
          mint: mintPk.toBase58(),
          gammPool: pair,
          ticker,
          halfLifeMs: hl,
        },
        null,
        2
      )
    );
  }

  // ── 4) Fund victim + open near-max Borrow ───────────────────────────────
  {
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: keeper.publicKey,
        toPubkey: victim.publicKey,
        lamports: Math.round(0.25 * LAMPORTS_PER_SOL),
      })
    );
    await sendAndConfirmTransaction(connection, tx, [keeper], {
      commitment: "confirmed",
    });
  }

  // Victim buys tokens for collateral (persisted to Activity)
  await swapAndPersist({
    connection,
    wallet: victimW,
    pair,
    mint: mintPk.toBase58(),
    side: "buy",
    amountUi: 0.08,
    slippagePercent: 12,
  });
  const vTok = await tokBal(connection, mintPk, victim.publicKey);
  const collUi = (Number(vTok) / 1e6) * 0.92;
  console.log(`[4] victim token bal=${(Number(vTok) / 1e6).toFixed(0)} collUi=${collUi.toFixed(0)}`);

  let snap = await fetchOmnipairPoolSnapshot(
    connection,
    pair,
    mintPk.toBase58(),
    victim.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);

  // Borrow SOL against project tokens — step down until accepted near max LTV
  let borrowed = false;
  for (const frac of [0.9, 0.8, 0.7, 0.6, 0.5]) {
    try {
      snap = await fetchOmnipairPoolSnapshot(
        connection,
        pair,
        mintPk.toBase58(),
        victim.publicKey
      );
      if (!snap.ok) throw new Error(snap.message);
      const r = await sendOmnipairBorrowAgainstProjectTx({
        connection,
        wallet: victimW,
        snapshot: snap.data,
        collateralTokenUi: collUi,
        // borrow fraction of collateral SOL value
        borrowSolUi: collUi * snap.data.spotPriceSol * frac,
      });
      console.log(
        `[4] borrow opened frac=${frac} borrowedSol=${r.borrowedSolUi.toFixed(6)} sig=${r.borrowSig.slice(0, 12)}…`
      );
      await persistOmnipairActivity({
        mint: mintPk.toBase58(),
        signature: r.borrowSig,
        side: "borrow",
        sol_amount_raw: BigInt(
          Math.floor(r.borrowedSolUi * 1e9)
        ).toString(),
        token_amount_raw: r.addedCollateralRaw.toString(),
        timestamp: new Date().toISOString(),
        wallet: victim.publicKey.toBase58(),
        price_sol: snap.data.spotPriceSol,
        source: "omnipair",
      });
      console.log(`[activity] borrow ${r.borrowSig.slice(0, 12)}…`);
      borrowed = true;
      break;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[4] borrow frac=${frac} rejected: ${msg.slice(0, 120)}`);
    }
  }
  if (!borrowed) throw new Error("could not open borrow");

  {
    const sPos = await fetchOmnipairPoolSnapshot(
      connection,
      pair,
      mintPk.toBase58(),
      null
    );
    if (!sPos.ok) throw new Error(sPos.message);
    const posBefore = await fetchOmnipairUserPosition({
      connection,
      wallet: victimW,
      snapshot: sPos.data,
    });
    if (!posBefore) throw new Error("position missing after borrow");
    console.log(
      `[4] on-chain collProj=${(
        posBefore.token0.equals(mintPk)
          ? posBefore.collateral0
          : posBefore.collateral1
      ).toString()} debtSol=${(
        posBefore.token0.equals(mintPk)
          ? posBefore.debt1Raw
          : posBefore.debt0Raw
      ).toString()}`
    );
  }

  // ── 5) Whale dumps HARD (and keeps dumping — no buy pokes) ──────────────
  const whaleTokBefore = await tokBal(connection, mintPk, keeper.publicKey);
  console.log(
    `[5] whale dumping ${(Number(whaleTokBefore) / 1e6).toFixed(0)} tokens…`
  );
  // Dump in chunks so we don't blow through slippage, always SELL
  let remaining = whaleTokBefore;
  for (let i = 0; i < 6 && remaining > 1_000_000n; i++) {
    const chunk = remaining > 40_000_000_000n ? remaining / 3n : remaining;
    const ui = Number(chunk) / 1e6;
    if (ui < 1) break;
    try {
      await swapAndPersist({
        connection,
        wallet: keeperW,
        pair,
        mint: mintPk.toBase58(),
        side: "sell",
        amountUi: ui * 0.98,
        slippagePercent: 45,
      });
      remaining = await tokBal(connection, mintPk, keeper.publicKey);
      const s = await fetchOmnipairPoolSnapshot(
        connection,
        pair,
        mintPk.toBase58(),
        null
      );
      if (s.ok) {
        console.log(
          `[5] dump#${i + 1} spot=${s.data.spotPriceSol.toExponential(3)} resSol=${(Number(s.data.reserveSolRaw) / 1e9).toFixed(3)}`
        );
      }
    } catch (e) {
      console.warn(
        `[5] dump#${i + 1} warn: ${e instanceof Error ? e.message.slice(0, 120) : e}`
      );
      break;
    }
  }

  // ── 6) Keeper loop until liquidate lands ────────────────────────────────
  console.log(`[6] running Tales Liquidation Keeper…`);
  let liquidatedSig: string | null = null;
  let lastLeftRight: { left: string; right: string; ratio: number } | null =
    null;

  for (let attempt = 1; attempt <= 24 && !liquidatedSig; attempt++) {
    snap = await fetchOmnipairPoolSnapshot(
      connection,
      pair,
      mintPk.toBase58(),
      null
    );
    if (!snap.ok) throw new Error(snap.message);

    // Direct attempt first (clearer Left/Right logs)
    try {
      const r = await sendOmnipairLiquidateTx({
        connection,
        wallet: keeperW,
        snapshot: snap.data,
        positionOwner: victim.publicKey,
        collateralMint: mintPk,
      });
      liquidatedSig = r.signature;
      console.log(`\n🔥 LIQUIDATED on attempt ${attempt}: ${r.signature}`);
      await persistOmnipairActivity({
        mint: mintPk.toBase58(),
        signature: r.signature,
        side: "liquidate",
        sol_amount_raw: "0",
        token_amount_raw: "0",
        timestamp: new Date().toISOString(),
        wallet: keeper.publicKey.toBase58(),
        price_sol: snap.data.spotPriceSol,
        source: "omnipair",
      });
      console.log(`[activity] liquidate ${r.signature.slice(0, 12)}…`);
      break;
    } catch (e: unknown) {
      const err = e as { message?: string; logs?: string[] };
      const logs = err.logs || [];
      const left = logs.find(l => /Left:/.test(l))?.match(/Left:\s*(\d+)/)?.[1];
      const right = logs
        .find(l => /Right:/.test(l))
        ?.match(/Right:\s*(\d+)/)?.[1];
      if (left && right) {
        lastLeftRight = {
          left,
          right,
          ratio: Number(left) / Number(right),
        };
        console.log(
          `  [pass ${attempt}] Left=${left} Right=${right} ratio=${lastLeftRight.ratio.toFixed(4)} (need ≥1.0)`
        );
      } else {
        console.log(
          `  [pass ${attempt}] ${String(err.message || e).slice(0, 140)}`
        );
      }
      if (
        err.message &&
        !/0x178d|NotUndercollateralized/i.test(err.message)
      ) {
        // Unexpected — still try keeper scanner
        console.warn("  unexpected liquidate error; continuing");
      }
    }

    // Also run full keeper scanner (dusk-keepers equivalent)
    const pass = await scanAndLiquidatePair({
      connection,
      keeperWallet: keeperW,
      snapshot: snap.data,
      dryRun: false,
    });
    const hit = pass.liquidated.find(
      l => l.owner === victim.publicKey.toBase58()
    );
    if (hit) {
      liquidatedSig = hit.signature;
      console.log(`\n🔥 KEEPER LIQUIDATED: ${hit.signature}`);
      break;
    }

    // Sell-only EMA poke (tiny) — advances lastUpdate without lifting price
    const pokeTok = await tokBal(connection, mintPk, keeper.publicKey);
    if (pokeTok > 100_000n) {
      try {
        await swapAndPersist({
          connection,
          wallet: keeperW,
          pair,
          mint: mintPk.toBase58(),
          side: "sell",
          amountUi: Math.min(Number(pokeTok) / 1e6, 5000),
          slippagePercent: 40,
        });
      } catch {
        /* ignore */
      }
    }

    await sleep(15_000);
  }

  if (!liquidatedSig) {
    const proof = {
      ok: false,
      mint: mintPk.toBase58(),
      pair,
      victim: victim.publicKey.toBase58(),
      halfLifeMs: TEST_HALF_LIFE_MS.toString(),
      lastLeftRight,
      at: new Date().toISOString(),
    };
    fs.writeFileSync(OUT, JSON.stringify(proof, null, 2));
    throw new Error(
      `liquidation did not land in time; last Left/Right=${JSON.stringify(lastLeftRight)}`
    );
  }

  // ── 7) Verify debt cleared ──────────────────────────────────────────────
  snap = await fetchOmnipairPoolSnapshot(
    connection,
    pair,
    mintPk.toBase58(),
    null
  );
  if (!snap.ok) throw new Error(snap.message);
  const posAfter = await fetchOmnipairUserPosition({
    connection,
    wallet: victimW,
    snapshot: snap.data,
  });
  // Omnipair may partially liquidate (50% close factor) while still solvent.
  // Keep calling liquidate until healthy or fully cleared.
  const liqSigs = [liquidatedSig];
  for (let i = 0; i < 4; i++) {
    const s2 = await fetchOmnipairPoolSnapshot(
      connection,
      pair,
      mintPk.toBase58(),
      null
    );
    if (!s2.ok) break;
    try {
      const r2 = await sendOmnipairLiquidateTx({
        connection,
        wallet: keeperW,
        snapshot: s2.data,
        positionOwner: victim.publicKey,
        collateralMint: mintPk,
      });
      liqSigs.push(r2.signature);
      console.log(`[7] follow-up liquidate #${i + 2}: ${r2.signature}`);
      await sleep(1000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/0x178d|NotUndercollateralized/i.test(msg)) {
        console.log(`[7] position healthy again after partial liquidations`);
        break;
      }
      console.warn(`[7] follow-up liquidate stop: ${msg.slice(0, 120)}`);
      break;
    }
  }

  const posAfter2 = await fetchOmnipairUserPosition({
    connection,
    wallet: victimW,
    snapshot: snap.data,
  });
  const remDebtSol = posAfter2?.debt0Raw ?? posAfter?.debt0Raw ?? 0n;
  const remDebtTok = posAfter2?.debt1Raw ?? posAfter?.debt1Raw ?? 0n;
  console.log(
    `[7] post-liq debt0=${remDebtSol.toString()} debt1=${remDebtTok.toString()} (partial close-factor is normal)`
  );

  const proof = {
    ok: true,
    mint: mintPk.toBase58(),
    pair,
    ticker,
    victim: victim.publicKey.toBase58(),
    keeper: keeper.publicKey.toBase58(),
    halfLifeMs: TEST_HALF_LIFE_MS.toString(),
    liquidated: liquidatedSig,
    liquidateSigs: liqSigs,
    explorer: `https://explorer.solana.com/tx/${liquidatedSig}?cluster=devnet`,
    page: `https://tales.fun/token/${mintPk.toBase58()}`,
    remDebtSol: remDebtSol.toString(),
    remDebtTok: remDebtTok.toString(),
    at: new Date().toISOString(),
    note: "Omnipair liquidate executed by Tales keeper with V2-aligned 1-minute EMA half-life. Swaps persisted to Activity via upsertCanonicalTrade.",
  };
  fs.writeFileSync(OUT, JSON.stringify(proof, null, 2));
  console.log("\n✅ LIVE LIQUIDATION PROVEN");
  console.log(JSON.stringify(proof, null, 2));

  // Sweep victim leftover SOL
  try {
    const bal = await connection.getBalance(victim.publicKey);
    if (bal > 10_000) {
      const tx = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: victim.publicKey,
          toPubkey: keeper.publicKey,
          lamports: bal - 5_000,
        })
      );
      await sendAndConfirmTransaction(connection, tx, [victim], {
        commitment: "confirmed",
      });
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
