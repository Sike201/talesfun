/**
 * Continue test-69 proofs on already-graduated market:
 *   mint 92ut93oxD3gFWD8ckCsnSoqcGqD6yhDWZcuHmYExz4uq
 *   market 8NT9iXMeAHF6kZxsgHK7coUzhLt3GpFPqRVYQQ4JRetW
 *
 *   npx tsx --env-file=.env.local scripts/e2e-test69-prove.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { fetchDuskPoolSnapshot } from "../src/lib/duskMarket.ts";
import {
  sendDuskOpenLeverageTx,
  sendDuskCloseLeverageTx,
  sendDuskSwapTx,
  quoteDuskCloseFromPosition,
  DUSK_PROGRAM_ID_STR,
} from "../src/lib/duskMarket.ts";
import { maxLeverageFromBorrowHeadroom } from "../src/lib/leverageSizePreview.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".e2e-tmp/test69-prove.json");

const MINT = new PublicKey(
  process.env.TEST69_MINT || "92ut93oxD3gFWD8ckCsnSoqcGqD6yhDWZcuHmYExz4uq"
);
const MARKET = new PublicKey(
  process.env.TEST69_MARKET || "8NT9iXMeAHF6kZxsgHK7coUzhLt3GpFPqRVYQQ4JRetW"
);
const SRLP = new PublicKey(
  process.env.TEST69_SRLP || "BxZawQM95GfaTTEtpbnCvwtHCWhPfjh8jJXa7FZQQxV"
);
const INCINERATOR = new PublicKey("1nc1nerator11111111111111111111111111111111");
const TRADER_COUNT = Math.max(2, Math.min(4, Number(process.env.TRADER_COUNT || "3")));

process.env.DUSK_PROGRAM_ID =
  process.env.DUSK_PROGRAM_ID ||
  process.env.NEXT_PUBLIC_DUSK_PROGRAM_ID ||
  DUSK_PROGRAM_ID_STR;

function loadPayer() {
  return Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(
        fs.readFileSync(
          path.join(process.env.HOME, ".config/solana/phantom.json"),
          "utf8"
        )
      )
    )
  );
}

function walletOf(kp) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async (tx) => {
      if (typeof tx.sign === "function" && tx.message) {
        tx.sign([kp]);
        return tx;
      }
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async (txs) => {
      for (const tx of txs) {
        if (typeof tx.sign === "function" && tx.message) tx.sign([kp]);
        else tx.partialSign(kp);
      }
      return txs;
    },
  };
}

async function confirm(connection, sig) {
  const start = Date.now();
  while (Date.now() - start < 90_000) {
    const { value } = await connection.getSignatureStatuses([sig], {
      searchTransactionHistory: true,
    });
    const st = value[0];
    if (st?.err) throw new Error(JSON.stringify(st.err));
    if (
      st?.confirmationStatus === "confirmed" ||
      st?.confirmationStatus === "finalized"
    )
      return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`confirm timeout ${sig}`);
}

async function main() {
  const connection = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com",
    "confirmed"
  );
  const payer = loadPayer();
  const wallet = walletOf(payer);
  const report = {
    mint: MINT.toBase58(),
    market: MARKET.toBase58(),
    srlpMint: SRLP.toBase58(),
    tests: {},
    swarm: { ok: 0, fail: 0, actions: [] },
  };

  // --- srLP lock proof ---
  const ownerSrlp = getAssociatedTokenAddressSync(
    SRLP,
    payer.publicKey,
    false,
    TOKEN_2022_PROGRAM_ID
  );
  let ownerAmt = "missing";
  try {
    ownerAmt = (await connection.getTokenAccountBalance(ownerSrlp)).value.amount;
  } catch {
    ownerAmt = "0";
  }
  const incAta = getAssociatedTokenAddressSync(
    SRLP,
    INCINERATOR,
    true,
    TOKEN_2022_PROGRAM_ID
  );
  let incAmt = "0";
  try {
    incAmt = (await connection.getTokenAccountBalance(incAta)).value.amount;
  } catch {
    /* */
  }
  report.srlp = { ownerAmt, incineratorAmt: incAmt, locked: ownerAmt === "0" && BigInt(incAmt) > 0n };
  console.log("srLP", report.srlp);
  if (!report.srlp.locked) {
    throw new Error(`srLP not locked — owner=${ownerAmt} incinerator=${incAmt}`);
  }

  const duskSnap = await fetchDuskPoolSnapshot(
    connection,
    MARKET.toBase58(),
    MINT.toBase58(),
    payer.publicKey
  );
  if (!duskSnap.ok || !duskSnap.data) {
    throw new Error(
      `dusk snapshot failed: ${"message" in duskSnap ? duskSnap.message : "unknown"}`
    );
  }
  let snapshot = duskSnap.data;
  console.log("spot", snapshot.spotPriceSol, "protocol", snapshot.protocol);

  async function refreshSnap(owner = payer.publicKey) {
    const r = await fetchDuskPoolSnapshot(
      connection,
      MARKET.toBase58(),
      MINT.toBase58(),
      owner
    );
    if (!r.ok || !r.data) throw new Error(r.message || "snapshot failed");
    return r.data;
  }

  // --- swap buy/sell unwrap ---
  try {
    const buy = await sendDuskSwapTx({
      connection,
      wallet,
      snapshot,
      side: "buy",
      amountUi: 0.025,
      slippagePercent: 10,
    });
    console.log("buy", buy.signature.slice(0, 20));
    snapshot = await refreshSnap();
    const ata = getAssociatedTokenAddressSync(snapshot.projectMint, payer.publicKey);
    const bal = await connection.getTokenAccountBalance(ata);
    const sellUi =
      Math.max(0, Number(bal.value.amount) - 1) /
      10 ** snapshot.projectTokenDecimals;
    const sell = await sendDuskSwapTx({
      connection,
      wallet,
      snapshot,
      side: "sell",
      amountUi: Math.min(sellUi, sellUi * 0.99),
      slippagePercent: 10,
    });
    console.log("sell", sell.signature.slice(0, 20));
    const { NATIVE_MINT } = await import("@solana/spl-token");
    const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, payer.publicKey);
    const wsolInfo = await connection.getAccountInfo(wsol);
    report.tests.swapUnwrap = {
      ok: !wsolInfo,
      wsolClosed: !wsolInfo,
      buy: buy.signature,
      sell: sell.signature,
    };
    console.log("WSOL closed after sell?", !wsolInfo);
  } catch (e) {
    console.error("swap FAIL", e.message || e);
    report.tests.swapUnwrap = { ok: false, error: String(e.message || e) };
  }

  // --- long near-max + close quote ---
  try {
    snapshot = await refreshSnap();
    const maxLev = maxLeverageFromBorrowHeadroom({
      snapshot,
      marginUi: 0.04,
      protocol: "dusk",
      direction: "long",
    });
    const lev = Math.max(1.15, Math.min(maxLev * 0.9, maxLev || 1.5));
    console.log("long maxLev", maxLev, "using", lev);
    const opened = await sendDuskOpenLeverageTx({
      connection,
      wallet,
      snapshot,
      direction: "long",
      marginUi: 0.04,
      leverage: lev,
      slippagePercent: 10,
    });
    console.log("long open", opened.positionId.slice(0, 12));
    snapshot = await refreshSnap();
    const quote = quoteDuskCloseFromPosition({
      direction: "long",
      leverage: lev,
      marginUi: 0.04,
      entrySpotSol: snapshot.spotPriceSol,
      snapshot,
      slippagePercent: 8,
      solUsd: 150,
    });
    console.log("long quote receive", quote.receiveUi, quote.receiveSymbol, "markMC", quote.markMcapUsd);
    if (!Number.isFinite(quote.receiveUi) || !Number.isFinite(quote.markMcapUsd)) {
      throw new Error("bad quote");
    }
    if (quote.markMcapUsd <= 0) throw new Error("mark MC missing");
    report.tests.longQuote = {
      ok: quote.receiveUi > 0 || quote.debtUi > 0,
      receiveUi: quote.receiveUi,
      markMcapUsd: quote.markMcapUsd,
    };
    const closed = await sendDuskCloseLeverageTx({
      connection,
      wallet,
      snapshot,
      direction: "long",
      positionId: new PublicKey(opened.positionId),
      slippagePercent: 10,
    });
    console.log("long close", closed.signature.slice(0, 20));
    report.tests.longOpenClose = { ok: true, open: opened.sigs[0], close: closed.signature };
  } catch (e) {
    console.error("long FAIL", e.message || e);
    report.tests.longOpenClose = { ok: false, error: String(e.message || e) };
  }

  // --- short + close quote (TOKEN residual) ---
  try {
    snapshot = await refreshSnap();
    await sendDuskSwapTx({
      connection,
      wallet,
      snapshot,
      side: "buy",
      amountUi: 0.05,
      slippagePercent: 10,
    });
    snapshot = await refreshSnap();
    const ata = getAssociatedTokenAddressSync(snapshot.projectMint, payer.publicKey);
    const bal = await connection.getTokenAccountBalance(ata);
    const marginTok =
      (Number(bal.value.amount) * 0.35) / 10 ** snapshot.projectTokenDecimals;
    const opened = await sendDuskOpenLeverageTx({
      connection,
      wallet,
      snapshot,
      direction: "short",
      marginUi: marginTok,
      leverage: 1.4,
      slippagePercent: 10,
    });
    console.log("short open", opened.positionId.slice(0, 12));
    snapshot = await refreshSnap();
    const quote = quoteDuskCloseFromPosition({
      direction: "short",
      leverage: 1.4,
      marginUi: marginTok,
      entrySpotSol: snapshot.spotPriceSol,
      snapshot,
      slippagePercent: 8,
      solUsd: 150,
    });
    console.log("short quote", quote.receiveUi, quote.receiveSymbol);
    if (quote.receiveSymbol !== "TOKEN") throw new Error("short residual should be TOKEN");
    report.tests.shortQuote = {
      ok: true,
      receiveUi: quote.receiveUi,
      receiveSymbol: quote.receiveSymbol,
    };
    const closed = await sendDuskCloseLeverageTx({
      connection,
      wallet,
      snapshot,
      direction: "short",
      positionId: new PublicKey(opened.positionId),
      slippagePercent: 10,
    });
    console.log("short close", closed.signature.slice(0, 20));
    report.tests.shortOpenClose = { ok: true, open: opened.sigs[0], close: closed.signature };
  } catch (e) {
    console.error("short FAIL", e.message || e);
    report.tests.shortOpenClose = { ok: false, error: String(e.message || e) };
  }

  // --- swarm ---
  console.log("swarm", TRADER_COUNT);
  for (let i = 0; i < TRADER_COUNT; i++) {
    const kp = Keypair.generate();
    const fund = Math.floor(0.1 * LAMPORTS_PER_SOL);
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({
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
    const fundSig = await connection.sendRawTransaction(tx.serialize());
    await confirm(connection, fundSig);
    const tw = walletOf(kp);
    try {
      let snap = await refreshSnap(kp.publicKey);
      await sendDuskSwapTx({
        connection,
        wallet: tw,
        snapshot: snap,
        side: "buy",
        amountUi: 0.02,
        slippagePercent: 12,
      });
      snap = await refreshSnap(kp.publicKey);
      const opened = await sendDuskOpenLeverageTx({
        connection,
        wallet: tw,
        snapshot: snap,
        direction: "long",
        marginUi: 0.025,
        leverage: 1.35,
        slippagePercent: 12,
      });
      await sendDuskCloseLeverageTx({
        connection,
        wallet: tw,
        snapshot: await refreshSnap(kp.publicKey),
        direction: "long",
        positionId: new PublicKey(opened.positionId),
        slippagePercent: 12,
      });
      report.swarm.ok += 1;
      report.swarm.actions.push({ i, ok: true });
      console.log("trader", i, "ok");
    } catch (e) {
      report.swarm.fail += 1;
      report.swarm.actions.push({ i, error: String(e.message || e).slice(0, 180) });
      console.error("trader", i, "FAIL", e.message || e);
    }
  }

  // Upsert token into local API / supabase if possible
  try {
    const origin = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
    await fetch(`${origin}/api/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mint: MINT.toBase58(),
        name: "test 69",
        symbol: "T69",
        creator: payer.publicKey.toBase58(),
        phase: "graduated",
        gamm_pool: MARKET.toBase58(),
        image_url:
          "https://gateway.pinata.cloud/ipfs/QmVbQqHBiuNkdgjpVtxnGw4N4CTQU4vicZehTNDc3eAXzD",
        uri: "https://gateway.pinata.cloud/ipfs/QmTa67zW5KvYDKWJbQfzUPFHxRDkGNhjAPsFQdq7Km1bSE",
        total_supply: 1_000_000_000_000_000,
      }),
    });
    await fetch(
      `${origin}/api/tokens/${MINT.toBase58()}/sync-phase`,
      { method: "POST" }
    ).catch(() => {});
  } catch (e) {
    console.warn("api upsert skipped", e.message);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log("wrote", OUT);

  const critical = [
    report.srlp.locked,
    report.tests.swapUnwrap?.ok,
    report.tests.longOpenClose?.ok,
    report.tests.shortOpenClose?.ok,
  ];
  if (critical.some((x) => !x)) {
    console.error("CRITICAL FAILED", critical);
    process.exit(1);
  }
  console.log("ALL CRITICAL PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
