/**
 * Long = SOL (quote) margin. Phantom SOL debit ≈ margin; tokens are collateral only.
 *   npx tsx scripts/devnet-check-long-debit-unit.ts
 */
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { estimateLongOpenFlows } from "../src/lib/leverageSizePreview";
import type { OmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";

const snapshot = {
  pair: PublicKey.default,
  projectMint: PublicKey.default,
  projectTokenDecimals: 6,
  spotPriceSol: 1e-8,
  reserveSolRaw: "5000000000",
  reserveProjectRaw: "800000000000000",
} as unknown as OmnipairPoolSnapshot;

const marginSol = 0.2;
const lev = 1.8;
const flows = estimateLongOpenFlows({
  snapshot,
  marginSol,
  leverage: lev,
});

assert.equal(flows.marginSol, marginSol);
assert.equal(flows.netWalletDebitSol, marginSol);
assert.ok(flows.borrowSol > 0);
assert.ok(flows.spendSol > marginSol);
assert.ok(flows.positionTokenUi > 0);

console.log(
  JSON.stringify(
    {
      ok: true,
      depositSol: flows.marginSol,
      phantomSolDebit: flows.netWalletDebitSol,
      borrowSol: flows.borrowSol,
      positionTokens: flows.positionTokenUi,
      match: flows.netWalletDebitSol === flows.marginSol,
    },
    null,
    2
  )
);
