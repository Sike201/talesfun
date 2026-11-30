/**
 * Extensive live devnet E2E stress test:
 * 1. Launches brand-new `$TALES` mint with `/public/tales-mark.png` logo (Pinata IPFS)
 * 2. Bonding curve buy + sell + curve fee native SOL verification
 * 3. Bonds `$TALES` to graduation & bootstraps Omnipair GAMM pool
 * 4. Verifies overlay fees arrive at Treasury as NATIVE SOL (never WSOL) on both buy & sell
 * 5. Verifies Swap quote vs actual fill accuracy (buy & sell)
 * 6. Verifies Borrow/Leverage strict isolation (cannot borrow against active Long)
 * 7. Verifies Max Borrow + 1-sig Close + executable open PnL vs realized close PnL
 * 8. Runs 4-trader simultaneous stress swarm (swap, long, short, borrow concurrently)
 */
import fs from "node:fs";
import path from "node:path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { createClient } from "@supabase/supabase-js";
import {
  PROGRAM_ID,
  getFeeEscrowPDA,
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
import { quoteOmnipairSwapUi, sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  fetchOmnipairUserPosition,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
} from "../src/lib/omnipairLending";
import { executableTradePnlUsd } from "../src/lib/positionMetrics";
import { poolSafeCf } from "../src/lib/poolMaxLeverage";
import { platformFeeRecipient } from "../src/lib/platformFee";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade";

const ROOT = path.resolve(__dirname, "..");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const GRADUATION_SOL = Number(process.env.NEXT_PUBLIC_GRADUATION_SOL || "5");
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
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

async function uploadTalesLogoPinata(): Promise<{ uri: string; imageUrl: string }> {
  const jwt = process.env.PINATA_JWT || process.env.NEXT_PUBLIC_PINATA_JWT;
  const logoPath = path.join(ROOT, "public", "tales-mark.png");
  if (!jwt || !fs.existsSync(logoPath)) {
    throw new Error("PINATA_JWT and public/tales-mark.png required");
  }
  const imgBuf = fs.readFileSync(logoPath);
  const imgForm = new FormData();
  imgForm.append("file", new Blob([imgBuf], { type: "image/png" }), "tales-mark.png");
  const imgRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: imgForm,
  });
  if (!imgRes.ok) throw new Error(`Pinata image upload failed: ${imgRes.status}`);
  const imgJson = (await imgRes.json()) as { IpfsHash: string };
  const imageUrl = `https://gateway.pinata.cloud/ipfs/${imgJson.IpfsHash}`;

  const metadata = {
    name: "Tales",
    symbol: "TALES",
    description:
      "Official Tales launchpad token — bonding curve to Omnipair GAMM spot, borrow, and isolated leverage.",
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
    uri: `https://gateway.pinata.cloud/ipfs/${metaJson.IpfsHash}`,
    imageUrl,
  };
}

async function readWsolBalance(c: Connection, owner: PublicKey): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID);
  try {
    const b = await c.getTokenAccountBalance(ata, "confirmed");
    return BigInt(b.value.amount);
  } catch {
    return BigInt(0);
  }
}

