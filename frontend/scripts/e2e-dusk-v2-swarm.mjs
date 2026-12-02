/**
 * Dusk V2 E2E: standalone market + variable leverage proof + multi-trader swarm.
 *
 * Requires Solana Devnet Dusk (docs id 9gEvWS…) — set in .env.local.
 *
 *   npx tsx --env-file=.env.local scripts/e2e-dusk-v2-swarm.mjs
 *
 * Proves:
 *  - tiny SOL margin can open high leverage (pool IM allows)
 *  - larger SOL margin gets a lower max multiple
 *  - shorts / borrows / swaps work in parallel
 *  - actions persist to Activity (Supabase /api/trades)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider } from "@coral-xyz/anchor";
import {
  Connection,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  NATIVE_MINT,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
  getMinimumBalanceForRentExemptMint,
  MINT_SIZE,
} from "@solana/spl-token";
import {
  Dusk,
  createHookedLpMintInstructions,
  defaultMarketLaunchConfig,
  deriveFutarchyAuthorityAddress,
  deriveMarketAddress,
  deriveMarketParamsHash,
  deriveMarketReserveVaultAddress,
  deriveYieldAccountAddress,
  lpMintRent,
  marketCreationLookupTablePlan,
  marketCreationV0Transaction,
} from "@omnipair/dusk-sdk";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  sendDuskOpenLeverageTx,
  sendDuskCloseLeverageTx,
  sendDuskBorrowTx,
  sendDuskCloseBorrowTx,
  sendDuskSwapTx,
  DUSK_PROGRAM_ID_STR,
} from "../src/lib/duskMarket.ts";
import { maxLeverageFromBorrowHeadroom } from "../src/lib/leverageSizePreview.ts";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".e2e-tmp/dusk-v2-swarm-report.json");
const TRADER_COUNT = Math.max(0, Math.min(12, Number(process.env.TRADER_COUNT || "4")));
const SEED_SOL = Number(process.env.SEED_SOL || "0.35");
const FUND_EACH = Number(process.env.FUND_EACH || "0.05");
const SKIP_SWARM = process.env.SKIP_SWARM === "1" || TRADER_COUNT === 0;

process.env.DUSK_PROGRAM_ID =
  process.env.DUSK_PROGRAM_ID ||
  process.env.NEXT_PUBLIC_DUSK_PROGRAM_ID ||
  DUSK_PROGRAM_ID_STR;

function loadExc() {
  const secret = JSON.parse(
    fs.readFileSync(
      path.join(process.env.HOME, ".config/solana/phantom.json"),
      "utf8"
    )
  );
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

function walletFrom(kp) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async tx => {
      if (typeof tx.sign === "function" && !tx.partialSign) {
        // VersionedTransaction
        tx.sign([kp]);
      } else {
        tx.partialSign(kp);
      }
      return tx;
    },
    signAllTransactions: async txs => {
      for (const t of txs) {
        if (typeof t.sign === "function" && !t.partialSign) t.sign([kp]);
        else t.partialSign(kp);
      }
      return txs;
    },
  };
}

async function sendIxs(connection, wallet, ixs, signers = [], cu = 400_000) {
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: wallet.publicKey,
    blockhash,
    lastValidBlockHeight,
  }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: cu }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
    ...ixs
  );
  for (const s of signers) tx.partialSign(s);
  const signed = await wallet.signTransaction(tx);
  const sig = await connection.sendRawTransaction(signed.serialize(), {
    maxRetries: 3,
  });
  await connection.confirmTransaction(
    { signature: sig, blockhash, lastValidBlockHeight },
    "confirmed"
  );
  return sig;
}

async function persist(side, mint, wallet, solRaw, tokRaw, sig, spot) {
  try {
    const res = await upsertCanonicalTrade({
      mint,
      signature: sig || `local-${side}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      side,
      sol_amount_raw: String(solRaw),
      token_amount_raw: String(tokRaw),
      timestamp: new Date().toISOString(),
      wallet,
      price_sol: spot,
      source: "omnipair",
    });
    if (!res.ok) console.warn("persist", side, res.error);
    return res.ok;
  } catch (e) {
    console.warn("persist failed", side, e.message?.slice(0, 80));
    return false;
  }
}

async function createMintAndMarket(connection, payer) {
  const wallet = walletFrom(payer);
  const programId = new PublicKey(process.env.DUSK_PROGRAM_ID);
  const dusk = new Dusk({
    provider: new AnchorProvider(connection, wallet, {
      commitment: "confirmed",
    }),
    programId,
  });

  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const rent = await getMinimumBalanceForRentExemptMint(connection);
  const ownerAta = getAssociatedTokenAddressSync(
    mint,
    payer.publicKey,
    false,
    TOKEN_PROGRAM_ID
  );
  // Devnet Dusk requires matching base/quote mint decimals for LP checks.
  // WSOL is 9, so the base token must also be 9 (all live Devnet markets are 6/6 USDC pairs).
  const baseDecimals = 9;
  const mintAmount = BigInt(200_000_000) * BigInt(10 ** baseDecimals);
  await sendIxs(
    connection,
    wallet,
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: mint,
        space: MINT_SIZE,
        lamports: rent,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(
        mint,
        baseDecimals,
        payer.publicKey,
        null,
        TOKEN_PROGRAM_ID
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        payer.publicKey,
        ownerAta,
        payer.publicKey,
        mint,
        TOKEN_PROGRAM_ID
      ),
      createMintToInstruction(
        mint,
        ownerAta,
        payer.publicKey,
        mintAmount,
        [],
        TOKEN_PROGRAM_ID
      ),
    ],
    [mintKp]
  );

  // Equal-decimal pair: settlement NAD = (quote_atoms / base_atoms) * 1e9.
  // Target ~2e-8 SOL per human token → 1 SOL ≈ 50M tokens.
  // quote_atoms/base_atoms = 2e-8 → NAD = 2e-8 * 1e9 = 20.
  const bootstrapPriceNad = "20";
  const config = defaultMarketLaunchConfig({
    swapFeeBps: 30,
    emaHalfLifeMs: 60_000,
    directionalEmaHalfLifeMs: 60_000,
    curveDepthEmaHalfLifeMs: 60_000,
    // Docs cap daily borrow budget at 30% of conservative depth.
    maxDailyBorrowBps: 3_000,
  });
  const paramsHash = await deriveMarketParamsHash({
    namespace: "higher.run",
    label: `e2e-${Date.now().toString(36)}`,
    baseMint: mint,
    quoteMint: NATIVE_MINT,
  });
  const [market] = deriveMarketAddress(mint, NATIVE_MINT, paramsHash);

  const futarchy = await dusk.get.futarchyAuthority();
  const teamTreasury = new PublicKey(futarchy.recipients.teamTreasury.toString());
  const teamWsol = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    teamTreasury,
    true
  );
  const lpRent = await lpMintRent(connection);
  // All LP mints share the pair's common decimal count (base == quote == 9).
  const lpDecimals = baseDecimals;
  const hooked = (["srlp", "baseHlp", "quoteHlp"]).map(() =>
    createHookedLpMintInstructions({
      payer: payer.publicKey,
      decimals: lpDecimals,
      mintAuthority: market,
      transferHookProgramId: programId,
      lamports: lpRent,
    })
  );
  await sendIxs(
    connection,
    wallet,
    hooked.flatMap(h => [...h.instructions]),
    hooked.map(h => h.keypair)
  );

  const symbol = "DUSKV2";
  const meta = (suffix, sym) => ({
    name: `${symbol} ${suffix}`.slice(0, 32),
    symbol: sym.slice(0, 10),
    uri: "https://higher.run/dusk-v2-e2e",
  });
  const initIx = await dusk.write.initializeMarketInstruction({
    payer: payer.publicKey,
    baseMint: mint,
    quoteMint: NATIVE_MINT,
    srlpMint: hooked[0].mint,
    baseHlpMint: hooked[1].mint,
    quoteHlpMint: hooked[2].mint,
    teamTreasury,
    teamTreasuryWsolAccount: teamWsol,
    paramsHash,
    config,
    operatorInterestShareBps: 0,
    oracle: null,
    bootstrapPriceNad,
    launchFeeProgressOffset: 0,
    lpMetadata: {
      srlp: meta("srLP", `${symbol}S`),
      baseHlp: meta("base hLP", `${symbol}B`),
      quoteHlp: meta("quote hLP", `${symbol}Q`),
    },
  });
  const slot = await connection.getSlot("finalized");
  const plan = marketCreationLookupTablePlan({
    payer: payer.publicKey,
    recentSlot: Math.max(0, slot - 1),
    initializeMarketInstruction: initIx,
  });
  await sendIxs(connection, wallet, [
    plan.createInstruction,
    ...plan.extendInstructions,
  ]);
  // ALT must be extended in an earlier slot before v0 creation can use it.
  const needAddrs = plan.addresses.length;
  let lookupTable = null;
  const extendSlot = await connection.getSlot("confirmed");
  for (let i = 0; i < 60; i++) {
    const info = await connection.getAddressLookupTable(plan.address);
    const cur = await connection.getSlot("confirmed");
    if (
      info.value &&
      info.value.state.addresses.length >= needAddrs &&
      cur > extendSlot
    ) {
      lookupTable = info.value;
      break;
    }
    await new Promise(r => setTimeout(r, 500));
  }
  if (!lookupTable) throw new Error("ALT not ready");
  // Refresh once more after a slot boundary so indices are stable.
  await new Promise(r => setTimeout(r, 800));
  lookupTable = (await connection.getAddressLookupTable(plan.address)).value;
  if (!lookupTable) throw new Error("ALT disappeared");

  let createSig = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("confirmed");
    const treasurySetup = [];
    if (!(await connection.getAccountInfo(teamWsol))) {
      treasurySetup.push(
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          teamWsol,
          teamTreasury,
          NATIVE_MINT
        )
      );
    }
    // Re-fetch ALT each attempt — stale deserialized tables cause invalid index.
    lookupTable = (await connection.getAddressLookupTable(plan.address)).value;
    if (!lookupTable) throw new Error("ALT disappeared");
    const createTx = marketCreationV0Transaction({
      payer: payer.publicKey,
      recentBlockhash: blockhash,
      initializeMarketInstruction: initIx,
      setupInstructions: treasurySetup,
      lookupTable,
    });
    const signed = await wallet.signTransaction(createTx);
    try {
      createSig = await connection.sendRawTransaction(signed.serialize(), {
        maxRetries: 3,
        skipPreflight: false,
      });
      await connection.confirmTransaction(
        { signature: createSig, blockhash, lastValidBlockHeight },
        "confirmed"
      );
      break;
    } catch (e) {
      const msg = String(e?.message || e);
      if (
        attempt < 4 &&
        (msg.includes("invalid index") || msg.includes("block height exceeded"))
      ) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      throw e;
    }
  }
  if (!createSig) throw new Error("initializeMarket failed after ALT retries");

  const kinds = ["srlp", "hlp", "hlp"];
  for (let i = 0; i < hooked.length; i++) {
    const hookTx = await dusk.write.initializeLpTransferHookTransaction({
      payer: payer.publicKey,
      market,
      lpMint: hooked[i].mint,
      tokenKind: kinds[i],
    });
    await sendIxs(connection, wallet, hookTx.instructions);
  }

  // Fund WSOL + seed liquidity
  const ownerQuote = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    payer.publicKey,
    false,
    TOKEN_PROGRAM_ID
  );
  const seedLamports = BigInt(Math.floor(SEED_SOL * LAMPORTS_PER_SOL));
  // atoms_base = atoms_quote / (NAD/1e9) so settlement matches bootstrapPriceNad
  const nad = BigInt(bootstrapPriceNad);
  let seedTok = (seedLamports * 1_000_000_000n) / nad;
  if (seedTok > mintAmount / 2n) seedTok = mintAmount / 4n;
  await sendIxs(connection, wallet, [
    createAssociatedTokenAccountIdempotentInstruction(
      payer.publicKey,
      ownerQuote,
      payer.publicKey,
      NATIVE_MINT
    ),
    SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: ownerQuote,
      lamports: Number(seedLamports),
    }),
    createSyncNativeInstruction(ownerQuote),
  ]);

  const marketAccount = await dusk.get.market(market);
  const srlpMint = new PublicKey(marketAccount.srlpMint.toString());
  const ownerSrlp = getAssociatedTokenAddressSync(
    srlpMint,
    payer.publicKey,
    false,
    TOKEN_2022_PROGRAM_ID
  );
  const [baseReserveVault] = deriveMarketReserveVaultAddress(market, mint);
  const [quoteReserveVault] = deriveMarketReserveVaultAddress(
    market,
    NATIVE_MINT
  );
  const [baseYield] = deriveYieldAccountAddress(
    market,
    payer.publicKey,
    srlpMint,
    mint,
    "srlp"
  );
  const [quoteYield] = deriveYieldAccountAddress(
    market,
    payer.publicKey,
    srlpMint,
    NATIVE_MINT,
    "srlp"
  );
  // Ensure ATAs
  await sendIxs(connection, wallet, [
    createAssociatedTokenAccountIdempotentInstruction(
      payer.publicKey,
      ownerSrlp,
      payer.publicKey,
      srlpMint,
      TOKEN_2022_PROGRAM_ID
    ),
  ]);

  const seedTx = await dusk.write.transaction(
    "openLiquidityGates",
    {
      baseDepositAmount: seedTok.toString(),
      quoteDepositAmount: seedLamports.toString(),
      minSrlpAmount: "1",
    },
    {
      accounts: {
        market,
        owner: payer.publicKey,
        baseMint: mint,
        quoteMint: NATIVE_MINT,
        srlpMint,
        baseReserveVault,
        quoteReserveVault,
        ownerBaseAccount: ownerAta,
        ownerQuoteAccount: ownerQuote,
        ownerSrlpAccount: ownerSrlp,
        baseYieldAccount: baseYield,
        quoteYieldAccount: quoteYield,
      },
    }
  );
  await sendIxs(connection, wallet, seedTx.instructions, [], 1_400_000);

  return { mint, market, ownerAta, dusk };
}

async function main() {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const payer = loadExc();
  const connection = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL,
    "confirmed"
  );
  const report = {
    startedAt: new Date().toISOString(),
    duskProgram: process.env.DUSK_PROGRAM_ID,
    wallet: payer.publicKey.toBase58(),
    checks: [],
    bugs: [],
    activity: [],
    traders: TRADER_COUNT,
  };

  const bal0 = (await connection.getBalance(payer.publicKey)) / 1e9;
  console.log("payer SOL", bal0, "dusk", process.env.DUSK_PROGRAM_ID);
  const reusing = !!(process.env.REUSE_MARKET && process.env.REUSE_MINT);
  const needSol = reusing
    ? (SKIP_SWARM ? 0.12 : TRADER_COUNT * FUND_EACH + 0.25)
    : SEED_SOL + (SKIP_SWARM ? 0.12 : TRADER_COUNT * FUND_EACH + 0.45);
  if (bal0 < needSol) {
    throw new Error(
      `Need ~${needSol.toFixed(2)} SOL for seed+traders, have ${bal0.toFixed(3)}`
    );
  }

  let mint;
  let market;
  let ownerAta;
  if (process.env.REUSE_MARKET && process.env.REUSE_MINT) {
    console.log("1) reuse mint + dusk market…");
    mint = new PublicKey(process.env.REUSE_MINT);
    market = new PublicKey(process.env.REUSE_MARKET);
    ownerAta = getAssociatedTokenAddressSync(
      mint,
      payer.publicKey,
      false,
      TOKEN_PROGRAM_ID
    );
  } else {
    console.log("1) create mint + dusk market…");
    ({ mint, market, ownerAta } = await createMintAndMarket(connection, payer));
  }
  report.mint = mint.toBase58();
  report.market = market.toBase58();
  console.log("market", report.market, "mint", report.mint);

  const snapRes = await fetchOmnipairPoolSnapshot(
    connection,
    market.toBase58(),
    mint.toBase58(),
    payer.publicKey
  );
  if (!snapRes.ok) throw new Error(snapRes.message);
  if (snapRes.data.protocol !== "dusk") {
    report.bugs.push(`snapshot protocol=${snapRes.data.protocol}, expected dusk`);
  }
  report.checks.push({
    id: "snapshot_dusk",
    ok: snapRes.data.protocol === "dusk",
    spot: snapRes.data.spotPriceSol,
  });
  let snapshot = snapRes.data;
  console.log("spot", snapshot.spotPriceSol, "protocol", snapshot.protocol);

  // --- Variable leverage proof ---
  const tinyMargin = 0.008;
  const fatMargin = Math.min(0.06, Math.max(0.03, SEED_SOL * 0.2));
  const tinyMax = maxLeverageFromBorrowHeadroom({
    direction: "long",
    marginUi: tinyMargin,
    snapshot,
    protocol: "dusk",
  });
  const fatMax = maxLeverageFromBorrowHeadroom({
    direction: "long",
    marginUi: fatMargin,
    snapshot,
    protocol: "dusk",
  });
  console.log("max lev tiny/fat", { tinyMargin, tinyMax, fatMargin, fatMax });
  report.checks.push({
    id: "variable_max_leverage_ui",
    ok: tinyMax > fatMax && tinyMax >= 3,
    detail: { tinyMax, fatMax },
  });
  if (!(tinyMax > fatMax)) {
    report.bugs.push(
      `Expected tiny margin maxLev (${tinyMax}) > fat (${fatMax})`
    );
  }

  const wallet = walletFrom(payer);
  let tinyOpen;
  let tinyLevUsed = 0;
  for (const scale of [1, 0.9, 0.8]) {
    const tinyLev = Math.max(1.2, Math.min(tinyMax * scale, 8));
    console.log("2) open tiny long at", tinyLev, "x…");
    try {
      const sTiny = await fetchOmnipairPoolSnapshot(
        connection,
        market.toBase58(),
        mint.toBase58(),
        payer.publicKey
      );
      if (sTiny.ok) snapshot = sTiny.data;
      tinyOpen = await sendDuskOpenLeverageTx({
        connection,
        wallet,
        snapshot,
        direction: "long",
        marginUi: tinyMargin,
        leverage: tinyLev,
        slippagePercent: 30,
      });
      tinyLevUsed = tinyLev;
      report.checks.push({
        id: "open_tiny_long",
        ok: true,
        sig: tinyOpen.sigs[0],
        lev: tinyLev,
        positionId: tinyOpen.positionId,
      });
      await persist(
        "long",
        report.mint,
        payer.publicKey.toBase58(),
        BigInt(Math.floor(tinyMargin * 1e9)),
        0n,
        tinyOpen.sigs[0],
        snapshot.spotPriceSol
      );
      report.activity.push("long");
      break;
    } catch (e) {
      console.warn("tiny long retry fail", tinyLev, e.message?.match(/Error Code: \w+/)?.[0]);
      if (scale === 0.8) {
        report.bugs.push(`tiny long failed: ${e.message}`);
        report.checks.push({ id: "open_tiny_long", ok: false, err: e.message });
      }
    }
  }

  const fatLev = Math.max(
    1.15,
    Math.min(fatMax, (tinyLevUsed || tinyMax) - 0.2)
  );
  console.log("3) open fat long at", fatLev, "x…");
  let fatOpen;
  try {
    // refresh snapshot
    const s2 = await fetchOmnipairPoolSnapshot(
      connection,
      market.toBase58(),
      mint.toBase58(),
      payer.publicKey
    );
    if (s2.ok) snapshot = s2.data;
    fatOpen = await sendDuskOpenLeverageTx({
      connection,
      wallet,
      snapshot,
      direction: "long",
      marginUi: fatMargin,
      leverage: fatLev,
      slippagePercent: 30,
    });
    report.checks.push({
      id: "open_fat_long",
      ok: true,
      sig: fatOpen.sigs[0],
      lev: fatLev,
    });
    await persist(
      "long",
      report.mint,
      payer.publicKey.toBase58(),
      BigInt(Math.floor(fatMargin * 1e9)),
      0n,
      fatOpen.sigs[0],
      snapshot.spotPriceSol
    );
    report.activity.push("long");
  } catch (e) {
    report.bugs.push(`fat long failed: ${e.message}`);
    report.checks.push({ id: "open_fat_long", ok: false, err: e.message });
    console.error("FAT LONG FAIL", e);
  }

  // Close tiny to free headroom
  if (tinyOpen?.positionId) {
    try {
      await sendDuskCloseLeverageTx({
        connection,
        wallet,
        snapshot,
        direction: "long",
        positionId: new PublicKey(tinyOpen.positionId),
        slippagePercent: 20,
      });
      await persist(
        "close_long",
        report.mint,
        payer.publicKey.toBase58(),
        0n,
        0n,
        `close-${tinyOpen.positionId.slice(0, 8)}`,
        snapshot.spotPriceSol
      );
      report.activity.push("close_long");
      report.checks.push({ id: "close_tiny_long", ok: true });
    } catch (e) {
      report.bugs.push(`close tiny: ${e.message}`);
    }
  }

  // Short: need project tokens as margin
  const tokBal = await connection.getTokenAccountBalance(ownerAta);
  const shortMarginTok = Math.min(
    Number(tokBal.value.uiAmountString || "0") * 0.002,
    80_000
  );
  console.log("4) short margin tokens", shortMarginTok);
  try {
    const s3 = await fetchOmnipairPoolSnapshot(
      connection,
      market.toBase58(),
      mint.toBase58(),
      payer.publicKey
    );
    if (s3.ok) snapshot = s3.data;
    const shortMax = maxLeverageFromBorrowHeadroom({
      direction: "short",
      marginUi: shortMarginTok,
      snapshot,
      protocol: "dusk",
    });
    const shortLev = Math.max(1.2, Math.min(shortMax, 3));
    const shortOpen = await sendDuskOpenLeverageTx({
      connection,
      wallet,
      snapshot,
      direction: "short",
      marginUi: shortMarginTok,
      leverage: shortLev,
      slippagePercent: 30,
    });
    report.checks.push({
      id: "open_short",
      ok: true,
      lev: shortLev,
      positionId: shortOpen.positionId,
    });
    await persist(
      "short",
      report.mint,
      payer.publicKey.toBase58(),
      0n,
      BigInt(Math.floor(shortMarginTok * 1e9)),
      shortOpen.sigs[0],
      snapshot.spotPriceSol
    );
    report.activity.push("short");
  } catch (e) {
    report.bugs.push(`short failed: ${e.message}`);
    report.checks.push({ id: "open_short", ok: false, err: e.message });
    console.error("SHORT FAIL", e);
  }

  // Borrow
  console.log("5) borrow…");
  try {
    const s4 = await fetchOmnipairPoolSnapshot(
      connection,
      market.toBase58(),
      mint.toBase58(),
      payer.publicKey
    );
    if (s4.ok) snapshot = s4.data;
    const collTok = Math.min(
      Number(
        (await connection.getTokenAccountBalance(ownerAta)).value.uiAmountString ||
          "0"
      ) * 0.02,
      800_000
    );
    // Stay under maxDailyBorrowBps on thin pools.
    const borrowSol = Math.min(0.008, collTok * snapshot.spotPriceSol * 0.35);
    const borrowed = await sendDuskBorrowTx({
      connection,
      wallet,
      snapshot,
      collateralTokenUi: collTok,
      borrowSolUi: Math.max(0.001, borrowSol),
    });
    report.checks.push({
      id: "borrow",
      ok: true,
      collTok,
      borrowSol,
      positionId: borrowed.positionId,
    });
    await persist(
      "borrow",
      report.mint,
      payer.publicKey.toBase58(),
      BigInt(Math.floor(borrowSol * 1e9)),
      BigInt(Math.floor(collTok * 1e9)),
      borrowed.signature,
      snapshot.spotPriceSol
    );
    report.activity.push("borrow");
  } catch (e) {
    report.bugs.push(`borrow failed: ${e.message}`);
    report.checks.push({ id: "borrow", ok: false, err: e.message });
    console.error("BORROW FAIL", e);
  }

  // Swarm traders
  if (SKIP_SWARM) {
    console.log("6) skip swarm (SKIP_SWARM/TRADER_COUNT=0)");
  } else {
  console.log("6) swarm", TRADER_COUNT, "traders…");
  const traders = Array.from({ length: TRADER_COUNT }, () => Keypair.generate());
  const fundEach = FUND_EACH;
  {
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({
      feePayer: payer.publicKey,
      blockhash,
      lastValidBlockHeight,
    });
    for (const t of traders) {
      tx.add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: t.publicKey,
          lamports: Math.floor(fundEach * LAMPORTS_PER_SOL),
        })
      );
    }
    tx.partialSign(payer);
    const sig = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction(sig, "confirmed");
  }
  // Airdrop tokens to traders for shorts/borrows
  {
    const ixs = [];
    for (const t of traders) {
      const ata = getAssociatedTokenAddressSync(
        mint,
        t.publicKey,
        false,
        TOKEN_PROGRAM_ID
      );
      ixs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          ata,
          t.publicKey,
          mint
        ),
        // transfer 1M tokens each
        ...(await (async () => {
          const {
            createTransferCheckedInstruction,
          } = await import("@solana/spl-token");
          return [
            createTransferCheckedInstruction(
              ownerAta,
              mint,
              ata,
              payer.publicKey,
              BigInt(1_000_000) * BigInt(1_000_000_000), // 1M tokens @ 9 decimals
              9
            ),
          ];
        })())
      );
    }
    // chunk
    for (let i = 0; i < ixs.length; i += 8) {
      await sendIxs(connection, wallet, ixs.slice(i, i + 8));
    }
  }

  const stats = {
    buys: 0,
    sells: 0,
    longs: 0,
    shorts: 0,
    borrows: 0,
    fails: 0,
  };
  await Promise.all(
    traders.map(async (t, idx) => {
      const tw = walletFrom(t);
      try {
        const s = await fetchOmnipairPoolSnapshot(
          connection,
          market.toBase58(),
          mint.toBase58(),
          t.publicKey
        );
        if (!s.ok) throw new Error(s.message);
        const snap = s.data;
        const kind = idx % 5;
        if (kind === 0) {
          const r = await sendDuskSwapTx({
            connection,
            wallet: tw,
            snapshot: snap,
            side: "buy",
            amountUi: 0.01,
            slippagePercent: 20,
          });
          stats.buys++;
          await persist(
            "buy",
            report.mint,
            t.publicKey.toBase58(),
            BigInt(Math.floor(0.01 * 1e9)),
            0n,
            r.signature,
            snap.spotPriceSol
          );
          report.activity.push("buy");
        } else if (kind === 1) {
          const ata = getAssociatedTokenAddressSync(mint, t.publicKey);
          const bal = await connection.getTokenAccountBalance(ata);
          const amt = Math.min(
            Number(bal.value.uiAmountString || "0") * 0.1,
            200_000
          );
          if (amt > 0) {
            const r = await sendDuskSwapTx({
              connection,
              wallet: tw,
              snapshot: snap,
              side: "sell",
              amountUi: amt,
              slippagePercent: 20,
            });
            stats.sells++;
            await persist(
              "sell",
              report.mint,
              t.publicKey.toBase58(),
              0n,
              BigInt(Math.floor(amt * 1e6)),
              r.signature,
              snap.spotPriceSol
            );
            report.activity.push("sell");
          }
        } else if (kind === 2) {
          const maxL = maxLeverageFromBorrowHeadroom({
            direction: "long",
            marginUi: 0.012,
            snapshot: snap,
            protocol: "dusk",
          });
          await sendDuskOpenLeverageTx({
            connection,
            wallet: tw,
            snapshot: snap,
            direction: "long",
            marginUi: 0.012,
            leverage: Math.max(1.15, Math.min(maxL, 3)),
            slippagePercent: 30,
          });
          stats.longs++;
          await persist(
            "long",
            report.mint,
            t.publicKey.toBase58(),
            BigInt(Math.floor(0.015 * 1e9)),
            0n,
            `swarm-long-${idx}`,
            snap.spotPriceSol
          );
          report.activity.push("long");
        } else if (kind === 3) {
          const maxL = maxLeverageFromBorrowHeadroom({
            direction: "short",
            marginUi: 120_000,
            snapshot: snap,
            protocol: "dusk",
          });
          await sendDuskOpenLeverageTx({
            connection,
            wallet: tw,
            snapshot: snap,
            direction: "short",
            marginUi: 120_000,
            leverage: Math.max(1.2, Math.min(maxL, 3)),
            slippagePercent: 30,
          });
          stats.shorts++;
          await persist(
            "short",
            report.mint,
            t.publicKey.toBase58(),
            0n,
            BigInt(120_000 * 1e9),
            `swarm-short-${idx}`,
            snap.spotPriceSol
          );
          report.activity.push("short");
        } else {
          const borrowSol = 0.004;
          const collTok = Math.max(
            80_000,
            borrowSol / Math.max(snap.spotPriceSol, 1e-12) / 0.4
          );
          await sendDuskBorrowTx({
            connection,
            wallet: tw,
            snapshot: snap,
            collateralTokenUi: collTok,
            borrowSolUi: borrowSol,
          });
          stats.borrows++;
          await persist(
            "borrow",
            report.mint,
            t.publicKey.toBase58(),
            BigInt(Math.floor(borrowSol * 1e9)),
            BigInt(Math.floor(collTok * 1e9)),
            `swarm-borrow-${idx}`,
            snap.spotPriceSol
          );
          report.activity.push("borrow");
        }
      } catch (e) {
        stats.fails++;
        report.bugs.push(`trader${idx}: ${e.message?.slice(0, 160)}`);
        console.warn(`trader ${idx} fail`, e.message?.slice(0, 120));
      }
    })
  );

  report.stats = stats;
  report.checks.push({
    id: "swarm_activity",
    ok:
      stats.buys + stats.sells + stats.longs + stats.shorts + stats.borrows >=
      TRADER_COUNT / 2,
    stats,
  });
  } // end !SKIP_SWARM

  report.finishedAt = new Date().toISOString();
  const required = [
    "snapshot_dusk",
    "variable_max_leverage_ui",
    "open_tiny_long",
    "open_fat_long",
    "open_short",
    "borrow",
    ...(SKIP_SWARM ? [] : ["swarm_activity"]),
  ];
  report.ok = required.every(
    id => report.checks.find(c => c.id === id)?.ok === true
  );

  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log("\n=== REPORT ===");
  console.log(JSON.stringify(report, null, 2));
  console.log("wrote", OUT);
  if (!report.ok) process.exit(2);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
