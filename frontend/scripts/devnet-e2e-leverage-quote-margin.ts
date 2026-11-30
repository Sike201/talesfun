/**
 * Quote-margin leverage open/close consistency (no browser).
 * Uses EXC keypair (~/.config/solana/phantom.json) against a graduated mint.
 *
 *   npx tsx --env-file=.env.local scripts/devnet-e2e-leverage-quote-margin.ts
 */
import fs from "node:fs";
import path from "node:path";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import {
  sendOmnipairLeverageStepTx,
  sendOmnipairClosePositionTx,
  fetchOmnipairUserPosition,
} from "../src/lib/omnipairLending";
import { estimateLongOpenFlows } from "../src/lib/leverageSizePreview";
import {
  getReadOnlyProgram,
  getTokenStatePDA,
  tokenStateToToken,
} from "../src/lib/program";
import { marketCapUsdFromSpot } from "../src/lib/marketStats";
import { FIXED_SUPPLY } from "../src/types";

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".e2e-tmp/leverage-quote-margin-report.json");
const MINT =
  process.env.MINT || "vgACbDyQWY6hK3rK2WDxfc2PbGNnTTKvKAjwgsS11Ez";
const MARGIN_SOL = Number(process.env.MARGIN_SOL || "0.025");
const LEV = Number(process.env.LEV || "1.5");

function loadExc(): Keypair {
  const secret = JSON.parse(
    fs.readFileSync(
      path.join(process.env.HOME!, ".config/solana/phantom.json"),
      "utf8"
    )
  );
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

function walletFromKp(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction>(tx: T) => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async <T extends Transaction>(txs: T[]) => {
      txs.forEach(t => t.partialSign(kp));
      return txs;
    },
  };
}

