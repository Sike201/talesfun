/**
 * Prove overnight: isolated borrow ↔ leverage, accurate equity PnL, borrow close.
 *
 *   npx tsx --env-file=.env.local scripts/prove-isolation-pnl.mjs
 */
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "node:url";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  sendDuskOpenLeverageTx,
  sendDuskCloseLeverageTx,
  sendDuskBorrowTx,
  sendDuskBorrowAgainstSolTx,
  sendDuskCloseBorrowTx,
} from "../src/lib/duskMarket.ts";
import { maxLeverageFromBorrowHeadroom } from "../src/lib/leverageSizePreview.ts";
import { markPositionValueUsd } from "../src/lib/openPositions.ts";
import { tradePnlUsd } from "../src/lib/positionMetrics.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, "../.e2e-tmp/isolation-pnl-proof.json");
const MARKET =
  process.env.REUSE_MARKET ||
  "2xbVr3QrJyXsWewGEKD6R6dJnkGNXgXvHzHy1fK5aXz7";
const MINT =
  process.env.REUSE_MINT || "8GqC3VsW5prEhqfKBCspN546ALoVERhGmMYJHnZkZESk";

function walletFrom(kp) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async tx => {
      if (typeof tx.sign === "function" && !tx.partialSign) tx.sign([kp]);
      else tx.partialSign(kp);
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

async function main() {
  const secret = JSON.parse(
    fs.readFileSync(process.env.HOME + "/.config/solana/phantom.json", "utf8")
  );
  const kp = Keypair.fromSecretKey(Uint8Array.from(secret));
  const connection = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL,
    "confirmed"
  );
  const wallet = walletFrom(kp);
  const report = {
    startedAt: new Date().toISOString(),
    market: MARKET,
    mint: MINT,
    checks: [],
    bugs: [],
  };

  // --- PnL unit: equity not notional ---
  const sample = {
    direction: "long",
    leverage: 5,
    marginUi: 1,
    entrySpotSol: 0.01,
    entrySolUsd: 100,
  };
  const flat = markPositionValueUsd(sample, 0.01);
  const up = markPositionValueUsd(sample, 0.011); // +10% spot
  const pnl = tradePnlUsd(sample, 0.011);
  const equityOk =
    Math.abs(flat.entryUsd - 100) < 1e-6 &&
    Math.abs(flat.markUsd - 100) < 1e-6 &&
    Math.abs(up.markUsd - 150) < 1e-6 && // 1 + 5*0.1 = 1.5 → $150
    Math.abs(pnl.pnlUsd - 50) < 1e-6;
  report.checks.push({
    id: "pnl_equity_not_notional",
    ok: equityOk,
    detail: { flat, up, pnl },
  });
  if (!equityOk) report.bugs.push("PnL still notional-inflated");

  let snap = await fetchOmnipairPoolSnapshot(
    connection,
    MARKET,
    MINT,
    kp.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);
  if (snap.data.protocol !== "dusk") {
    report.bugs.push(`protocol=${snap.data.protocol}`);
  }
  report.checks.push({
    id: "snapshot_dusk",
    ok: snap.data.protocol === "dusk",
  });

  const tiny = 0.008;
  const fat = 0.05;
  const tinyMax = maxLeverageFromBorrowHeadroom({
    direction: "long",
    marginUi: tiny,
    snapshot: snap.data,
    protocol: "dusk",
  });
  const fatMax = maxLeverageFromBorrowHeadroom({
    direction: "long",
    marginUi: fat,
    snapshot: snap.data,
    protocol: "dusk",
  });
  report.checks.push({
    id: "slider_variable_max",
    ok: tinyMax > fatMax,
    detail: { tinyMax, fatMax },
  });
  if (!(tinyMax > fatMax)) {
    report.bugs.push(`tinyMax ${tinyMax} ! > fatMax ${fatMax}`);
  }

  // Open borrow first. Prefer token→SOL; if quote daily budget is drained,
  // fall back to SOL→token (base-side daily bucket) so isolation still proves.
  const ata = getAssociatedTokenAddressSync(
    new PublicKey(MINT),
    kp.publicKey,
    false,
    TOKEN_PROGRAM_ID
  );
  const bal = await connection.getTokenAccountBalance(ata);
  const collTok = Math.min(
    100_000,
    Number(bal.value.uiAmountString || "0") * 0.01
  );
  let borrowPosId = null;
  let borrowMode = "token_collateral";
  try {
    const b = await sendDuskBorrowTx({
      connection,
      wallet,
      snapshot: snap.data,
      collateralTokenUi: Math.max(50_000, collTok),
      borrowSolUi: 0.002,
    });
    borrowPosId = b.positionId;
    report.checks.push({
      id: "open_borrow",
      ok: true,
      mode: borrowMode,
      positionId: borrowPosId,
      sig: b.signature,
    });
  } catch (e) {
    const code = e.message?.match(/Error Code: \w+/)?.[0] || "";
    if (code === "Error Code: DailyLimitExceeded" || code === "Error Code: InsufficientMarketHealth") {
      try {
        borrowMode = "sol_collateral";
        const spot = Math.max(snap.data.spotPriceSol, 1e-12);
        // Tiny SOL collateral → borrow a few tokens (well under base daily budget).
        const collSol = 0.015;
        const borrowTok = Math.min(50_000, (collSol * 0.5) / spot);
        const b = await sendDuskBorrowAgainstSolTx({
          connection,
          wallet,
          snapshot: snap.data,
          collateralSolUi: collSol,
          borrowTokenUi: Math.max(1, borrowTok),
        });
        borrowPosId = b.positionId;
        report.checks.push({
          id: "open_borrow",
          ok: true,
          mode: borrowMode,
          positionId: borrowPosId,
          sig: b.signature,
          fallbackFrom: code,
        });
      } catch (e2) {
        report.checks.push({
          id: "open_borrow",
          ok: false,
          err:
            e2.message?.match(/Error Code: \w+/)?.[0] ||
            e2.message?.slice(0, 120),
          prior: code,
        });
        report.bugs.push(`borrow open: ${e2.message?.slice(0, 160)}`);
      }
    } else {
      report.checks.push({
        id: "open_borrow",
        ok: false,
        err: code || e.message?.slice(0, 120),
      });
      report.bugs.push(`borrow open: ${e.message?.slice(0, 160)}`);
    }
  }

  // Open leverage while borrow is open — must succeed independently
  snap = await fetchOmnipairPoolSnapshot(connection, MARKET, MINT, kp.publicKey);
  let levPosId = null;
  try {
    const lev = Math.max(1.2, Math.min(tinyMax, 3));
    const r = await sendDuskOpenLeverageTx({
      connection,
      wallet,
      snapshot: snap.data,
      direction: "long",
      marginUi: tiny,
      leverage: lev,
      slippagePercent: 30,
    });
    levPosId = r.positionId;
    report.checks.push({
      id: "open_leverage_with_borrow_open",
      ok: true,
      lev,
      positionId: levPosId,
      sig: r.sigs[0],
    });
  } catch (e) {
    report.checks.push({
      id: "open_leverage_with_borrow_open",
      ok: false,
      err: e.message?.match(/Error Code: \w+/)?.[0] || e.message?.slice(0, 120),
    });
    report.bugs.push(`leverage with borrow: ${e.message?.slice(0, 160)}`);
  }

  // Close borrow while leverage still open
  if (borrowPosId) {
    try {
      const c = await sendDuskCloseBorrowTx({
        connection,
        wallet,
        snapshot: snap.data,
        positionId: new PublicKey(borrowPosId),
      });
      report.checks.push({
        id: "close_borrow_while_leverage_open",
        ok: true,
        sig: c.signature,
        leverageStillOpen: !!levPosId,
      });
    } catch (e) {
      report.checks.push({
        id: "close_borrow_while_leverage_open",
        ok: false,
        err: e.message?.match(/Error Code: \w+/)?.[0] || e.message?.slice(0, 120),
      });
      report.bugs.push(`borrow close: ${e.message?.slice(0, 160)}`);
    }
  }

  // Close leverage
  if (levPosId) {
    try {
      await sendDuskCloseLeverageTx({
        connection,
        wallet,
        snapshot: snap.data,
        direction: "long",
        positionId: new PublicKey(levPosId),
        slippagePercent: 30,
      });
      report.checks.push({ id: "close_leverage", ok: true });
    } catch (e) {
      report.checks.push({
        id: "close_leverage",
        ok: false,
        err: e.message?.match(/Error Code: \w+/)?.[0] || e.message?.slice(0, 80),
      });
    }
  }

  report.finishedAt = new Date().toISOString();
  report.ok = report.checks
    .filter(c =>
      [
        "pnl_equity_not_notional",
        "slider_variable_max",
        "open_borrow",
        "open_leverage_with_borrow_open",
        "close_borrow_while_leverage_open",
      ].includes(c.id)
    )
    .every(c => c.ok);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log("wrote", OUT);
  if (!report.ok) process.exit(2);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
