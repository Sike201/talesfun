/**
 * Live check: long uses SOL (quote) margin — wallet SOL debit ≈ margin.
 *   npx tsx --env-file=.env.local scripts/devnet-check-long-debit.ts
 */
import fs from "node:fs";
import path from "node:path";
import { Connection } from "@solana/web3.js";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { estimateLongOpenFlows } from "../src/lib/leverageSizePreview";

const ROOT = path.resolve(__dirname, "..");
const meta = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".e2e-tmp/talesfun-test-mint.json"), "utf8")
);
const MARGIN_SOL = Number(process.env.MARGIN_SOL || "0.05");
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

  const flows = estimateLongOpenFlows({
    snapshot: snap.data,
    marginSol: MARGIN_SOL,
    leverage: LEV,
  });

  const ok =
    flows.borrowSol > 0 &&
    flows.netWalletDebitSol === MARGIN_SOL &&
    flows.spendSol > MARGIN_SOL &&
    flows.positionTokenUi > 0;

  console.log(
    JSON.stringify(
      {
        ok,
        depositSol: MARGIN_SOL,
        phantomSolDebit: flows.netWalletDebitSol,
        borrowSol: flows.borrowSol,
        spendSol: flows.spendSol,
        positionTokens: flows.positionTokenUi,
        diagnosis: ok
          ? "PASS: SOL margin === wallet debit; borrow+buy estimated for leveraged long."
          : "FAIL: expected SOL-margin long with borrow at >1x.",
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