async function bal(connection: Connection, kp: Keypair, mint: PublicKey) {
  const sol = (await connection.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  let token = 0;
  try {
    const ata = getAssociatedTokenAddressSync(
      mint,
      kp.publicKey,
      false,
      TOKEN_PROGRAM_ID
    );
    const b = await connection.getTokenAccountBalance(ata);
    token = Number(b.value.uiAmountString ?? "0");
  } catch {
    token = 0;
  }
  return { sol, token };
}

async function main() {
  const kp = loadExc();
  const connection = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL!,
    "confirmed"
  );
  const wallet = walletFromKp(kp);
  const mint = new PublicKey(MINT);

  const program = getReadOnlyProgram(connection);
  const [pda] = getTokenStatePDA(mint);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await (program.account as any).tokenState.fetch(pda);
  const token = tokenStateToToken(state, MINT);
  if (!token.gammPool) throw new Error("no gamm pool");

  const snap = await fetchOmnipairPoolSnapshot(
    connection,
    token.gammPool,
    MINT,
    kp.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);

  const supply = await connection.getTokenSupply(mint);
  const mintUi = supply.value.uiAmount ?? 0;
  const spot = snap.data.spotPriceSol;
  const usd = 140;
  const mcapCirculating = marketCapUsdFromSpot({
    spotSol: spot,
    totalSupply: mintUi,
    solUsd: usd,
  });
  const mcapIf1B = marketCapUsdFromSpot({
    spotSol: spot,
    totalSupply: FIXED_SUPPLY,
    solUsd: usd,
  });

  const preview = estimateLongOpenFlows({
    snapshot: snap.data,
    marginSol: MARGIN_SOL,
    leverage: LEV,
  });

  const report: Record<string, unknown> = {
    mint: MINT,
    wallet: kp.publicKey.toBase58(),
    spot,
    mcap: {
      mintSupplyUi: mintUi,
      fixedSupply: FIXED_SUPPLY,
      circulatingUsd: mcapCirculating,
      ifForced1bUsd: mcapIf1B,
      ratio: mcapIf1B / Math.max(mcapCirculating, 1e-9),
    },
    preview,
    checks: [] as { id: string; ok: boolean; detail?: string }[],
    bugs: [] as string[],
  };

  // Close any existing position first (retry — leftover coll skews receipt checks)
  for (let i = 0; i < 3; i++) {
    const existing = await fetchOmnipairUserPosition({
      connection,
      wallet,
      snapshot: snap.data,
    });
    if (!existing) break;
    const has =
      existing.collateral0 > BigInt(0) ||
      existing.collateral1 > BigInt(0) ||
      existing.debt0Raw > BigInt(0) ||
      existing.debt1Raw > BigInt(0);
    if (!has) break;
    console.log(`closing preexisting position (attempt ${i + 1})…`);
    try {
      await sendOmnipairClosePositionTx({
        connection,
        wallet,
        snapshot: snap.data,
      });
    } catch (e) {
      report.precloseError = e instanceof Error ? e.message : String(e);
      break;
    }
  }

  const before = await bal(connection, kp, mint);
  report.before = before;

  console.log("opening long…", { MARGIN_SOL, LEV });
  let openSigs: string[] = [];
  try {
    const opened = await sendOmnipairLeverageStepTx({
      connection,
      wallet,
      snapshot: snap.data,
      direction: "long",
      marginUi: MARGIN_SOL,
      leverage: LEV,
      slippagePercent: 12,
    });
    openSigs = opened.sigs;
  } catch (e) {
    report.openError = e instanceof Error ? e.message : String(e);
    report.openStack = e instanceof Error ? e.stack : undefined;
    report.bugs.push(`open failed: ${report.openError}`);
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    process.exit(2);
  }

  const afterOpen = await bal(connection, kp, mint);
  const solSpent = before.sol - afterOpen.sol;
  const tokDelta = afterOpen.token - before.token;
  report.afterOpen = afterOpen;
  report.open = {
    sigs: openSigs,
    solSpent,
    tokDelta,
  };

  const openOk =
    solSpent > MARGIN_SOL * 0.7 && solSpent < MARGIN_SOL + 0.04;
  (report.checks as { id: string; ok: boolean; detail?: string }[]).push({
    id: "open_sol_debit_≈_margin",
    ok: openOk,
    detail: `margin=${MARGIN_SOL} spent=${solSpent.toFixed(6)} tokΔ=${tokDelta}`,
  });
  if (!openOk) {
    report.bugs.push(
      `SOL debit ${solSpent.toFixed(6)} not near margin ${MARGIN_SOL}`
    );
  }
  if (tokDelta < -1_000 && solSpent < MARGIN_SOL * 0.3) {
    report.bugs.push("looks like token-margin long (old model)");
    (report.checks as { id: string; ok: boolean }[]).push({
      id: "not_token_margin",
      ok: false,
    });
  } else {
    (report.checks as { id: string; ok: boolean }[]).push({
      id: "not_token_margin",
      ok: true,
    });
  }

  const pos = await fetchOmnipairUserPosition({
    connection,
    wallet,
    snapshot: snap.data,
  });
  report.position = pos
    ? {
        coll0: pos.collateral0.toString(),
        coll1: pos.collateral1.toString(),
        debt0: pos.debt0Raw.toString(),
        debt1: pos.debt1Raw.toString(),
      }
    : null;

  console.log("closing…");
  const beforeClose = await bal(connection, kp, mint);
  let closeResult: Awaited<ReturnType<typeof sendOmnipairClosePositionTx>> | null =
    null;
  try {
    closeResult = await sendOmnipairClosePositionTx({
      connection,
      wallet,
      snapshot: snap.data,
      direction: "long",
    });
  } catch (e) {
    report.closeError = e instanceof Error ? e.message : String(e);
    report.bugs.push(`close failed: ${report.closeError}`);
  }

  const afterClose = await bal(connection, kp, mint);
  const closeCredit = afterClose.sol - beforeClose.sol;
  report.afterClose = afterClose;
  report.close = {
    result: closeResult,
    solCredit: closeCredit,
    tokDelta: afterClose.token - beforeClose.token,
  };

  // Receipt estimate can drift; wallet SOL credit is the ground truth Phantom shows.
  (report.checks as { id: string; ok: boolean; detail?: string }[]).push({
    id: "close_returns_sol",
    ok: closeCredit > 0.001,
    detail: `walletSolΔ=${closeCredit.toFixed(6)} estimate=${closeResult?.receivedUi ?? "n/a"}`,
  });
  if (!(closeCredit > 0.001)) {
    report.bugs.push(`close did not credit SOL (Δ=${closeCredit})`);
  }

  const roundTrip = afterClose.sol - before.sol;
  // Allow modest loss to fees/slippage; large gains usually mean leftover pre-existing coll.
  (report.checks as { id: string; ok: boolean; detail?: string }[]).push({
    id: "round_trip_bounded",
    ok: roundTrip > -(MARGIN_SOL + 0.05) && roundTrip < MARGIN_SOL + 0.05,
    detail: `roundTripSol=${roundTrip.toFixed(6)}`,
  });

  (report.checks as { id: string; ok: boolean; detail?: string }[]).push({
    id: "mcap_headline_is_launch_fdv",
    ok: mintUi > 0 && mintUi < FIXED_SUPPLY * 0.95 && mcapIf1B > mcapCirculating,
    detail: `fdv $${mcapIf1B.toFixed(0)} (1B); circulating-only would be $${mcapCirculating.toFixed(0)} (mint ${mintUi.toFixed(0)})`,
  });

  report.ok =
    (report.bugs as string[]).length === 0 &&
    (report.checks as { ok: boolean }[]).every(c => c.ok);

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 2);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
