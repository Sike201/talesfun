/**
 * Full market-making E2E with circulating-mcap economic fix:
 *  1) Create coin → bond → graduate → bootstrap Omnipair
 *  2) Assert mcap/liq in ~3–10× band (target 4–8) using circulating supply
 *  3) Concurrent traders: spot MM, long, short, borrow; try a liquidation
 *  4) Re-check circulating mcap/liq after stress
 *
 *   STRESS_PAYER_KEYPAIR=~/.config/solana/phantom.json \
 *     npx tsx --env-file=.env.local scripts/devnet-e2e-mm-mcap-liq-stress.ts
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
  fetchOmnipairUserPosition,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
  sendOmnipairLiquidateTx,
} from "../src/lib/omnipairLending";
import {
  graduatedLiquidityUsd,
  isHealthyMcapLiqRatio,
  launchpadMarketCapUsd,
  mcapToLiquidityRatio,
  TARGET_MCAP_LIQ_MAX,
  TARGET_MCAP_LIQ_MIN,
} from "../src/lib/marketStats";
import { syncGraduationMetricsForMint } from "../src/lib/graduationMetrics";

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(ROOT, ".e2e-tmp");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const GRADUATION_SOL = Number(process.env.NEXT_PUBLIC_GRADUATION_SOL || "5");
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);

function log(...a: unknown[]) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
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
  });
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

async function measureEconomics(
  connection: Connection,
  mint: PublicKey,
  pair: string,
  usd: number
) {
  const [supply, snap] = await Promise.all([
    connection.getTokenSupply(mint, "confirmed"),
    fetchOmnipairPoolSnapshot(connection, pair, mint.toBase58(), null),
  ]);
  if (!snap.ok) throw new Error(snap.message);
  const circ =
    supply.value.uiAmount != null && supply.value.uiAmount > 0
      ? supply.value.uiAmount
      : Number(supply.value.amount) / 10 ** supply.value.decimals;
  const poolSol = Number(snap.data.reserveSolRaw) / 1e9;
  const spot = snap.data.spotPriceSol;
  const mcapCirc = launchpadMarketCapUsd({
    spotSol: spot,
    solUsd: usd,
    phase: "graduated",
    circulatingSupplyUi: circ,
    totalSupply: circ,
  });
  const mcap1B = launchpadMarketCapUsd({
    spotSol: spot,
    solUsd: usd,
    phase: "bonding",
  });
  const liq = graduatedLiquidityUsd({ reserveSol: poolSol, solUsd: usd });
  const ratioCirc = mcapToLiquidityRatio(mcapCirc, liq);
  const ratio1B = mcapToLiquidityRatio(mcap1B, liq);
  return {
    circ,
    poolSol,
    spot,
    mcapCirc,
    mcap1B,
    liq,
    ratioCirc,
    ratio1B,
    snapshot: snap.data,
  };
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const connection = new Connection(RPC, "confirmed");
  const payer = loadPayer();
  const usd = await solUsd();
  const bal = await connection.getBalance(payer.publicKey);
  const resumeMint = process.env.RESUME_MINT?.trim() || "";
  log("payer", {
    pk: payer.publicKey.toBase58(),
    sol: bal / LAMPORTS_PER_SOL,
    graduationSol: GRADUATION_SOL,
    solUsd: usd,
    resumeMint: resumeMint || null,
  });

  const ro = getReadOnlyProgram(connection);
  let mintPk: PublicKey;
  let mintStr: string;
  let ticker: string;
  let pair: string;

  if (resumeMint) {
    mintPk = new PublicKey(resumeMint);
    mintStr = mintPk.toBase58();
    const [tokenState] = getTokenStatePDA(mintPk);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const st = await (ro.account as any).tokenState.fetch(tokenState);
    const tok = tokenStateToToken(st, mintStr);
    ticker = tok.ticker || "MM";
    assert.ok(hasRealOmnipairPoolOnChain(tok), "RESUME_MINT missing Omnipair pool");
    pair = tok.gammPool!;
    log("1-3. resume graduated market", { mint: mintStr, pair, ticker });
  } else {
    assert.ok(
      bal / LAMPORTS_PER_SOL >= GRADUATION_SOL + 1.2,
      `need ≥${GRADUATION_SOL + 1.2} SOL, have ${bal / LAMPORTS_PER_SOL}`
    );

    const idl = JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "src/lib/idl/higher_launchpad.json"),
        "utf8"
      )
    );
    idl.address = PROGRAM_ID.toBase58();
    const launchProg = new Program(
      idl as never,
      new AnchorProvider(connection, new Wallet(payer), {
        commitment: "confirmed",
      })
    );
    const mint = Keypair.generate();
    mintPk = mint.publicKey;
    const [platform] = getPlatformPDA();
    const [tokenState] = getTokenStatePDA(mint.publicKey);
    const [solVault] = getSolVaultPDA(mint.publicKey);
    const [mintAuthority] = getMintAuthorityPDA(mint.publicKey);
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
    ticker = `MM${Date.now().toString(36).slice(-4).toUpperCase()}`;
    const name = `MarketMake ${ticker}`;

    log("1. create", { mint: mint.publicKey.toBase58(), ticker });
    await launchProg.methods
      .createToken({
        name,
        symbol: ticker,
        uri: "https://tales.fun/mm.json",
        creatorFeeRecipient: payer.publicKey,
      })
      .accountsPartial({
        mint: mint.publicKey,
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

    mintStr = mint.publicKey.toBase58();
    const keeperProg = getProgram(new Wallet(payer) as never, connection);

    log("2. bond to graduation");
    for (let i = 0; i < 24; i++) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const st = await (ro.account as any).tokenState.fetch(tokenState);
      const tok = tokenStateToToken(st, mintStr);
      if (tok.phase !== "bonding") {
        log("   phase", tok.phase, "raised", tok.solRaised);
        break;
      }
      const rem = Math.max(0.08, GRADUATION_SOL - tok.solRaised + 0.08);
      const chunk = Math.min(rem, 1.2);
      await sendBondingSwapTx({
        program: keeperProg,
        mint: mintStr,
        user: payer.publicKey,
        side: "buy",
        amountUi: chunk,
      });
      await sleep(400);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let stPost = await (ro.account as any).tokenState.fetch(tokenState);
    let tokPost = tokenStateToToken(stPost, mintStr);
    assert.ok(
      tokPost.phase === "graduated" || tokPost.phase === "ready_to_graduate",
      `expected graduated, got ${tokPost.phase}`
    );

    if (!hasRealOmnipairPoolOnChain(tokPost)) {
      log("3. bootstrap Omnipair");
      const bootSig = await sendBootstrapOmnipairPoolTx({
        connection,
        wallet: makeWallet(payer),
        mint: mint.publicKey,
        ticker,
        lpUri: "https://tales.fun/mm.json",
      });
      log("   boot", String(bootSig).slice(0, 16));
      await sleep(2500);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      stPost = await (ro.account as any).tokenState.fetch(tokenState);
      tokPost = tokenStateToToken(stPost, mintStr);
    }

    pair = tokPost.gammPool!;
    assert.ok(pair, "missing gamm pool");
    log("   pair", pair);
  }

  assert.ok(
    bal / LAMPORTS_PER_SOL >= 1.0,
    `need ≥1 SOL for stress traders, have ${bal / LAMPORTS_PER_SOL}`
  );

  try {
    await syncGraduationMetricsForMint({
      connection,
      mint: mintPk,
    });
  } catch (e) {
    log("   sync metrics skip", e instanceof Error ? e.message : e);
  }

  const eco0 = await measureEconomics(connection, mintPk, pair, usd);
  log("4. economics at birth", {
    circ: Math.round(eco0.circ),
    poolSol: +eco0.poolSol.toFixed(3),
    mcapCirc: Math.round(eco0.mcapCirc),
    mcap1B: Math.round(eco0.mcap1B),
    liq: Math.round(eco0.liq),
    ratioCirc: eco0.ratioCirc != null ? +eco0.ratioCirc.toFixed(2) : null,
    ratio1B: eco0.ratio1B != null ? +eco0.ratio1B.toFixed(2) : null,
  });
  assert.ok(
    isHealthyMcapLiqRatio(eco0.ratioCirc),
    `circulating mcap/liq ${eco0.ratioCirc} outside ${TARGET_MCAP_LIQ_MIN}-${TARGET_MCAP_LIQ_MAX}`
  );
  assert.ok(
    eco0.ratioCirc! < (eco0.ratio1B ?? 99),
    "circulating ratio should beat inflated 1B FDV ratio"
  );

  // Fund concurrent traders
  const mk = () => Keypair.generate();
  const mm = mk();
  const longT = mk();
  const shortT = mk();
  const borrowT = mk();
  const fund = 0.18 * LAMPORTS_PER_SOL;
  for (const t of [mm, longT, shortT, borrowT]) {
    await xfer(connection, payer, t.publicKey, fund);
  }

  log("5. concurrent stress: MM + long + short + borrow");
  const results: Record<string, string> = {};

  const runMm = async () => {
    const w = makeWallet(mm);
    let snap = (
      await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null)
    ).data;
    const buy = await sendOmnipairSwapTx({
      connection,
      wallet: w,
      snapshot: snap,
      side: "buy",
      amountUi: 0.04,
      slippagePercent: 12,
    });
    await sleep(1500);
    snap = (await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null))
      .data;
    const ata = getAssociatedTokenAddressSync(mintPk, mm.publicKey);
    const balTok = Number(
      (await connection.getTokenAccountBalance(ata)).value.uiAmountString || 0
    );
    const sellAmt = balTok * 0.45;
    if (sellAmt > 0) {
      await sendOmnipairSwapTx({
        connection,
        wallet: w,
        snapshot: snap,
        side: "sell",
        amountUi: sellAmt,
        slippagePercent: 14,
      });
    }
    results.mm = buy.signature.slice(0, 12);
  };

  const runLong = async () => {
    const w = makeWallet(longT);
    const snap = (
      await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null)
    ).data;
    const opened = await sendOmnipairLeverageStepTx({
      connection,
      wallet: w,
      snapshot: snap,
      direction: "long",
      marginUi: 0.03,
      leverage: 2.0,
      slippagePercent: 14,
    });
    results.long = `${opened.sigs?.length ?? 0}sigs`;
  };

  const runShort = async () => {
    const w = makeWallet(shortT);
    let snap = (
      await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null)
    ).data;
    await sendOmnipairSwapTx({
      connection,
      wallet: w,
      snapshot: snap,
      side: "buy",
      amountUi: 0.035,
      slippagePercent: 12,
    });
    await sleep(1500);
    snap = (await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null))
      .data;
    const ata = getAssociatedTokenAddressSync(mintPk, shortT.publicKey);
    const balTok = Number(
      (await connection.getTokenAccountBalance(ata)).value.uiAmountString || 0
    );
    const marginTok = balTok * 0.35;
    assert.ok(marginTok > 0, "short needs tokens");
    const opened = await sendOmnipairLeverageStepTx({
      connection,
      wallet: w,
      snapshot: snap,
      direction: "short",
      marginUi: marginTok,
      leverage: 2.0,
      slippagePercent: 14,
    });
    results.short = `${opened.sigs?.length ?? 0}sigs`;
  };

  const runBorrow = async () => {
    const w = makeWallet(borrowT);
    let snap = (
      await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null)
    ).data;
    await sendOmnipairSwapTx({
      connection,
      wallet: w,
      snapshot: snap,
      side: "buy",
      amountUi: 0.035,
      slippagePercent: 12,
    });
    await sleep(1500);
    snap = (await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null))
      .data;
    const ata = getAssociatedTokenAddressSync(mintPk, borrowT.publicKey);
    const balTok = Number(
      (await connection.getTokenAccountBalance(ata)).value.uiAmountString || 0
    );
    const coll = balTok * 0.5;
    assert.ok(coll > 0, "borrow needs collateral tokens");
    const opened = await sendOmnipairBorrowAgainstProjectTx({
      connection,
      wallet: w,
      snapshot: snap,
      collateralTokenUi: coll,
      borrowSolUi: 0.01,
    });
    results.borrow = String(opened.sigs?.[0] || "ok").slice(0, 12);
  };

  const settled = await Promise.allSettled([
    runMm(),
    runLong(),
    runShort(),
    runBorrow(),
  ]);
  for (const [i, s] of settled.entries()) {
    const name = ["mm", "long", "short", "borrow"][i]!;
    if (s.status === "rejected") {
      log(`   ${name} FAIL`, s.reason?.message?.slice?.(0, 160) || s.reason);
    } else {
      log(`   ${name} OK`, results[name]);
    }
  }
  const okCount = settled.filter(s => s.status === "fulfilled").length;
  assert.ok(okCount >= 3, `need ≥3 stress legs OK, got ${okCount}`);

  // Try liquidate long victim with a fresh keeper (may not be liquidatable yet)
  log("6. liquidation attempt (best-effort)");
  let liqTried = false;
  let liqOk = false;
  try {
    const liqKp = Keypair.generate();
    await xfer(connection, payer, liqKp.publicKey, 0.05 * LAMPORTS_PER_SOL);
    const snap = (
      await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null)
    ).data;
    const pos = await fetchOmnipairUserPosition({
      connection,
      wallet: makeWallet(longT),
      snapshot: snap,
    });
    if (pos) {
      liqTried = true;
      await sendOmnipairLiquidateTx({
        connection,
        wallet: makeWallet(liqKp),
        snapshot: snap,
        positionOwner: longT.publicKey,
        collateralMint: mintPk,
      });
      liqOk = true;
      results.liquidate = "ok";
    }
  } catch (e) {
    results.liquidate =
      e instanceof Error ? e.message.slice(0, 80) : "fail";
    log("   liquidate not ready (expected if healthy)", results.liquidate);
  }

  // Close leftover positions so pool isn't left locked
  log("7. cleanup closes");
  for (const [label, kp, dirs] of [
    ["long", longT, ["long", "borrow", "short"]],
    ["short", shortT, ["short", "long", "borrow"]],
    ["borrow", borrowT, ["borrow", "long", "short"]],
  ] as const) {
    const w = makeWallet(kp);
    let snap = (
      await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null)
    ).data;
    for (const d of dirs) {
      try {
        await sendOmnipairClosePositionTx({
          connection,
          wallet: w,
          snapshot: snap,
          direction: d,
          slippagePercent: 22,
        });
        log(`   closed ${label}/${d}`);
        await sleep(1500);
        snap = (
          await fetchOmnipairPoolSnapshot(connection, pair!, mintStr, null)
        ).data;
        break;
      } catch {
        /* try next */
      }
    }
  }

  const eco1 = await measureEconomics(connection, mintPk, pair, usd);
  log("8. economics after stress", {
    circ: Math.round(eco1.circ),
    poolSol: +eco1.poolSol.toFixed(3),
    mcapCirc: Math.round(eco1.mcapCirc),
    mcap1B: Math.round(eco1.mcap1B),
    liq: Math.round(eco1.liq),
    ratioCirc: eco1.ratioCirc != null ? +eco1.ratioCirc.toFixed(2) : null,
    ratio1B: eco1.ratio1B != null ? +eco1.ratio1B.toFixed(2) : null,
  });
  // After stress, allow wider band but circulating must still beat 1B inflation
  // and stay under a hard cap (not the old ~15× bug).
  assert.ok(
    eco1.ratioCirc != null && eco1.ratioCirc > 0 && eco1.ratioCirc <= 12,
    `post-stress circulating ratio ${eco1.ratioCirc} still too high`
  );
  assert.ok(
    eco1.ratioCirc! <= (eco1.ratio1B ?? 99) * 0.95 || eco1.ratioCirc! < 8,
    "circulating mcap must remain the economic headline"
  );

  const out = {
    mint: mintStr,
    pair,
    ticker,
    birth: eco0,
    afterStress: {
      circ: eco1.circ,
      poolSol: eco1.poolSol,
      mcapCirc: eco1.mcapCirc,
      mcap1B: eco1.mcap1B,
      liq: eco1.liq,
      ratioCirc: eco1.ratioCirc,
      ratio1B: eco1.ratio1B,
    },
    stress: results,
    liquidation: { tried: liqTried, ok: liqOk },
    page: `https://www.tales.fun/token/${mintStr}`,
    passed: true,
  };
  fs.writeFileSync(
    path.join(TMP, "mm-mcap-liq-stress.json"),
    JSON.stringify(
      out,
      (_, v) => (typeof v === "bigint" ? v.toString() : v),
      2
    )
  );
  log("PASSED", {
    mint: mintStr,
    birthRatio: eco0.ratioCirc?.toFixed(2),
    afterRatio: eco1.ratioCirc?.toFixed(2),
    page: out.page,
  });
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
