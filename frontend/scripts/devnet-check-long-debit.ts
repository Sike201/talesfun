/**
 * Live check: long deposit preview equals Phantom-style debit (no buyback).
 *   npx tsx --env-file=.env.local scripts/devnet-check-long-debit.ts
 */
import fs from "node:fs";
import path from "node:path";
import { Connection } from "@solana/web3.js";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { estimateLongOpenTokenFlows } from "../src/lib/leverageSizePreview";

const ROOT = path.resolve(__dirname, "..");
const meta = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".e2e-tmp/talesfun-test-mint.json"), "utf8")
);
const MARGIN_UI = Number(process.env.MARGIN_UI || "21077561");
const LEV = Number(process.env.LEV || "1.8");

async function main() {
  const conn = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL!,
    "confirmed"
  );
  const snap = await fetchOmnipairPoolSnapshot(
    conn,
    meta.gammPool,
    meta.mint,
    null
  );
  if (!snap.ok) throw new Error(snap.message);

  const flows = estimateLongOpenTokenFlows({
    snapshot: snap.data,
    collateralUi: MARGIN_UI,
    leverage: LEV,
  });

  const ok =
    flows.buybackUi === 0 &&
    flows.netWalletDebitUi === MARGIN_UI &&
    Math.abs(flows.positionUi - MARGIN_UI * LEV) < 1e-3;

  console.log(
    JSON.stringify(
      {
        ok,
        deposit: MARGIN_UI,
        phantomDebit: flows.netWalletDebitUi,
        buyback: flows.buybackUi,
        position: flows.positionUi,
        diagnosis: ok
          ? "PASS: deposit === Phantom debit (simple long, no buyback)."
          : "FAIL: preview still implies buyback or mismatched position.",
      },
      null,
      2
    )
  );
  process.exit(ok ? 0 : 2);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
