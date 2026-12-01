/**
 * LIVE DEVNET LIQUIDATION TEST (full prompt):
 *   1) Fresh 60s-EMA pool + Borrow → dump → liquidate (+ Activity)
 *   2) Short → pump → liquidate (+ Activity)
 *
 *   npx tsx --env-file=.env.local scripts/test-live-liquidation.ts
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");

function run(script: string) {
  const r = spawnSync(
    "npx",
    ["tsx", "--env-file=.env.local", script],
    { cwd: ROOT, stdio: "inherit", env: process.env }
  );
  if ((r.status ?? 1) !== 0) process.exit(r.status ?? 1);
}

run("scripts/prove-live-liquidation.ts");
run("scripts/prove-live-short-liquidation.ts");
process.exit(0);
