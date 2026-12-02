/**
 * Always-on Dusk liquidation worker for a VPS.
 *
 * Dusk-only — does not import Omnipair V1 / `@omnipair/program-interface`
 * (that package's exports break under some Node+tsx setups on bare metal).
 *
 *   npm run liquidator
 *   LIQUIDATOR_DRY_RUN=1 npm run liquidator
 *
 * Required env (see .env.liquidator.example):
 *   NEXT_PUBLIC_SOLANA_RPC_URL
 *   OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON
 *   NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
 *   NEXT_PUBLIC_DUSK_PROGRAM_ID (or DUSK_PROGRAM_ID)
 */
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createClient } from "@supabase/supabase-js";
import { fetchDuskPoolSnapshot } from "../src/lib/duskMarket";
import { scanAndLiquidateDuskMarkets } from "../src/lib/duskLiquidationKeeper";

type DuskSnap = Extract<
  Awaited<ReturnType<typeof fetchDuskPoolSnapshot>>,
  { ok: true }
>["data"];

const INTERVAL_MS = Math.max(
  1_000,
  Number(process.env.LIQUIDATOR_INTERVAL_MS || "3000") || 3_000
);
const MAX_LIQS = Math.max(
  1,
  Number(process.env.LIQUIDATOR_MAX_PER_PASS || "8") || 8
);
const DRY_RUN = process.env.LIQUIDATOR_DRY_RUN === "1";

function loadKeeper(): Keypair {
  const raw = process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON?.trim();
  if (!raw) {
    throw new Error("OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON is required");
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}

async function listTargets(): Promise<{ pair: string; mint: string }[]> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required"
    );
  }
  const sb = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await sb
    .from("tokens")
    .select("mint, gamm_pool")
    .not("gamm_pool", "is", null)
    .limit(100);
  if (error) throw new Error(`supabase: ${error.message}`);
  const out: { pair: string; mint: string }[] = [];
  for (const row of data ?? []) {
    if (
      row.mint &&
      row.gamm_pool &&
      row.gamm_pool !== PublicKey.default.toBase58()
    ) {
      out.push({ pair: row.gamm_pool, mint: row.mint });
    }
  }
  return out;
}

async function onePass(connection: Connection, keeper: Keypair) {
  const targets = await listTargets();
  const duskSnapshots: DuskSnap[] = [];
  const skipped: { pair: string; mint: string; reason: string }[] = [];

  for (const t of targets) {
    const snapRes = await fetchDuskPoolSnapshot(
      connection,
      t.pair,
      t.mint,
      null
    );
    if (!snapRes.ok) {
      skipped.push({ pair: t.pair, mint: t.mint, reason: snapRes.message });
      continue;
    }
    if (snapRes.data.protocol !== "dusk") {
      skipped.push({ pair: t.pair, mint: t.mint, reason: "not dusk" });
      continue;
    }
    duskSnapshots.push(snapRes.data);
  }

  if (duskSnapshots.length === 0) {
    return {
      pools: targets.length,
      dusk: 0,
      liquidatable: 0,
      liquidated: 0,
      sigs: [] as string[],
      skipped: skipped.length,
    };
  }

  const duskPasses = await scanAndLiquidateDuskMarkets({
    connection,
    keeper,
    snapshots: duskSnapshots,
    dryRun: DRY_RUN,
    maxLiquidations: MAX_LIQS,
  });

  const liquidated = duskPasses.flatMap(r => r.liquidated);
  const liquidatable = duskPasses.reduce((n, r) => n + r.liquidatable, 0);

  return {
    pools: targets.length,
    dusk: duskSnapshots.length,
    liquidatable,
    liquidated: liquidated.length,
    sigs: liquidated.map(x => x.signature),
    skipped: skipped.length,
  };
}

async function main() {
  const rpc =
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim() ||
    "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");
  const keeper = loadKeeper();
  console.log(
    JSON.stringify(
      {
        rpc: rpc.replace(/api-key=[^&]+/i, "api-key=***"),
        keeper: keeper.publicKey.toBase58(),
        intervalMs: INTERVAL_MS,
        maxPerPass: MAX_LIQS,
        dryRun: DRY_RUN,
        network: process.env.NEXT_PUBLIC_NETWORK || "devnet",
        mode: "dusk-only",
      },
      null,
      2
    )
  );

  let running = false;
  const tick = async () => {
    if (running) {
      console.warn("[liquidator] previous pass still running — skip");
      return;
    }
    running = true;
    const t0 = Date.now();
    try {
      const summary = await onePass(connection, keeper);
      console.log(
        `[liquidator] ${new Date().toISOString()} pools=${summary.pools} dusk=${summary.dusk} liquidatable=${summary.liquidatable} seized=${summary.liquidated} skipped=${summary.skipped} ${Date.now() - t0}ms`,
        summary.sigs.length ? summary.sigs : ""
      );
    } catch (e) {
      console.error(
        `[liquidator] pass failed ${Date.now() - t0}ms`,
        e instanceof Error ? e.message : e
      );
    } finally {
      running = false;
    }
  };

  await tick();
  setInterval(() => {
    void tick();
  }, INTERVAL_MS);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