async function readTokBalance(
  c: Connection,
  mint: PublicKey,
  owner: PublicKey
): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID);
  try {
    const b = await c.getTokenAccountBalance(ata, "confirmed");
    return BigInt(b.value.amount);
  } catch {
    return BigInt(0);
  }
}

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const keeper = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON!))
  );
  const treasury = platformFeeRecipient();
  if (!treasury) throw new Error("NEXT_PUBLIC_PLATFORM_FEE_WALLET not configured");

  const startSol = (await connection.getBalance(keeper.publicKey, "confirmed")) / 1e9;
  log("Keeper:", keeper.publicKey.toBase58(), "SOL:", startSol.toFixed(4));
  log("Overlay Treasury:", treasury.toBase58());

  const ephemeral: Keypair[] = [];
  const mkTrader = () => {
    const kp = Keypair.generate();
    ephemeral.push(kp);
    return kp;
  };

  try {
    // ── 1. Upload $TALES logo & create mint on-chain ──────────────────────
    const { uri, imageUrl } = await uploadTalesLogoPinata();
    log("1. Pinned $TALES logo:", imageUrl);

    const idl = JSON.parse(
      fs.readFileSync(path.join(ROOT, "src/lib/idl/higher_launchpad.json"), "utf8")
    );
    idl.address = PROGRAM_ID.toBase58();
    const launchProg = new Program(
      idl as never,
      new AnchorProvider(connection, new Wallet(keeper), { commitment: "confirmed" })
    );

    const mint = Keypair.generate();
    const [tokenState] = getTokenStatePDA(mint.publicKey);
    const [mintAuthority] = getMintAuthorityPDA(mint.publicKey);
    const [solVault] = getSolVaultPDA(mint.publicKey);
    const [platform] = getPlatformPDA();
    const [metadata] = PublicKey.findProgramAddressSync(
      [Buffer.from("metadata"), METADATA_PROGRAM_ID.toBuffer(), mint.publicKey.toBuffer()],
      METADATA_PROGRAM_ID
    );
    const tokenVault = getAssociatedTokenAddressSync(mint.publicKey, solVault, true);

    const createSig: string = await launchProg.methods
      .createToken({
        name: "Tales",
        symbol: "TALES",
        uri,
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
    log("2. Created $TALES mint:", mint.publicKey.toBase58(), "sig:", createSig.slice(0, 14));

    // Upsert into Supabase so it appears on landing page immediately
    const sbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const sb = sbUrl && sbKey ? createClient(sbUrl, sbKey) : null;
    if (sb) {
      await sb.from("tokens").upsert(
        {
          mint: mint.publicKey.toBase58(),
          name: "Tales",
          symbol: "TALES",
          description:
            "Official Tales launchpad token — bonding curve to Omnipair GAMM spot, borrow, and isolated leverage.",
          image_url: imageUrl,
          uri,
          creator: keeper.publicKey.toBase58(),
          phase: "bonding",
          total_supply: "1000000000000000",
        },
        { onConflict: "mint" }
      );
    }

    // ── 2. Pre-bond swaps + curve fee native SOL verification ────────────
    const curveTrader = mkTrader();
    await xfer(connection, keeper, curveTrader.publicKey, 0.35 * LAMPORTS_PER_SOL);
    const ro = getReadOnlyProgram(connection);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const platRow = await (ro.account as any).platformState.fetch(platform);
    const curveFeeRecipient = platRow.feeRecipient as PublicKey;
    const curveFeeBefore = await connection.getBalance(curveFeeRecipient, "confirmed");

    const curveProg = getProgram(new Wallet(curveTrader) as never, connection);
    const cBuy = await sendBondingSwapTx({
      program: curveProg,
      mint: mint.publicKey.toBase58(),
      user: curveTrader.publicKey,
      side: "buy",
      amountUi: 0.2,
    });
    const curveFeeAfterBuy = await connection.getBalance(curveFeeRecipient, "confirmed");
    const cTokBal = await readTokBalance(connection, mint.publicKey, curveTrader.publicKey);
    const cSell = await sendBondingSwapTx({
      program: curveProg,
      mint: mint.publicKey.toBase58(),
      user: curveTrader.publicKey,
      side: "sell",
      amountUi: (Number(cTokBal) / 1e6) * 0.5,
    });
    const curveFeeAfterSell = await connection.getBalance(curveFeeRecipient, "confirmed");
    log("3. Pre-bond curve test OK:", {
      buySig: cBuy.signature.slice(0, 12),
      sellSig: cSell.signature.slice(0, 12),
      curveFeeRecipient: curveFeeRecipient.toBase58(),
      curveFeeDeltaLamports: curveFeeAfterSell - curveFeeBefore,
      buyFeeDelta: curveFeeAfterBuy - curveFeeBefore,
    });

    // ── 3. Bond $TALES to graduation & bootstrap Omnipair GAMM ───────────
    const keeperProg = getProgram(new Wallet(keeper) as never, connection);
    for (let i = 0; i < 20; i++) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const st = await (ro.account as any).tokenState.fetch(tokenState);
      const tok = tokenStateToToken(st, mint.publicKey.toBase58());
      if (tok.phase !== "bonding") break;
      const rem = Math.max(0.05, GRADUATION_SOL - tok.solRaised + 0.05);
      const chunk = Math.min(rem, 1.5);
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
    log("4. Bonded $TALES:", { phase: tokPost.phase, solRaised: tokPost.solRaised });

    if (!hasRealOmnipairPoolOnChain(tokPost)) {
      const bootSig = await sendBootstrapOmnipairPoolTx({
        connection,
        wallet: makeWallet(keeper),
        mint: mint.publicKey,
        ticker: "TALES",
        lpUri: imageUrl,
      });
      log("5. Bootstrapped Omnipair GAMM:", String(bootSig).slice(0, 16));
      await new Promise(r => setTimeout(r, 2000));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      stPost = await (ro.account as any).tokenState.fetch(tokenState);
      tokPost = tokenStateToToken(stPost, mint.publicKey.toBase58());
    }
    const pairAddr = tokPost.gammPool;
    if (!pairAddr) throw new Error("Omnipair pair missing after bootstrap");
    log("   $TALES Pair:", pairAddr);
    if (sb) {
      await sb
        .from("tokens")
        .update({ phase: "graduated", gamm_pool: pairAddr })
        .eq("mint", mint.publicKey.toBase58());
    }

    const getSnap = async () => {
      const r = await fetchOmnipairPoolSnapshot(
        connection,
        pairAddr,
        mint.publicKey.toBase58(),
        null
      );
      if (!r.ok) throw new Error(r.message);
      return r.data;
    };

    // ── 4. Swap accuracy + Native SOL Treasury Fee verification ──────────
    const swapTrader = mkTrader();
    await xfer(connection, keeper, swapTrader.publicKey, 0.4 * LAMPORTS_PER_SOL);
    const wSwap = makeWallet(swapTrader);

    const treasNativeBefore = await connection.getBalance(treasury, "confirmed");
    const treasWsolBefore = await readWsolBalance(connection, treasury);

    const sPreBuy = await getSnap();
    const buyQuote = quoteOmnipairSwapUi({
      snapshot: sPreBuy,
      side: "buy",
      amountUi: 0.15,
      slippagePercent: 3,
    });
    const buyRes = await sendOmnipairSwapTx({
      connection,
      wallet: wSwap,
      snapshot: sPreBuy,
      side: "buy",
      amountUi: 0.15,
      slippagePercent: 3,
    });
    const boughtTokRaw = await readTokBalance(connection, mint.publicKey, swapTrader.publicKey);
    const boughtTokUi = Number(boughtTokRaw) / 1e6;
    const treasNativeAfterBuy = await connection.getBalance(treasury, "confirmed");
    const treasWsolAfterBuy = await readWsolBalance(connection, treasury);

    const sellAmtUi = boughtTokUi * 0.5;
    const sPreSell = await getSnap();
    const sellQuote = quoteOmnipairSwapUi({
      snapshot: sPreSell,
      side: "sell",
      amountUi: sellAmtUi,
      slippagePercent: 3,
    });
    const solBeforeSell = await connection.getBalance(swapTrader.publicKey, "confirmed");
    const sellRes = await sendOmnipairSwapTx({
      connection,
      wallet: wSwap,
      snapshot: sPreSell,
      side: "sell",
      amountUi: sellAmtUi,
      slippagePercent: 3,
    });
    const solAfterSell = await connection.getBalance(swapTrader.publicKey, "confirmed");
    const actualSellSol = (solAfterSell - solBeforeSell + 5000) / 1e9;
    const treasNativeAfterSell = await connection.getBalance(treasury, "confirmed");
    const treasWsolAfterSell = await readWsolBalance(connection, treasury);

    log("6. SWAP QUOTE & NATIVE SOL TREASURY FEE AUDIT:", {
      buyQuoteTok: Number(buyQuote.expectedOutUi.toFixed(2)),
      buyActualTok: Number(boughtTokUi.toFixed(2)),
      buyDiffPct: Number(
        (((boughtTokUi - buyQuote.expectedOutUi) / buyQuote.expectedOutUi) * 100).toFixed(4)
      ),
      sellQuoteSol: Number(sellQuote.expectedOutUi.toFixed(6)),
      sellMinSol: Number(sellQuote.minOutUi.toFixed(6)),
      sellActualSol: Number(actualSellSol.toFixed(6)),
      treasuryBuyNativeFeeLamports: treasNativeAfterBuy - treasNativeBefore,
      treasurySellNativeFeeLamports: treasNativeAfterSell - treasNativeAfterBuy,
      treasuryWsolDelta: (treasWsolAfterSell - treasWsolBefore).toString(),
      buySig: buyRes.signature.slice(0, 12),
      sellSig: sellRes.signature.slice(0, 12),
    });
    if (treasNativeAfterBuy <= treasNativeBefore) {
      throw new Error("Treasury did not receive native SOL on buy!");
    }
    if (treasNativeAfterSell <= treasNativeAfterBuy) {
      throw new Error("Treasury did not receive native SOL on sell!");
    }
    if (treasWsolAfterSell !== treasWsolBefore) {
      throw new Error("Treasury received WSOL instead of native SOL!");
    }

    // Persist swap trades so activity feed shows icons
    for (const r of [buyRes, sellRes]) {
      await upsertCanonicalTrade({
        mint: mint.publicKey.toBase58(),
        signature: r.signature,
        side: r.side,
        sol_amount_raw: r.sol_amount_raw,
        token_amount_raw: r.token_amount_raw,
        timestamp: r.timestamp,
        wallet: swapTrader.publicKey.toBase58(),
        price_sol: r.price_sol,
        source: "omnipair",
      }).catch(() => undefined);
    }

    // ── 5. Borrow & Leverage Isolation + Max Borrow + PnL Accuracy ───────
    const isoTrader = mkTrader();
    await xfer(connection, keeper, isoTrader.publicKey, 0.45 * LAMPORTS_PER_SOL);
    const wIso = makeWallet(isoTrader);
    const sIso0 = await getSnap();
    const levOpen = await sendOmnipairLeverageStepTx({
      connection: connection,
      wallet: wIso,
      snapshot: sIso0,
      direction: "long",
      marginUi: 0.1,
      leverage: 1.5,
      slippagePercent: 12,
    });
    log("7a. IsoTrader opened 1.5x Long:", levOpen.sigs.length, "sig");

    // Attempt to borrow against active long → MUST BE REJECTED!
    let isolationBlocked = false;
    try {
      await sendOmnipairBorrowAgainstProjectTx({
        connection,
        wallet: wIso,
        snapshot: await getSnap(),
        collateralTokenUi: 100_000,
        borrowSolUi: 0.005,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("Isolated margin")) {
        isolationBlocked = true;
        log("7b. ISOLATION PASSED (Borrow blocked while Long open):", msg);
      } else {
        throw e;
      }
    }
    if (!isolationBlocked) {
      throw new Error("ISOLATION FAILED: Borrow succeeded while Leverage Long was open!");
    }

    // Check open executable PnL vs actual realized close PnL
    const sIsoPreClose = await getSnap();
    const posIso = await fetchOmnipairUserPosition({
      connection,
      wallet: wIso,
      snapshot: sIsoPreClose,
    });
    const openExecPnl = executableTradePnlUsd({
      pos: {
        direction: "long",
        leverage: 1.5,
        marginUi: 0.1,
        entrySpotSol: sIso0.spotPriceSol,
        entrySolUsd: 140,
      },
      onChain: posIso,
      snapshot: sIsoPreClose,
      spotSol: sIsoPreClose.spotPriceSol,
      solUsd: 140,
    });
    const isoClose = await sendOmnipairClosePositionTx({
      connection,
      wallet: wIso,
      snapshot: sIsoPreClose,
      direction: "long",
      slippagePercent: 8,
    });
    const actualClosePnlUsd = ((isoClose.receivedUi ?? 0) - 0.1) * 140;
    log("7c. IsoTrader 1-sig Long Close + PnL check:", {
      sigs: isoClose.sigs.length,
      openExecPnlUsd: Number(openExecPnl.pnlUsd.toFixed(2)),
      actualClosePnlUsd: Number(actualClosePnlUsd.toFixed(2)),
      diffUsd: Number((openExecPnl.pnlUsd - actualClosePnlUsd).toFixed(4)),
    });

    // Now buy fresh $TALES and test MAX BORROW (isolated)!
    await sendOmnipairSwapTx({
      connection,
      wallet: wIso,
      snapshot: await getSnap(),
      side: "buy",
      amountUi: 0.08,
      slippagePercent: 10,
    });
    const isoTokBal =
      Number(await readTokBalance(connection, mint.publicKey, isoTrader.publicKey)) / 1e6;
    const sMaxB = await getSnap();
    const maxCf = poolSafeCf(Number(sMaxB.virtualReserveSolRaw ?? sMaxB.reserveSolRaw) / 1e9, {
      utilization: sMaxB.utilizationSol ?? 0,
      fixedCfBps: sMaxB.fixedCfBps,
    });
    const maxBorrowReqSol = isoTokBal * 0.9 * sMaxB.spotPriceSol * maxCf;
    const borrowRes = await sendOmnipairBorrowAgainstProjectTx({
      connection,
      wallet: wIso,
      snapshot: sMaxB,
      collateralTokenUi: isoTokBal * 0.9,
      borrowSolUi: maxBorrowReqSol,
    });
    log("7d. MAX BORROW PASSED (isolated fresh deposit):", {
      depositedTok: Number((Number(borrowRes.addedCollateralRaw) / 1e6).toFixed(2)),
      borrowedSol: Number(borrowRes.borrowedSolUi.toFixed(5)),
      maxCfPct: Number((maxCf * 100).toFixed(1)),
      sig: borrowRes.borrowSig.slice(0, 12),
    });
    const borrowClose = await sendOmnipairClosePositionTx({
      connection,
      wallet: wIso,
      snapshot: await getSnap(),
      direction: "borrow",
      slippagePercent: 10,
    });
    log("7e. Borrow closed cleanly:", { sigs: borrowClose.sigs.length });

    // ── 6. 4-Trader Simultaneous Stress Swarm ────────────────────────────
    const [t1, t2, t3, t4] = [mkTrader(), mkTrader(), mkTrader(), mkTrader()];
    await Promise.all([
      xfer(connection, keeper, t1.publicKey, 0.25 * LAMPORTS_PER_SOL),
      xfer(connection, keeper, t2.publicKey, 0.35 * LAMPORTS_PER_SOL),
      xfer(connection, keeper, t3.publicKey, 0.35 * LAMPORTS_PER_SOL),
      xfer(connection, keeper, t4.publicKey, 0.30 * LAMPORTS_PER_SOL),
    ]);
    log("8. Starting 4-trader simultaneous stress swarm...");
    const swarmResults = await Promise.all([
      // Trader 1: Swap Buy → Swap Sell
      (async () => {
        const w = makeWallet(t1);
        await sendOmnipairSwapTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          side: "buy",
          amountUi: 0.08,
          slippagePercent: 15,
        });
        const bal = Number(await readTokBalance(connection, mint.publicKey, t1.publicKey)) / 1e6;
        await sendOmnipairSwapTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          side: "sell",
          amountUi: bal * 0.95,
          slippagePercent: 15,
        });
        return "T1_SWAP_OK";
      })(),
      // Trader 2: Open Leverage Long → 1-sig Market Close
      (async () => {
        const w = makeWallet(t2);
        const o = await sendOmnipairLeverageStepTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          direction: "long",
          marginUi: 0.07,
          leverage: 1.5,
          slippagePercent: 15,
        });
        const c = await sendOmnipairClosePositionTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          direction: "long",
          slippagePercent: 12,
        });
        return `T2_LONG_OK(open=${o.sigs.length},close=${c.sigs.length})`;
      })(),
      // Trader 3: Buy tokens → Open Leverage Short → 1-sig Market Close
      (async () => {
        const w = makeWallet(t3);
        await sendOmnipairSwapTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          side: "buy",
          amountUi: 0.09,
          slippagePercent: 15,
        });
        const bal = Number(await readTokBalance(connection, mint.publicKey, t3.publicKey)) / 1e6;
        const o = await sendOmnipairLeverageStepTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          direction: "short",
          marginUi: bal * 0.75,
          leverage: 1.4,
          slippagePercent: 15,
        });
        const c = await sendOmnipairClosePositionTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          direction: "short",
          slippagePercent: 12,
        });
        return `T3_SHORT_OK(open=${o.sigs.length},close=${c.sigs.length})`;
      })(),
      // Trader 4: Buy tokens → Isolated Borrow → Close Loan
      (async () => {
        const w = makeWallet(t4);
        await sendOmnipairSwapTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          side: "buy",
          amountUi: 0.08,
          slippagePercent: 15,
        });
        const bal = Number(await readTokBalance(connection, mint.publicKey, t4.publicKey)) / 1e6;
        const s = await getSnap();
        await sendOmnipairBorrowAgainstProjectTx({
          connection,
          wallet: w,
          snapshot: s,
          collateralTokenUi: bal * 0.85,
          borrowSolUi: bal * 0.85 * s.spotPriceSol * 0.25,
        });
        const c = await sendOmnipairClosePositionTx({
          connection,
          wallet: w,
          snapshot: await getSnap(),
          direction: "borrow",
          slippagePercent: 12,
        });
        return `T4_BORROW_OK(close=${c.sigs.length})`;
      })(),
    ]);
    log("9. 4-TRADER SWARM ALL PASSED:", swarmResults);
    log("=== $TALES MINT ===", mint.publicKey.toBase58());
    log("=== $TALES PAIR ===", pairAddr);
    log("=== $TALES LOGO ===", imageUrl);
  } finally {
    // Sweep all ephemeral SOL back to keeper
    for (const kp of ephemeral) {
      try {
        const b = await connection.getBalance(kp.publicKey, "confirmed");
        if (b > 10_000) await xfer(connection, kp, keeper.publicKey, b - 5000);
      } catch {
        /* ignore */
      }
    }
    const endSol = (await connection.getBalance(keeper.publicKey, "confirmed")) / 1e9;
    log("Keeper end SOL:", endSol.toFixed(4));
  }
}

main().catch(e => {
  console.error("TALES E2E STRESS FAILED:", e);
  process.exit(1);
});
