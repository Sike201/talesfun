/**
 * Long = deposit tokens. Phantom debit must equal deposit (no buyback).
 *   npx tsx scripts/devnet-check-long-debit-unit.ts
 */
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { estimateLongOpenTokenFlows } from "../src/lib/leverageSizePreview";
import type { OmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";

const snapshot = {
  pair: PublicKey.default,
  projectMint: PublicKey.default,
  projectTokenDecimals: 6,
  spotPriceSol: 1e-8,
  reserveSolRaw: "5000000000",
  reserveProjectRaw: "800000000000000",
} as unknown as OmnipairPoolSnapshot;

const collateralUi = 21_077_561;
const lev = 1.8;
const flows = estimateLongOpenTokenFlows({
  snapshot,
  collateralUi,
  leverage: lev,
});

assert.equal(flows.collateralUi, collateralUi);
assert.equal(flows.buybackUi, 0);
assert.equal(flows.netWalletDebitUi, collateralUi);
assert.ok(Math.abs(flows.positionUi - collateralUi * lev) < 1e-6);

console.log(
  JSON.stringify(
    {
      ok: true,
      deposit: flows.collateralUi,
      phantomDebit: flows.netWalletDebitUi,
      position: flows.positionUi,
      match: flows.netWalletDebitUi === flows.collateralUi,
    },
    null,
    2
  )
);
