/**
 * Assert long opens never sweep the wallet's existing project-token bag,
 * and that max+max no longer packs failing increase txs into Phantom signAll.
 *
 *   STRESS_PAYER_KEYPAIR=~/.config/solana/phantom.json \
 *     npx tsx --env-file=.env.local scripts/devnet-e2e-long-phantom-safe.ts
 *
 * Env overrides: MINT, PAIR, LIVE=1 (broadcast a small long), MARGIN_UI, LEVERAGE
 */
import fs from "node:fs";
import assert from "node:assert/strict";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import {
  fetchOmnipairUserPosition,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
} from "../src/lib/omnipairLending";
import {
  fillableLeverageFromBorrowLoops,
  impactAwareBorrowCf,
  maxLeverageFromBorrowHeadroom,
} from "../src/lib/leverageSizePreview";
import { scanAndLiquidatePair } from "../src/lib/omnipairLiquidationKeeper";

const MINT =
  process.env.MINT || "2AdbFLw313ew9DKfS4GKfCcAxLcmJod9Y8AkR5LiXior";
const PAIR =
  process.env.PAIR || "HbAJhrSsmPrLxibUo431GwesfQMVZuPJ7c3FNeAeeaeB";
const LIVE = process.env.LIVE === "1";
const MARGIN_UI = Number(process.env.MARGIN_UI || "0.05");
const WANT_LEV = Number(process.env.LEVERAGE || "99");

function loadKp(): Keypair {
  const p =
    process.env.STRESS_PAYER_KEYPAIR ||
    `${process.env.HOME}/.config/solana/phantom.json`;
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8")))
  );
}

function asWallet(kp: Keypair): AnchorWallet {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends { partialSign?: (...s: Keypair[]) => void }>(
      t: T
    ): Promise<T> => {
      t.partialSign?.(kp);
      return t;
    },
    signAllTransactions: async <
      T extends { partialSign?: (...s: Keypair[]) => void },
    >(
      ts: T[]
    ): Promise<T[]> => {
      for (const t of ts) t.partialSign?.(kp);
      return ts;
    },
  } as AnchorWallet;
}

async function readTok(
  connection: Connection,
  mint: PublicKey,
  owner: PublicKey
): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(
    mint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  try {
    const b = await connection.getTokenAccountBalance(ata, "confirmed");
    return BigInt(b.value.amount);
  } catch {
    return BigInt(0);
  }
}

