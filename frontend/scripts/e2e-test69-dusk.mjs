/**
 * Create "test 69" with attached logo → bond → graduate Dusk → lock srLP →
 * trader swarm (swap / long / short / close) proving leverage fixes.
 *
 *   npx tsx --env-file=.env.local scripts/e2e-test69-dusk.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import anchor from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  sendDuskOpenLeverageTx,
  sendDuskCloseLeverageTx,
  sendDuskSwapTx,
  quoteDuskCloseFromPosition,
  DUSK_PROGRAM_ID_STR,
} from "../src/lib/duskMarket.ts";
import { maxLeverageFromBorrowHeadroom } from "../src/lib/leverageSizePreview.ts";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade.ts";

const { BN, AnchorProvider, Program, Wallet } = anchor;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(ROOT, ".e2e-tmp");
const OUT = path.join(TMP, "test69-report.json");

const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_PROGRAM_ID ||
    "72bwK5ffBy2vRTu694L8WtQ6xaXYA8ePJtxB34fnV2wv"
);
const GRADUATION_SOL = Number(process.env.NEXT_PUBLIC_GRADUATION_SOL || "5");
const GRADUATION_LAMPORTS = BigInt(Math.round(GRADUATION_SOL * 1e9));
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);
const TRADER_COUNT = Math.max(
  2,
  Math.min(6, Number(process.env.TRADER_COUNT || "4"))
);
const FUND_EACH = Number(process.env.FUND_EACH || "0.12");

process.env.DUSK_PROGRAM_ID =
  process.env.DUSK_PROGRAM_ID ||
  process.env.NEXT_PUBLIC_DUSK_PROGRAM_ID ||
  DUSK_PROGRAM_ID_STR;

const LOGO_CANDIDATES = [
  path.join(
    process.env.HOME,
    ".cursor/projects/Users-Bubble-Desktop-higherdotrun/assets/e0446fb3-f38d-4893-96b6-f690ef0e7e4f-aefc7734-1ad2-4e45-83a1-64324f5faf0c.png"
  ),
  path.join(ROOT, "../.cursor/projects/Users-Bubble-Desktop-higherdotrun/assets/e0446fb3-f38d-4893-96b6-f690ef0e7e4f-aefc7734-1ad2-4e45-83a1-64324f5faf0c.png"),
];

function loadPayer() {
  const p = path.join(process.env.HOME, ".config/solana/phantom.json");
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8")))
  );
}

function walletOf(kp) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async (tx) => {
      if (tx.sign) {
        tx.sign([kp]);
        return tx;
      }
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async (txs) => {
      for (const tx of txs) {
        if (tx.sign) tx.sign([kp]);
        else tx.partialSign(kp);
      }
      return txs;
    },
  };
}

function loadIdl() {
  return JSON.parse(
    fs.readFileSync(
      path.join(ROOT, "src/lib/idl/higher_launchpad.json"),
      "utf8"
    )
  );
}

function pda(seeds) {
  return PublicKey.findProgramAddressSync(seeds, PROGRAM_ID);
}

async function confirm(connection, sig) {
  const start = Date.now();
  while (Date.now() - start < 120_000) {
    const { value } = await connection.getSignatureStatuses([sig], {
      searchTransactionHistory: true,
    });
    const st = value[0];
    if (st?.err) throw new Error(JSON.stringify(st.err));
    if (
      st?.confirmationStatus === "confirmed" ||
      st?.confirmationStatus === "finalized"
    ) {
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`confirm timeout ${sig}`);
}

async function uploadViaPinata(imagePath, meta) {
  const jwt = process.env.PINATA_JWT || process.env.NEXT_PUBLIC_PINATA_JWT;
  if (!jwt) throw new Error("PINATA_JWT missing");

  const imgForm = new FormData();
  imgForm.append(
    "file",
    new Blob([fs.readFileSync(imagePath)], { type: "image/png" }),
    path.basename(imagePath)
  );
  const imgRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: imgForm,
  });
  const imgJson = await imgRes.json();
  if (!imgRes.ok) throw new Error(`pin image: ${JSON.stringify(imgJson)}`);
  const imageUri = `https://gateway.pinata.cloud/ipfs/${imgJson.IpfsHash}`;

  const metaRes = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: meta.name,
      symbol: meta.ticker,
      description: meta.description,
      image: imageUri,
    }),
  });
  const metaJson = await metaRes.json();
  if (!metaRes.ok) throw new Error(`pin meta: ${JSON.stringify(metaJson)}`);
  return {
    uri: `https://gateway.pinata.cloud/ipfs/${metaJson.IpfsHash}`,
    imageUrl: imageUri,
  };
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const payer = loadPayer();
  const connection = new Connection(RPC, "confirmed");
  const report = {
    startedAt: new Date().toISOString(),
    mint: null,
    market: null,
    srlpLocked: false,
    ownerSrlpAfter: null,
    tests: {},
    swarm: { ok: 0, fail: 0, actions: [] },
  };

  const bal = await connection.getBalance(payer.publicKey);
  console.log("payer", payer.publicKey.toBase58(), (bal / 1e9).toFixed(4), "SOL");
  console.log("graduation", GRADUATION_SOL, "SOL");
  if (bal < (GRADUATION_SOL + 1.2) * LAMPORTS_PER_SOL) {
    throw new Error(
      `Need graduation+1.2 SOL (have ${(bal / 1e9).toFixed(4)})`
    );
  }

  const logoPath = LOGO_CANDIDATES.find((p) => fs.existsSync(p));
  if (!logoPath) throw new Error("test 69 logo not found");
  console.log("logo", logoPath);

  const name = "test 69";
  const ticker = "T69";
  const { uri, imageUrl } = await uploadViaPinata(logoPath, {
    name,
    ticker,
    description: "test 69 — Dusk V2 leverage + srLP incinerator lock E2E",
  });
  console.log("image", imageUrl);
  console.log("uri", uri);

  const idl = loadIdl();
  idl.address = PROGRAM_ID.toBase58();
  const program = new Program(
    idl,
    new AnchorProvider(connection, new Wallet(payer), {
      commitment: "confirmed",
    })
  );

  const mint = Keypair.generate();
  report.mint = mint.publicKey.toBase58();
  const [tokenState] = pda([
    Buffer.from("token_state"),
    mint.publicKey.toBuffer(),
  ]);
  const [mintAuthority] = pda([
    Buffer.from("mint_authority"),
    mint.publicKey.toBuffer(),
  ]);
  const [solVault] = pda([Buffer.from("sol_vault"), mint.publicKey.toBuffer()]);
  const [platform] = pda([Buffer.from("platform")]);
  const [feeEscrow] = pda([
    Buffer.from("fee_escrow"),
    mint.publicKey.toBuffer(),
  ]);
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

  console.log("\n=== create", name, ticker, "===");
  const createSig = await program.methods
    .createToken({
      name,
      symbol: ticker,
      uri,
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
  await confirm(connection, createSig);
  console.log("created", mint.publicKey.toBase58());

  try {
    await fetch("http://localhost:3000/api/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mint: mint.publicKey.toBase58(),
        name,
        symbol: ticker,
        creator: payer.publicKey.toBase58(),
        creator_fee_recipient: payer.publicKey.toBase58(),
        phase: "bonding",
        uri,
        image_url: imageUrl,
        description: "test 69 — Dusk V2 E2E",
        total_supply: 1_000_000_000_000_000,
      }),
    });
  } catch (e) {
    console.warn("api persist skipped", e.message);
  }

  const buyerAta = getAssociatedTokenAddressSync(
    mint.publicKey,
    payer.publicKey
  );
  let state = await program.account.tokenState.fetch(tokenState);
  let raised = BigInt(state.solRaised.toString());
  let buyRound = 0;
  while (raised < GRADUATION_LAMPORTS) {
    buyRound += 1;
    const remaining = GRADUATION_LAMPORTS - raised;
    const pad = remaining > 200_000_000n ? 20_000_000n : 15_000_000n;
    const chunk =
      remaining > 250_000_000n ? 260_000_000n : remaining + pad;
    console.log(
      `buy #${buyRound}: ${(Number(chunk) / 1e9).toFixed(3)} SOL (raised ${(Number(raised) / 1e9).toFixed(4)})`
    );
    const platformState = await program.account.platformState.fetch(platform);
    const sig = await program.methods
      .buy(new BN(chunk.toString()), new BN(1))
      .accountsPartial({
        tokenState,
        mint: mint.publicKey,
        solVault,
        tokenVault,
        userTokenAccount: buyerAta,
        user: payer.publicKey,
        feeEscrow,
        mintAuthority,
        platform,
        platformFeeRecipient: platformState.feeRecipient,
        gammPoolPlaceholder: PublicKey.default,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      })
      .rpc();
    await confirm(connection, sig);
    state = await program.account.tokenState.fetch(tokenState);
    raised = BigInt(state.solRaised.toString());
    const phase =
      state.phase.graduated != null
        ? "graduated"
        : state.phase.readyToGraduate != null
          ? "ready_to_graduate"
          : "bonding";
    console.log(
      `  -> raised ${(Number(raised) / 1e9).toFixed(4)} phase=${phase}`
    );
    if (phase !== "bonding") break;
    if (buyRound > 30) throw new Error("too many buys");
  }

  console.log("\n=== graduate / bootstrap Dusk ===");
  // Prefer phantom as keeper when it IS the platform authority.
  const keeperEnv = process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON;
  if (!keeperEnv) {
    process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON = JSON.stringify(
      Array.from(payer.secretKey)
    );
  }
  const tsxBin = path.join(ROOT, "node_modules", ".bin", "tsx");
  const boot = spawnSync(
    tsxBin,
    [
      "--env-file=.env.local",
      "scripts/devnet-bootstrap-mint.ts",
      mint.publicKey.toBase58(),
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 500_000,
      env: {
        ...process.env,
        OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON: JSON.stringify(
          Array.from(payer.secretKey)
        ),
      },
    }
  );
  process.stdout.write(boot.stdout || "");
  if (boot.status !== 0) {
    process.stderr.write(boot.stderr || "");
    throw new Error("bootstrap failed");
  }

  state = await program.account.tokenState.fetch(tokenState);
  const marketPk = state.gammPool;
  if (!marketPk || marketPk.equals(PublicKey.default)) {
    throw new Error("gamm_pool unset after bootstrap");
  }
  report.market = marketPk.toBase58();
  console.log("market", report.market);

  // Verify srLP locked (owner balance 0).
  const snap0 = await fetchOmnipairPoolSnapshot(connection, marketPk);
  const srlpMint = snap0.lpMint;
  console.log("srlpMint", srlpMint?.toBase58?.() || srlpMint);
  if (srlpMint) {
    const ownerSrlp = getAssociatedTokenAddressSync(
      srlpMint instanceof PublicKey ? srlpMint : new PublicKey(srlpMint),
      payer.publicKey,
      false,
      TOKEN_2022_PROGRAM_ID
    );
    try {
      const balS = await connection.getTokenAccountBalance(ownerSrlp);
      report.ownerSrlpAfter = balS.value.amount;
      report.srlpLocked = balS.value.amount === "0";
      console.log("owner srLP after grad", balS.value.uiAmountString);
    } catch {
      report.ownerSrlpAfter = "0";
      report.srlpLocked = true;
      console.log("owner srLP ATA empty/gone — locked");
    }
  }

  const snapshot = await fetchOmnipairPoolSnapshot(connection, marketPk);
  const wallet = walletOf(payer);

  // --- Unit-ish proofs on live market ---
  console.log("\n=== leverage / swap proofs ===");

  // 1) Buy then sell with unwrap (max-ish sell)
  try {
    const buy = await sendDuskSwapTx({
      connection,
      wallet,
      snapshot,
      side: "buy",
      amountUi: 0.02,
      slippagePercent: 8,
    });
    console.log("buy ok", buy.signature.slice(0, 16));
    const tokAta = getAssociatedTokenAddressSync(
      snapshot.projectMint,
      payer.publicKey
    );
    const tokBal = await connection.getTokenAccountBalance(tokAta);
    const sellUi =
      Math.max(0, Number(tokBal.value.amount) - 1) /
      10 ** snapshot.projectTokenDecimals;
    const sell = await sendDuskSwapTx({
      connection,
      wallet,
      snapshot: await fetchOmnipairPoolSnapshot(connection, marketPk),
      side: "sell",
      amountUi: sellUi,
      slippagePercent: 8,
    });
    console.log("sell+unwrap ok", sell.signature.slice(0, 16));
    report.tests.swapRoundtrip = { ok: true, buy: buy.signature, sell: sell.signature };
  } catch (e) {
    console.error("swapRoundtrip FAIL", e.message || e);
    report.tests.swapRoundtrip = { ok: false, error: String(e.message || e) };
  }

  // 2) Long open near max + close with quote preview
  try {
    const snap = await fetchOmnipairPoolSnapshot(connection, marketPk);
    const maxLev = maxLeverageFromBorrowHeadroom({
      snapshot: snap,
      marginSol: 0.05,
      protocol: "dusk",
    });
    const lev = Math.max(1.2, Math.min(maxLev, maxLev * 0.95 || 1.5));
    console.log("long maxLev", maxLev.toFixed(2), "using", lev.toFixed(2));
    const opened = await sendDuskOpenLeverageTx({
      connection,
      wallet,
      snapshot: snap,
      direction: "long",
      marginUi: 0.05,
      leverage: lev,
      slippagePercent: 8,
    });
    console.log("long open", opened.positionId.slice(0, 12), opened.sigs[0].slice(0, 16));
    const quote = quoteDuskCloseFromPosition({
      direction: "long",
      leverage: lev,
      marginUi: 0.05,
      entrySpotSol: snap.spotPriceSol,
      snapshot: await fetchOmnipairPoolSnapshot(connection, marketPk),
      slippagePercent: 8,
      solUsd: 150,
    });
    console.log("close quote receiveUi", quote.receiveUi, quote.receiveSymbol);
    if (!(quote.receiveUi > 0) && quote.receiveUi !== 0) {
      throw new Error("close quote nullish");
    }
    // receive can be small but must be a finite number (not forced 0 from missing quote)
    if (!Number.isFinite(quote.receiveUi)) throw new Error("receiveUi not finite");
    report.tests.longCloseQuote = {
      ok: true,
      receiveUi: quote.receiveUi,
      markMcapUsd: quote.markMcapUsd,
    };
    const closed = await sendDuskCloseLeverageTx({
      connection,
      wallet,
      snapshot: await fetchOmnipairPoolSnapshot(connection, marketPk),
      direction: "long",
      positionId: new PublicKey(opened.positionId),
      slippagePercent: 8,
    });
    console.log("long close", closed.signature.slice(0, 16), "recv", closed.receivedUi);
    report.tests.longOpenClose = { ok: true, open: opened.sigs[0], close: closed.signature };
  } catch (e) {
    console.error("longOpenClose FAIL", e.message || e);
    report.tests.longOpenClose = { ok: false, error: String(e.message || e) };
  }

  // 3) Short open + close
  try {
    const snap = await fetchOmnipairPoolSnapshot(connection, marketPk);
    // Need project tokens as short margin — buy some first
    await sendDuskSwapTx({
      connection,
      wallet,
      snapshot: snap,
      side: "buy",
      amountUi: 0.04,
      slippagePercent: 8,
    });
    const snap2 = await fetchOmnipairPoolSnapshot(connection, marketPk);
    const tokAta = getAssociatedTokenAddressSync(
      snap2.projectMint,
      payer.publicKey
    );
    const tokBal = await connection.getTokenAccountBalance(tokAta);
    const marginTok =
      (Number(tokBal.value.amount) * 0.4) /
      10 ** snap2.projectTokenDecimals;
    const opened = await sendDuskOpenLeverageTx({
      connection,
      wallet,
      snapshot: snap2,
      direction: "short",
      marginUi: marginTok,
      leverage: 1.5,
      slippagePercent: 8,
    });
    console.log("short open", opened.positionId.slice(0, 12));
    const q = quoteDuskCloseFromPosition({
      direction: "short",
      leverage: 1.5,
      marginUi: marginTok,
      entrySpotSol: snap2.spotPriceSol,
      snapshot: await fetchOmnipairPoolSnapshot(connection, marketPk),
      slippagePercent: 8,
      solUsd: 150,
    });
    console.log("short close quote", q.receiveUi, q.receiveSymbol, "mark%", 
      q.markMcapUsd);
    report.tests.shortCloseQuote = {
      ok: true,
      receiveUi: q.receiveUi,
      receiveSymbol: q.receiveSymbol,
    };
    const closed = await sendDuskCloseLeverageTx({
      connection,
      wallet,
      snapshot: await fetchOmnipairPoolSnapshot(connection, marketPk),
      direction: "short",
      positionId: new PublicKey(opened.positionId),
      slippagePercent: 8,
    });
    console.log("short close", closed.signature.slice(0, 16));
    report.tests.shortOpenClose = { ok: true, open: opened.sigs[0], close: closed.signature };
  } catch (e) {
    console.error("shortOpenClose FAIL", e.message || e);
    report.tests.shortOpenClose = { ok: false, error: String(e.message || e) };
  }

  // --- Swarm traders ---
  console.log("\n=== swarm", TRADER_COUNT, "traders ===");
  const traders = [];
  for (let i = 0; i < TRADER_COUNT; i++) {
    const kp = Keypair.generate();
    const fund = Math.floor(FUND_EACH * LAMPORTS_PER_SOL);
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("confirmed");
    const tx = new (await import("@solana/web3.js")).Transaction({
      feePayer: payer.publicKey,
      blockhash,
      lastValidBlockHeight,
    }).add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: kp.publicKey,
        lamports: fund,
      })
    );
    tx.partialSign(payer);
    const sig = await connection.sendRawTransaction(tx.serialize());
    await confirm(connection, sig);
    traders.push(kp);
    console.log("funded trader", i, kp.publicKey.toBase58().slice(0, 8));
  }

  for (let i = 0; i < traders.length; i++) {
    const kp = traders[i];
    const tw = walletOf(kp);
    try {
      const snap = await fetchOmnipairPoolSnapshot(connection, marketPk);
      const side = i % 2 === 0 ? "buy" : "sell";
      if (side === "buy") {
        const r = await sendDuskSwapTx({
          connection,
          wallet: tw,
          snapshot: snap,
          side: "buy",
          amountUi: 0.015,
          slippagePercent: 10,
        });
        report.swarm.actions.push({ i, action: "buy", sig: r.signature });
        await upsertCanonicalTrade({
          mint: mint.publicKey.toBase58(),
          signature: r.signature,
          side: "buy",
          sol_amount_raw: r.fill.sol_amount_raw,
          token_amount_raw: r.fill.token_amount_raw,
          timestamp: r.fill.timestamp,
          trader: kp.publicKey.toBase58(),
        }).catch(() => {});
      } else {
        // buy then sell
        await sendDuskSwapTx({
          connection,
          wallet: tw,
          snapshot: snap,
          side: "buy",
          amountUi: 0.015,
          slippagePercent: 10,
        });
        const snap2 = await fetchOmnipairPoolSnapshot(connection, marketPk);
        const ata = getAssociatedTokenAddressSync(
          snap2.projectMint,
          kp.publicKey
        );
        const balT = await connection.getTokenAccountBalance(ata);
        const sellUi =
          Math.max(0, Number(balT.value.amount) - 1) /
          10 ** snap2.projectTokenDecimals;
        const r = await sendDuskSwapTx({
          connection,
          wallet: tw,
          snapshot: snap2,
          side: "sell",
          amountUi: sellUi * 0.5,
          slippagePercent: 10,
        });
        report.swarm.actions.push({ i, action: "sell", sig: r.signature });
      }
      // light long
      const snap3 = await fetchOmnipairPoolSnapshot(connection, marketPk);
      const opened = await sendDuskOpenLeverageTx({
        connection,
        wallet: tw,
        snapshot: snap3,
        direction: "long",
        marginUi: 0.02,
        leverage: 1.4,
        slippagePercent: 10,
      });
      await sendDuskCloseLeverageTx({
        connection,
        wallet: tw,
        snapshot: await fetchOmnipairPoolSnapshot(connection, marketPk),
        direction: "long",
        positionId: new PublicKey(opened.positionId),
        slippagePercent: 10,
      });
      report.swarm.actions.push({ i, action: "long-close", ok: true });
      report.swarm.ok += 1;
      console.log("trader", i, "ok");
    } catch (e) {
      report.swarm.fail += 1;
      report.swarm.actions.push({
        i,
        error: String(e.message || e).slice(0, 200),
      });
      console.error("trader", i, "FAIL", e.message || e);
    }
  }

  report.finishedAt = new Date().toISOString();
  report.page = `https://tales.fun/token/${mint.publicKey.toBase58()}`;
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log("\n=== REPORT ===");
  console.log(JSON.stringify(report, null, 2));
  console.log("wrote", OUT);

  const critical = [
    report.srlpLocked,
    report.tests.swapRoundtrip?.ok,
    report.tests.longOpenClose?.ok,
    report.tests.shortOpenClose?.ok,
  ];
  if (critical.some((x) => !x)) {
    console.error("CRITICAL TESTS FAILED");
    process.exit(1);
  }
  console.log("ALL CRITICAL TESTS PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
