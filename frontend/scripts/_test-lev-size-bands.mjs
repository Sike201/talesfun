/**
 * Print fillable max lev across deposit sizes (V2 size-band behavior).
 *   npx tsx --env-file=.env.local scripts/_test-lev-size-bands.mjs
 */
import { Connection } from "@solana/web3.js";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  maxLeverageFromBorrowHeadroom,
  estimateLongOpenFlows,
} from "../src/lib/leverageSizePreview.ts";
import {
  poolMaxLeverage,
  leverageReferenceDepthSol,
  clampLeverage,
} from "../src/lib/poolMaxLeverage.ts";

const PAIR = "AD9vQgBtGzQmRwjEcTtvAVHsUoqgAwnCi5pGZ4xaJ8zv";
const MINT = "5NY8fTbpfHYhfbxxtyAERd24K5CwUfCeyt2MNTVhxKpN";

const connection = new Connection(
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com",
  "confirmed"
);
const snapRes = await fetchOmnipairPoolSnapshot(connection, PAIR, MINT, null);
if (!snapRes.ok) throw new Error(snapRes.message);
const snap = snapRes.data;
const reserveSol =
  Number(snap.virtualReserveSolRaw ?? snap.reserveSolRaw) / 1e9;
const cashReserveSol =
  Number(snap.cashReserveSolRaw ?? snap.reserveSolRaw) / 1e9;
console.log({
  protocol: snap.protocol,
  reserveSol: +reserveSol.toFixed(3),
  cashReserveSol: +cashReserveSol.toFixed(3),
  util: snap.utilizationSol,
});

for (const m of [0.001, 0.01, 0.05, 0.1, 0.5, 1.0, 2.0]) {
  const liq = maxLeverageFromBorrowHeadroom({
    direction: "long",
    marginUi: m,
    snapshot: snap,
    protocol: "v1",
  });
  const L = leverageReferenceDepthSol({
    reserveSol,
    cashReserveSol,
    utilization: snap.utilizationSol ?? 0,
  });
  // Docs: solve IM(c≈m·L), not IM(m).
  const band = poolMaxLeverage(reserveSol, {
    marginSol: m,
    referenceDepthSol: L,
    cashReserveSol,
    utilization: snap.utilizationSol ?? 0,
  });
  const maxLev = clampLeverage(liq, liq);
  const flows = estimateLongOpenFlows({
    snapshot: snap,
    marginSol: m,
    leverage: maxLev,
  });
  console.log({
    depositSol: m,
    sizeBand: +band.toFixed(1),
    cashCfFit: +liq.toFixed(1),
    sliderMax: +maxLev.toFixed(1),
    previewEff: +flows.effectiveLeverage.toFixed(2),
    longTokens: Math.round(flows.positionTokenUi),
  });
}
