/**
 * Always-on Dusk / Omnipair liquidation worker for a VPS.
 *
 * Replaces (or backs) the 1-minute Vercel cron with a tight loop.
 *
 *   npx tsx --env-file=.env.local scripts/liquidator-loop.ts
 *   LIQUIDATOR_INTERVAL_MS=3000 npx tsx --env-file=.env.liquidator scripts/liquidator-loop.ts
 *
 * Required env:
 *   NEXT_PUBLIC_SOLANA_RPC_URL
 *   OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON  (JSON array of 64 secret bytes)
 *   NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY  (to list graduated pools)
 *   NEXT_PUBLIC_DUSK_PROGRAM_ID (or DUSK_PROGRAM_ID)
 */
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { scanAndLiquidatePair } from "../src/lib/omnipairLiquidationKeeper";
import { scanAndLiquidateDuskMarkets } from "../src/lib/duskLiquidationKeeper";
import { createClient } from "@supabase/supabase-js";

const INTERVAL_MS = Math.max(
  1_000,
  Number(process.env.LIQUIDATOR_INTERVAL_MS || "3000") || 3_000
);
const MAX_LIQS = Math.max(
  1,
  Number(process.env.LIQUIDATOR_MAX_PER_PASS || "8") || 8
);
const DRY_RUN = process.env.LIQUIDATOR_DRY_RUN === "1";

function keypairToAnchorWallet(kp: Keypair): AnchorWallet {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction>(tx: T): Promise<T> => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async <T extends Transaction[]>(txs: T): Promise<T> => {
      for (const tx of txs) tx.partialSign(kp);
      return txs;
    },
  } as AnchorWallet;
}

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
  const wallet = keypairToAnchorWallet(keeper);
  const targets = await listTargets();
  const results: unknown[] = [];
  const duskSnapshots = [];

  for (const t of targets) {
    const snapRes = await fetchOmnipairPoolSnapshot(
      connection,
      t.pair,
      t.mint,
      null
    );
    if (!snapRes.ok) {
      results.push({ pair: t.pair, mint: t.mint, error: snapRes.message });
      continue;
    }
    if (snapRes.data.protocol === "dusk") {
      duskSnapshots.push(snapRes.data);
      continue;
    }
    const pass = await scanAndLiquidatePair({
      connection,
      keeperWallet: wallet,
      snapshot: snapRes.data,
      dryRun: DRY_RUN,
    });
    results.push({ mint: t.mint, ...pass });
  }

  if (duskSnapshots.length > 0) {
    const duskPasses = await scanAndLiquidateDuskMarkets({
      connection,
      keeper,
      snapshots: duskSnapshots,
      dryRun: DRY_RUN,
      maxLiquidations: MAX_LIQS,
    });
    results.push(...duskPasses);
  }

  const liquidated = results.flatMap(r => {
    const row = r as { liquidated?: { signature: string; side: string }[] };
    return row.liquidated ?? [];
  });
  const liquidatable = results.reduce((n, r) => {
    const row = r as { liquidatable?: number };
    return n + (row.liquidatable ?? 0);
  }, 0);

  return {
    pools: targets.length,
    liquidatable,
    liquidated: liquidated.length,
    sigs: liquidated.map(x => x.signature),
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
        `[liquidator] ${new Date().toISOString()} pools=${summary.pools} liquidatable=${summary.liquidatable} seized=${summary.liquidated} ${Date.now() - t0}ms`,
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
