/**
 * Extensive “testrun” market stress:
 *  - Create token named TestRun with Pinata image
 *  - Bond → graduate → bootstrap Omnipair
 *  - 50 concurrent traders for ~5+ minutes (majority spot, plus long/short/borrow)
 *  - Persist every action to Activity (upsertCanonicalTrade)
 *
 *   STRESS_PAYER_KEYPAIR=~/.config/solana/phantom.json \
 *   TRADER_COUNT=50 STRESS_MINUTES=5 CONCURRENCY=8 FUND_SOL=0.09 \
 *     npx tsx --env-file=.env.local scripts/devnet-e2e-testrun-50.ts
 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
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
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { createClient } from "@supabase/supabase-js";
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
import { sendBootstrapOmnipairPoolTx } from "../src/lib/omnipairBootstrap";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
} from "../src/lib/omnipairLending";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade";
import { syncGraduationMetricsForMint } from "../src/lib/graduationMetrics";
import {
  graduatedLiquidityUsd,
  isHealthyMcapLiqRatio,
  launchpadMarketCapUsd,
  mcapToLiquidityRatio,
} from "../src/lib/marketStats";

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(ROOT, ".e2e-tmp");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const GRADUATION_SOL = Number(process.env.NEXT_PUBLIC_GRADUATION_SOL || "5");
const TRADER_COUNT = Math.max(
  20,
  Math.min(50, Number(process.env.TRADER_COUNT || "50"))
);
const STRESS_MINUTES = Math.max(
  5,
  Number(process.env.STRESS_MINUTES || "5")
);
const CONCURRENCY = Math.max(
  4,
  Math.min(12, Number(process.env.CONCURRENCY || "8"))
);
const FUND_SOL = Math.max(0.05, Number(process.env.FUND_SOL || "0.09"));
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);

type Stats = {
  mint: string;
  pair: string;
  ticker: string;
  imageUrl: string;
  page: string;
  bondingBuys: number;
  postBuys: number;
  postSells: number;
  longs: number;
  shorts: number;
  borrows: number;
  closes: number;
  fails: number;
  activityPersisted: number;
  startedAt: string;
  finishedAt?: string;
  errors: string[];
};

function log(...a: unknown[]) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${a
    .map(x => (typeof x === "string" ? x : JSON.stringify(x)))
    .join(" ")}`;
  console.log(line);
  fs.mkdirSync(TMP, { recursive: true });
  fs.appendFileSync(path.join(TMP, "testrun-50.log"), line + "\n");
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function loadPayer(): Keypair {
  const p =
    process.env.STRESS_PAYER_KEYPAIR ||
    path.join(process.env.HOME!, ".config/solana/phantom.json");
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8")))
  );
}

function makeWallet(kp: Keypair): AnchorWallet {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(
      tx: T
    ) => {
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
  };
}

async function xfer(
  connection: Connection,
  from: Keypair,
  to: PublicKey,
  lamports: number
) {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports: Math.floor(lamports),
    })
  );
  await sendAndConfirmTransaction(connection, tx, [from], {
    commitment: "confirmed",
    maxRetries: 3,
  });
}

async function uploadTestRunImage(): Promise<{ uri: string; imageUrl: string }> {
  const jwt = process.env.PINATA_JWT || process.env.NEXT_PUBLIC_PINATA_JWT;
  const logoPath = path.join(ROOT, "public", "tales-mark.png");
  if (!jwt || !fs.existsSync(logoPath)) {
    throw new Error("PINATA_JWT and public/tales-mark.png required");
  }
  const imgBuf = fs.readFileSync(logoPath);
  const imgForm = new FormData();
  imgForm.append(
    "file",
    new Blob([imgBuf], { type: "image/png" }),
    "testrun.png"
  );
  const imgRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: imgForm,
  });
  if (!imgRes.ok) throw new Error(`Pinata image upload failed: ${imgRes.status}`);
  const imgJson = (await imgRes.json()) as { IpfsHash: string };
  const gwRaw =
    process.env.NEXT_PUBLIC_PINATA_GATEWAY_DOMAIN ||
    process.env.PINATA_GATEWAY_DOMAIN ||
    "gateway.pinata.cloud";
  // Dedicated gateways are often stored as subdomain-only (no TLD).
  const gw = gwRaw.includes(".")
    ? gwRaw.replace(/^https?:\/\//, "").replace(/\/$/, "")
    : `${gwRaw}.mypinata.cloud`;
  const imageUrl = `https://${gw}/ipfs/${imgJson.IpfsHash}`;

  const metadata = {
    name: "TestRun",
    symbol: "TESTRUN",
    description:
      "Tales extensive E2E testrun — 50 traders stressing Omnipair spot, long, short, and borrow.",
    image: imageUrl,
  };
  const metaRes = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(metadata),
  });
  if (!metaRes.ok) throw new Error(`Pinata metadata upload failed: ${metaRes.status}`);
  const metaJson = (await metaRes.json()) as { IpfsHash: string };
  return {
    uri: `https://${gw}/ipfs/${metaJson.IpfsHash}`,
    imageUrl,
  };
}

async function persist(
  stats: Stats,
  row: Parameters<typeof upsertCanonicalTrade>[0]
) {
  const r = await upsertCanonicalTrade(row);
  if (r.ok) stats.activityPersisted += 1;
  return r;
}

async function tokUi(
  connection: Connection,
  mint: PublicKey,
  owner: PublicKey
): Promise<number> {
  try {
    const ata = getAssociatedTokenAddressSync(mint, owner);
    return Number(
      (await connection.getTokenAccountBalance(ata)).value.uiAmountString || 0
    );
  } catch {
    return 0;
  }
}

async function runPool(
  workers: Promise<void>[],
  limit: number,
  task: () => Promise<void>
) {
  while (workers.length >= limit) {
    await Promise.race(workers);
  }
  const p = task().finally(() => {
    const i = workers.indexOf(p);
    if (i >= 0) workers.splice(i, 1);
  });
  workers.push(p);
}

async function solUsd(): Promise<number> {
  try {
    const r = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd"
    );
    const j = (await r.json()) as { solana?: { usd?: number } };
    if (j.solana?.usd && j.solana.usd > 0) return j.solana.usd;
  } catch {
    /* fallback */
  }
  return 140;
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const connection = new Connection(RPC, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 90_000,
  });
  const payer = loadPayer();
  const bal0 = await connection.getBalance(payer.publicKey);
  const needSol = GRADUATION_SOL + TRADER_COUNT * FUND_SOL * 0.55 + 0.8;
  log("payer", {
    pk: payer.publicKey.toBase58(),
    sol: +(bal0 / LAMPORTS_PER_SOL).toFixed(3),
    needApprox: +needSol.toFixed(2),
    traders: TRADER_COUNT,
    minutes: STRESS_MINUTES,
  });
  assert.ok(
    bal0 / LAMPORTS_PER_SOL >= GRADUATION_SOL + 1.5,
    `need ≥${GRADUATION_SOL + 1.5} SOL to create+graduate, have ${bal0 / 1e9}`
  );

  log("1. pin TestRun image");
  const { uri, imageUrl } = await uploadTestRunImage();
  log("   image", imageUrl);

  const idl = JSON.parse(
    fs.readFileSync(path.join(ROOT, "src/lib/idl/higher_launchpad.json"), "utf8")
  );
  idl.address = PROGRAM_ID.toBase58();
  const launchProg = new Program(
    idl as never,
    new AnchorProvider(connection, new Wallet(payer), {
      commitment: "confirmed",
    })
  );

  const mint = Keypair.generate();
  const mintPk = mint.publicKey;
  const mintStr = mintPk.toBase58();
  const [platform] = getPlatformPDA();
  const [tokenState] = getTokenStatePDA(mintPk);
  const [solVault] = getSolVaultPDA(mintPk);
  const [mintAuthority] = getMintAuthorityPDA(mintPk);
  const [metadata] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("metadata"),
      METADATA_PROGRAM_ID.toBuffer(),
      mintPk.toBuffer(),
    ],
    METADATA_PROGRAM_ID
  );
  const tokenVault = getAssociatedTokenAddressSync(mintPk, solVault, true);
  const ticker = "TESTRUN";
  const name = "TestRun";

  log("2. create token", { mint: mintStr, name, ticker });
  await launchProg.methods
    .createToken({
      name,
      symbol: ticker,
      uri,
      creatorFeeRecipient: payer.publicKey,
    })
    .accountsPartial({
      mint: mintPk,
      mintAuthority,
      solVault,
      tokenVault,
      tokenState,
      metadata,
      platform,
      creator: payer.publicKey,
      rent: SYSVAR_RENT_PUBKEY,
      systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      metadataProgram: METADATA_PROGRAM_ID,
    })
    .signers([mint])
    .rpc();

  const sbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const sbKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const sb = sbUrl && sbKey ? createClient(sbUrl, sbKey) : null;
  if (sb) {
    await sb.from("tokens").upsert(
      {
        mint: mintStr,
        name,
        symbol: ticker,
        description:
          "Extensive 50-trader testrun — spot MM, long, short, borrow on Omnipair.",
        image_url: imageUrl,
        uri,
        creator: payer.publicKey.toBase58(),
        phase: "bonding",
        total_supply: "1000000000000000",
      },
      { onConflict: "mint" }
    );
  }

  const traders = Array.from({ length: TRADER_COUNT }, () => Keypair.generate());
  fs.writeFileSync(
    path.join(TMP, "testrun-50-traders.json"),
    JSON.stringify(
      traders.map(t => ({
        pubkey: t.publicKey.toBase58(),
        secret: Array.from(t.secretKey),
      })),
      null,
      2
    )
  );

  // Fund as many traders as SOL allows (wave funding).
  log("3. fund traders", { count: TRADER_COUNT, each: FUND_SOL });
  let funded = 0;
  for (const t of traders) {
    const left = await connection.getBalance(payer.publicKey);
    const need = Math.floor(FUND_SOL * LAMPORTS_PER_SOL);
    if (left < need + Math.floor(GRADUATION_SOL * LAMPORTS_PER_SOL) + 100_000_000) {
      break;
    }
    await xfer(connection, payer, t.publicKey, need);
    funded += 1;
  }
  log("   funded", funded, "/", TRADER_COUNT);
  assert.ok(funded >= 20, `need ≥20 funded traders, got ${funded}`);

  const keeperProg = getProgram(new Wallet(payer) as never, connection);
  const ro = getReadOnlyProgram(connection);
  const stats: Stats = {
    mint: mintStr,
    pair: "",
    ticker,
    imageUrl,
    page: `https://www.tales.fun/token/${mintStr}`,
    bondingBuys: 0,
    postBuys: 0,
    postSells: 0,
    longs: 0,
    shorts: 0,
    borrows: 0,
    closes: 0,
    fails: 0,
    activityPersisted: 0,
    startedAt: new Date().toISOString(),
    errors: [],
  };

  log("4. bond to graduation");
  for (let i = 0; i < 40; i++) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const st = await (ro.account as any).tokenState.fetch(tokenState);
    const tok = tokenStateToToken(st, mintStr);
    if (tok.phase !== "bonding") {
      log("   phase", tok.phase, "raised", tok.solRaised);
      break;
    }
    const rem = Math.max(0.08, GRADUATION_SOL - tok.solRaised + 0.08);
    const chunk = Math.min(rem, 1.0);
    // Mix: payer + funded traders buy on curve
    const actor =
      funded > 0 && Math.random() < 0.55
        ? traders[Math.floor(Math.random() * funded)]!
        : payer;
    const prog =
      actor === payer
        ? keeperProg
        : getProgram(new Wallet(actor) as never, connection);
    try {
      const r = await sendBondingSwapTx({
        program: prog,
        mint: mintStr,
        user: actor.publicKey,
        side: "buy",
        amountUi: Math.min(chunk, actor === payer ? chunk : FUND_SOL * 0.35),
      });
      stats.bondingBuys += 1;
      await persist(stats, {
        mint: mintStr,
        signature: r.signature,
        side: "buy",
        sol_amount_raw: String(Math.floor(chunk * 1e9)),
        token_amount_raw: "0",
        timestamp: new Date().toISOString(),
        wallet: actor.publicKey.toBase58(),
        price_sol: 0,
        source: "bonding",
      });
    } catch (e) {
      stats.fails += 1;
      stats.errors.push(
        e instanceof Error ? e.message.slice(0, 120) : String(e)
      );
    }
    await sleep(350);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stPost = await (ro.account as any).tokenState.fetch(tokenState);
  let tokPost = tokenStateToToken(stPost, mintStr);
  assert.ok(
    tokPost.phase === "graduated" || tokPost.phase === "ready_to_graduate",
    `expected graduated, got ${tokPost.phase}`
  );

  if (!hasRealOmnipairPoolOnChain(tokPost)) {
    log("5. bootstrap Omnipair");
    const bootSig = await sendBootstrapOmnipairPoolTx({
      connection,
      wallet: makeWallet(payer),
      mint: mintPk,
      ticker,
      lpUri: imageUrl,
    });
    log("   boot", String(bootSig).slice(0, 18));
    await sleep(2500);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stPost = await (ro.account as any).tokenState.fetch(tokenState);
    tokPost = tokenStateToToken(stPost, mintStr);
  }

  const pair = tokPost.gammPool;
  assert.ok(pair, "missing gamm pool");
  stats.pair = pair;
  log("   pair", pair);

  try {
    await syncGraduationMetricsForMint({ connection, mint: mintPk });
  } catch (e) {
    log("   sync metrics skip", e instanceof Error ? e.message : e);
  }
  if (sb) {
    await sb
      .from("tokens")
      .update({
        phase: "graduated",
        gamm_pool: pair,
        image_url: imageUrl,
        uri,
        name,
        symbol: ticker,
      })
      .eq("mint", mintStr);
  }

  const usd = await solUsd();
  const supply = await connection.getTokenSupply(mintPk, "confirmed");
  const circ =
    supply.value.uiAmount != null && supply.value.uiAmount > 0
      ? supply.value.uiAmount
      : Number(supply.value.amount) / 1e6;
  const snap0 = await fetchOmnipairPoolSnapshot(connection, pair, mintStr, null);
  assert.ok(snap0.ok, snap0.ok === false ? snap0.message : "snap");
  const poolSol = Number(snap0.data.reserveSolRaw) / 1e9;
  const mcap = launchpadMarketCapUsd({
    spotSol: snap0.data.spotPriceSol,
    solUsd: usd,
    phase: "graduated",
    circulatingSupplyUi: circ,
  });
  const liq = graduatedLiquidityUsd({ reserveSol: poolSol, solUsd: usd });
  const ratio = mcapToLiquidityRatio(mcap, liq);
  log("6. economics", {
    circ: Math.round(circ),
    mcap: Math.round(mcap),
    liq: Math.round(liq),
    ratio: ratio != null ? +ratio.toFixed(2) : null,
  });
  assert.ok(isHealthyMcapLiqRatio(ratio), `mcap/liq ${ratio} unhealthy`);

  // Top-up remaining unfunded traders from leftover SOL after graduation
  for (let i = funded; i < traders.length; i++) {
    const left = await connection.getBalance(payer.publicKey);
    const need = Math.floor(FUND_SOL * 0.7 * LAMPORTS_PER_SOL);
    if (left < need + 80_000_000) break;
    await xfer(connection, payer, traders[i]!.publicKey, need);
    funded += 1;
  }
  log("   funded after grad", funded);

  const activeTraders = traders.slice(0, Math.max(funded, 20));
  // Role mix: ~70% spot MM, ~12% long, ~12% short, ~6% borrow
  const roles: Array<"spot" | "long" | "short" | "borrow"> = activeTraders.map(
    (_, i) => {
      const r = i / activeTraders.length;
      if (r < 0.7) return "spot";
      if (r < 0.82) return "long";
      if (r < 0.94) return "short";
      return "borrow";
    }
  );

  log("7. stress swarm start", {
    active: activeTraders.length,
    minutes: STRESS_MINUTES,
    concurrency: CONCURRENCY,
    roles: {
      spot: roles.filter(x => x === "spot").length,
      long: roles.filter(x => x === "long").length,
      short: roles.filter(x => x === "short").length,
      borrow: roles.filter(x => x === "borrow").length,
    },
  });

  const deadline = Date.now() + STRESS_MINUTES * 60_000;
  const workers: Promise<void>[] = [];
  let round = 0;

  const getSnap = async () => {
    const r = await fetchOmnipairPoolSnapshot(connection, pair, mintStr, null);
    if (!r.ok) throw new Error(r.message);
    return r.data;
  };

  while (Date.now() < deadline) {
    round += 1;
    const idx = Math.floor(Math.random() * activeTraders.length);
    const kp = activeTraders[idx]!;
    const role = roles[idx]!;
    const w = makeWallet(kp);

    await runPool(workers, CONCURRENCY, async () => {
      try {
        if (role === "spot" || Math.random() < 0.55) {
          // Majority path: buy/sell
          let snap = await getSnap();
          const bal = await connection.getBalance(kp.publicKey);
          const buyUi = Math.min(
            0.012 + Math.random() * 0.02,
            Math.max(0, (bal - 15_000_000) / 1e9)
          );
          if (buyUi >= 0.008) {
            const buy = await sendOmnipairSwapTx({
              connection,
              wallet: w,
              snapshot: snap,
              side: "buy",
              amountUi: buyUi,
              slippagePercent: 14,
            });
            stats.postBuys += 1;
            await persist(stats, {
              mint: mintStr,
              signature: buy.signature,
              side: "buy",
              sol_amount_raw: buy.sol_amount_raw,
              token_amount_raw: buy.token_amount_raw,
              timestamp: buy.timestamp || new Date().toISOString(),
              wallet: kp.publicKey.toBase58(),
              price_sol: buy.price_sol ?? 0,
              source: "omnipair",
            });
          }
          await sleep(400 + Math.floor(Math.random() * 600));
          const tok = await tokUi(connection, mintPk, kp.publicKey);
          if (tok > 200 && Math.random() < 0.65) {
            snap = await getSnap();
            const sellUi = tok * (0.2 + Math.random() * 0.35);
            const sell = await sendOmnipairSwapTx({
              connection,
              wallet: w,
              snapshot: snap,
              side: "sell",
              amountUi: sellUi,
              slippagePercent: 16,
            });
            stats.postSells += 1;
            await persist(stats, {
              mint: mintStr,
              signature: sell.signature,
              side: "sell",
              sol_amount_raw: sell.sol_amount_raw,
              token_amount_raw: sell.token_amount_raw,
              timestamp: sell.timestamp || new Date().toISOString(),
              wallet: kp.publicKey.toBase58(),
              price_sol: sell.price_sol ?? 0,
              source: "omnipair",
            });
          }
        }

        if (role === "long" && Math.random() < 0.45) {
          const snap = await getSnap();
          const margin = 0.02 + Math.random() * 0.02;
          const opened = await sendOmnipairLeverageStepTx({
            connection,
            wallet: w,
            snapshot: snap,
            direction: "long",
            marginUi: margin,
            leverage: 1.8 + Math.random() * 0.6,
            slippagePercent: 14,
          });
          stats.longs += 1;
          const sig = opened.sigs?.[0] || `long-${Date.now()}-${idx}`;
          await persist(stats, {
            mint: mintStr,
            signature: sig,
            side: "long",
            sol_amount_raw: String(Math.floor(margin * 1e9)),
            token_amount_raw: "0",
            timestamp: new Date().toISOString(),
            wallet: kp.publicKey.toBase58(),
            price_sol: snap.spotPriceSol,
            source: "omnipair",
          });
          if (Math.random() < 0.55) {
            await sleep(1200);
            const snap2 = await getSnap();
            const closed = await sendOmnipairClosePositionTx({
              connection,
              wallet: w,
              snapshot: snap2,
              direction: "long",
              slippagePercent: 20,
            });
            stats.closes += 1;
            await persist(stats, {
              mint: mintStr,
              signature: closed.signature || `close-long-${Date.now()}`,
              side: "close_long",
              sol_amount_raw: "0",
              token_amount_raw: "0",
              timestamp: new Date().toISOString(),
              wallet: kp.publicKey.toBase58(),
              price_sol: snap2.spotPriceSol,
              source: "omnipair",
            });
          }
        }

        if (role === "short" && Math.random() < 0.45) {
          let snap = await getSnap();
          const buyUi = 0.025;
          await sendOmnipairSwapTx({
            connection,
            wallet: w,
            snapshot: snap,
            side: "buy",
            amountUi: buyUi,
            slippagePercent: 14,
          });
          await sleep(800);
          snap = await getSnap();
          const tok = await tokUi(connection, mintPk, kp.publicKey);
          const marginTok = tok * 0.35;
          if (marginTok > 50) {
            const opened = await sendOmnipairLeverageStepTx({
              connection,
              wallet: w,
              snapshot: snap,
              direction: "short",
              marginUi: marginTok,
              leverage: 1.7 + Math.random() * 0.5,
              slippagePercent: 14,
            });
            stats.shorts += 1;
            await persist(stats, {
              mint: mintStr,
              signature: opened.sigs?.[0] || `short-${Date.now()}-${idx}`,
              side: "short",
              sol_amount_raw: "0",
              token_amount_raw: String(Math.floor(marginTok * 1e6)),
              timestamp: new Date().toISOString(),
              wallet: kp.publicKey.toBase58(),
              price_sol: snap.spotPriceSol,
              source: "omnipair",
            });
            if (Math.random() < 0.55) {
              await sleep(1200);
              const snap2 = await getSnap();
              const closed = await sendOmnipairClosePositionTx({
                connection,
                wallet: w,
                snapshot: snap2,
                direction: "short",
                slippagePercent: 20,
              });
              stats.closes += 1;
              await persist(stats, {
                mint: mintStr,
                signature: closed.signature || `close-short-${Date.now()}`,
                side: "close_short",
                sol_amount_raw: "0",
                token_amount_raw: "0",
                timestamp: new Date().toISOString(),
                wallet: kp.publicKey.toBase58(),
                price_sol: snap2.spotPriceSol,
                source: "omnipair",
              });
            }
          }
        }

        if (role === "borrow" && Math.random() < 0.4) {
          let snap = await getSnap();
          await sendOmnipairSwapTx({
            connection,
            wallet: w,
            snapshot: snap,
            side: "buy",
            amountUi: 0.025,
            slippagePercent: 14,
          });
          await sleep(800);
          snap = await getSnap();
          const tok = await tokUi(connection, mintPk, kp.publicKey);
          const coll = tok * 0.4;
          if (coll > 50) {
            const opened = await sendOmnipairBorrowAgainstProjectTx({
              connection,
              wallet: w,
              snapshot: snap,
              collateralTokenUi: coll,
              borrowSolUi: 0.008,
            });
            stats.borrows += 1;
            await persist(stats, {
              mint: mintStr,
              signature: opened.sigs?.[0] || `borrow-${Date.now()}-${idx}`,
              side: "borrow",
              sol_amount_raw: String(
                Math.floor((opened.borrowedSolUi || 0.008) * 1e9)
              ),
              token_amount_raw: String(Math.floor(coll * 1e6)),
              timestamp: new Date().toISOString(),
              wallet: kp.publicKey.toBase58(),
              price_sol: snap.spotPriceSol,
              source: "omnipair",
            });
            if (Math.random() < 0.5) {
              await sleep(1000);
              const snap2 = await getSnap();
              const closed = await sendOmnipairClosePositionTx({
                connection,
                wallet: w,
                snapshot: snap2,
                direction: "borrow",
                slippagePercent: 18,
              });
              stats.closes += 1;
              await persist(stats, {
                mint: mintStr,
                signature: closed.signature || `close-borrow-${Date.now()}`,
                side: "close_borrow",
                sol_amount_raw: "0",
                token_amount_raw: "0",
                timestamp: new Date().toISOString(),
                wallet: kp.publicKey.toBase58(),
                price_sol: snap2.spotPriceSol,
                source: "omnipair",
              });
            }
          }
        }
      } catch (e) {
        stats.fails += 1;
        const msg = e instanceof Error ? e.message.slice(0, 140) : String(e);
        if (stats.errors.length < 40) stats.errors.push(`${role}: ${msg}`);
        log(`t#${idx} ${role} fail`, msg.slice(0, 100));
      }
    });

    if (round % 40 === 0) {
      log("checkpoint", {
        round,
        leftSec: Math.max(0, Math.round((deadline - Date.now()) / 1000)),
        buys: stats.postBuys,
        sells: stats.postSells,
        longs: stats.longs,
        shorts: stats.shorts,
        borrows: stats.borrows,
        closes: stats.closes,
        activity: stats.activityPersisted,
        fails: stats.fails,
      });
      fs.writeFileSync(
        path.join(TMP, "testrun-50-stats.json"),
        JSON.stringify(stats, null, 2)
      );
    }

    await sleep(80);
  }

  await Promise.allSettled(workers);

  // Best-effort close leftover positions on leverage/borrow roles
  log("8. cleanup leftover positions");
  for (let i = 0; i < activeTraders.length; i++) {
    if (roles[i] === "spot") continue;
    const kp = activeTraders[i]!;
    const w = makeWallet(kp);
    for (const d of ["long", "short", "borrow"] as const) {
      try {
        const snap = await getSnap();
        await sendOmnipairClosePositionTx({
          connection,
          wallet: w,
          snapshot: snap,
          direction: d,
          slippagePercent: 22,
        });
        stats.closes += 1;
        break;
      } catch {
        /* none */
      }
    }
  }

  stats.finishedAt = new Date().toISOString();
  fs.writeFileSync(
    path.join(TMP, "testrun-50-stats.json"),
    JSON.stringify(stats, null, 2)
  );

  let sbCount = 0;
  if (sb) {
    const { count } = await sb
      .from("trades")
      .select("id", { count: "exact", head: true })
      .eq("mint", mintStr);
    sbCount = count ?? 0;
  }

  const totalActions =
    stats.postBuys +
    stats.postSells +
    stats.longs +
    stats.shorts +
    stats.borrows;
  log("9. summary", {
    ...stats,
    sbTradeRows: sbCount,
    totalActions,
  });

  assert.ok(
    activeTraders.length >= 20,
    `expected ≥20 active traders, got ${activeTraders.length}`
  );
  assert.ok(
    stats.postBuys + stats.postSells >= 30,
    `expected ≥30 spot trades, got buys=${stats.postBuys} sells=${stats.postSells}`
  );
  assert.ok(
    stats.longs + stats.shorts + stats.borrows >= 3,
    `expected leverage/borrow activity, got L=${stats.longs} S=${stats.shorts} B=${stats.borrows}`
  );
  assert.ok(
    stats.activityPersisted >= 20,
    `expected ≥20 persisted activity rows, got ${stats.activityPersisted}`
  );
  assert.ok(
    totalActions >= 40,
    `expected ≥40 total actions in ~${STRESS_MINUTES}m, got ${totalActions}`
  );

  log("PASSED", {
    mint: mintStr,
    page: stats.page,
    imageUrl,
    activity: stats.activityPersisted,
    sbTradeRows: sbCount,
  });
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
