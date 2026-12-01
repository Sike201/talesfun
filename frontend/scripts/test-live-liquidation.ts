/**
 * LIVE DEVNET LIQUIDATION TEST wrapper → `scripts/prove-live-liquidation.ts`.
 *
 * Bootstraps with Omnipair/Dusk V2 EMA half-life (60s), opens Borrow, dumps,
 * runs the Tales keeper, and persists swaps to Activity.
 *
 *   npx tsx --env-file=.env.local scripts/test-live-liquidation.ts
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const r = spawnSync(
  "npx",
  ["tsx", "--env-file=.env.local", "scripts/prove-live-liquidation.ts"],
  {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  }
);
process.exit(r.status ?? 1);
