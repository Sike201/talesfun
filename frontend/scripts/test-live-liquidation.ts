/**
 * LIVE DEVNET LIQUIDATION TEST wrapper.
 *
 * Prefer `scripts/prove-live-liquidation.ts` — that script:
 *   - bootstraps a short-halfLife Omnipair pair (1 min) so EMA can catch in minutes
 *   - opens a Borrow, dumps with sell-only pressure, runs the Tales keeper
 *   - persists every swap via upsertCanonicalTrade so Activity shows the trades
 *
 * This file keeps a $TALES-oriented path for manual follow-ups; production $TALES
 * uses halfLife=1h so same-session liquidations usually won't fire on EMA.
 *
 *   npx tsx --env-file=.env.local scripts/prove-live-liquidation.ts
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
