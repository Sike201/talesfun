/**
 * Offline unit check: Phantom net ≈ collateral − buyback for the screenshot case.
 *   npx tsx scripts/devnet-check-long-debit-unit.ts
 */
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { estimateLongOpenTokenFlows } from "../src/lib/leverageSizePreview";
import type { OmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";

// Snapshot shape sufficient for estimator (numbers from live diagnostic run).
const snapshot = {
  pair: PublicKey.default,
  projectMint: PublicKey.default,
  projectTokenDecimals: 6,
  spotPriceSol: 7.228e-9, // back-solved; estimator uses reserves for buy quote
  reserveSolRaw: "5000000000", // 5 SOL
  reserveProjectRaw: "800000000000000", // 800M tokens @ 6 dec
} as unknown as OmnipairPoolSnapshot;

const collateralUi = 21_077_561;
const lev = 1.8;
const flows = estimateLongOpenTokenFlows({
  snapshot,
  collateralUi,
  leverage: lev,
});

assert.ok(flows.collateralUi === collateralUi);
assert.ok(flows.buybackUi > 0, "expected buyback");
assert.ok(
  Math.abs(flows.netWalletDebitUi - (collateralUi - flows.buybackUi)) < 1e-6
);
assert.ok(
  flows.netWalletDebitUi < collateralUi,
  "Phantom net must be less than gross collateral"
);
assert.ok(
  Math.abs(flows.positionUi - collateralUi * lev) < 1e-3,
  "position = collateral × lev"
);

// Live-regression band from screenshot (~14.54M net on ~21.08M coll).
const live = estimateLongOpenTokenFlows({
  snapshot: {
    ...snapshot,
    spotPriceSol: 0.000000007595, // ~ from diagnostic
    reserveSolRaw: "3730000000",
    reserveProjectRaw: "490000000000000",
  } as unknown as OmnipairPoolSnapshot,
  collateralUi,
  leverage: lev,
});

console.log(
  JSON.stringify(
    {
      unit: {
        collateralUi: flows.collateralUi,
        buybackUi: flows.buybackUi,
        netWalletDebitUi: flows.netWalletDebitUi,
        positionUi: flows.positionUi,
      },
      liveish: live,
      ok: true,
    },
    null,
    2
  )
);