async function main() {
  const rpc =
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");
  const kp = loadKp();
  const wallet = asWallet(kp);
  const mint = new PublicKey(MINT);

  const snapRes = await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null);
  assert.ok(snapRes.ok, snapRes.ok ? "" : snapRes.message);
  const snapshot = snapRes.data;
  const preTok = await readTok(connection, mint, kp.publicKey);
  const preSol = await connection.getBalance(kp.publicKey, "confirmed");
  console.log("wallet", {
    owner: kp.publicKey.toBase58(),
    preTok: preTok.toString(),
    preSolUi: preSol / 1e9,
    spot: snapshot.spotPriceSol,
    protocol: snapshot.protocol,
  });
  assert.ok(preTok > BigInt(1_000_000), "wallet must already hold TESTRUN bag");
  assert.ok(preSol > 80_000_000, "need ≥0.08 SOL");

  const reserveSol =
    Number(snapshot.virtualReserveSolRaw ?? snapshot.reserveSolRaw) / 1e9;
  const cf = impactAwareBorrowCf({
    reserveSol,
    collateralSol: MARGIN_UI,
    utilization: snapshot.utilizationSol,
    fixedCfBps: snapshot.fixedCfBps,
  });
  const oneTxMax = fillableLeverageFromBorrowLoops({
    marginUi: MARGIN_UI,
    cf,
    loops: 1,
    haircut: 0.92,
  });
  const uiMax = maxLeverageFromBorrowHeadroom({
    direction: "long",
    marginUi: MARGIN_UI,
    snapshot,
    protocol: snapshot.protocol ?? "v1",
  });
  console.log("leverage caps", { cf, oneTxMax, uiMax });
  assert.ok(
    uiMax + 1e-6 >= oneTxMax,
    `UI max ${uiMax} was flattened below the one-loop floor ${oneTxMax}`
  );

  const cases: { margin: number; lev: number; label: string }[] = [
    { margin: MARGIN_UI, lev: 1.5, label: "1.5x" },
    { margin: MARGIN_UI, lev: Math.min(2.4, uiMax), label: "2.4x-or-max" },
    {
      margin: MARGIN_UI,
      lev: uiMax,
      label: "ui-max",
    },
    {
      margin: Math.min(0.5, (preSol / 1e9) * 0.7),
      lev: 0,
      label: "half-sol-max",
    },
  ];
  for (const c of cases) {
    const maxL = maxLeverageFromBorrowHeadroom({
      direction: "long",
      marginUi: c.margin,
      snapshot,
      protocol: snapshot.protocol ?? "v1",
    });
    const lev = c.lev > 0 ? Math.min(c.lev, maxL) : maxL;
    console.log(
      `dry-run long ${c.margin} SOL @ ${lev.toFixed(2)}x (${c.label})`
    );
    const dry = await sendOmnipairLeverageStepTx({
      connection,
      wallet,
      snapshot,
      direction: "long",
      marginUi: c.margin,
      leverage: lev,
      dryRun: true,
    });
    assert.ok(dry.preview, `missing preview ${c.label}`);
    assert.equal(
      dry.preview.err,
      null,
      `${c.label}: ${dry.preview.err || ""}`
    );
    console.log(`phantom preview ${c.label}`, {
      tokenDelta: dry.preview.tokenDelta.toString(),
      solDelta: dry.preview.solDelta.toString(),
      debt: dry.debtRaw?.toString(),
      coll: dry.collateralRaw?.toString(),
    });
    assert.ok(
      dry.preview.tokenDelta >= BigInt(-100_000) &&
        dry.preview.tokenDelta <= BigInt(100_000),
      `${c.label}: project ATA moved ${dry.preview.tokenDelta}`
    );
    assert.ok(
      dry.preview.solDelta < BigInt(-1_000_000),
      `${c.label}: expected SOL debit`
    );
  }
  const lev = Math.min(WANT_LEV, uiMax);

  // Liquidation scan (no force unless positions are actually underwater).
  console.log("liquidation scan…");
  const liq = await scanAndLiquidatePair({
    connection,
    keeperWallet: wallet,
    snapshot,
    dryRun: true,
    maxLiquidations: 20,
  });
  const underwater = (liq.healthReports || []).filter(
    (c) => c.liquidatableBySpot
  );
  console.log("liquidation", {
    scanned: liq.scannedPositions,
    activeDebt: liq.activeDebtPositions,
    underwater: underwater.length,
    liquidated: liq.liquidated?.length ?? 0,
    worst: underwater[0]
      ? {
          owner: underwater[0].owner,
          side: underwater[0].side,
          ltv: underwater[0].ltvPct,
          liqLtv: underwater[0].liquidationLtvPct,
          hf: underwater[0].healthFactor,
        }
      : null,
  });
  if (underwater.length === 0) {
    console.log(
      "NOTE: no TESTRUN positions are liquidatable at current spot (50-trader stress did not force liqs)."
    );
  }

  if (!LIVE) {
    console.log("PASS (dry-run). Set LIVE=1 to broadcast a small long + close.");
    return;
  }

  console.log("LIVE open…");
  const opened = await sendOmnipairLeverageStepTx({
    connection,
    wallet,
    snapshot,
    direction: "long",
    marginUi: MARGIN_UI,
    leverage: lev,
  });
  const postTok = await readTok(connection, mint, kp.publicKey);
  const stolen = preTok - postTok;
  console.log("live result", {
    sigs: opened.sigs,
    preTok: preTok.toString(),
    postTok: postTok.toString(),
    stolen: stolen.toString(),
  });
  assert.ok(
    stolen <= BigInt(100_000),
    `LIVE bag drained by ${stolen} raw tokens`
  );

  const pos = await fetchOmnipairUserPosition({
    connection,
    wallet,
    snapshot,
  });
  assert.ok(pos, "expected open position");
  console.log("position", {
    coll0: pos!.collateral0.toString(),
    coll1: pos!.collateral1.toString(),
    debt0: pos!.debt0Raw.toString(),
    debt1: pos!.debt1Raw.toString(),
  });

  console.log("closing…");
  const snap2 = await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null);
  assert.ok(snap2.ok);
  await sendOmnipairClosePositionTx({
    connection,
    wallet,
    snapshot: snap2.data,
  });
  console.log("PASS live long opened without bag sweep and closed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
