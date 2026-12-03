/**
 * HTTP endpoint for Tales Omnipair V1 liquidations.
 *
 * Primary schedule: Vercel Cron hits this route every minute (`vercel.json`).
 * GitHub Actions still curls it about every 5 minutes as a backup.
 *
 * Manual / backup:
 *   GET /api/keeper/liquidate?pair=<pair>&mint=<mint>&dryRun=1
 *
 * Requires `Authorization: Bearer <CRON_SECRET>` (or `x-cron-secret`). Refuses to run
 * when the secret is unset.
 */
import { NextResponse } from "next/server";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { fetchOmnipairPoolSnapshot, type OmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import { scanAndLiquidatePair } from "@/lib/omnipairLiquidationKeeper";
import {
  duskMarketsWithOpenCollateral,
  scanAndLiquidateDuskMarkets,
} from "@/lib/duskLiquidationKeeper";
import { cronRequestAuthorized } from "@/lib/cronAuth";
import { supabaseAdmin } from "@/lib/supabase-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Pro allows up to 300s. A full Dusk scan must finish inside the minute slot. */
export const maxDuration = 60;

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

export async function GET(req: Request) {
  if (!cronRequestAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const keeperRaw = process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON?.trim();
  if (!keeperRaw) {
    return NextResponse.json(
      { error: "OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON not configured" },
      { status: 500 }
    );
  }

  const url = new URL(req.url);
  const dryRun = url.searchParams.get("dryRun") === "1";
  const singlePair = url.searchParams.get("pair")?.trim();
  const singleMint = url.searchParams.get("mint")?.trim();

  const rpcUrl =
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpcUrl, "confirmed");
  const keeper = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(keeperRaw)));
  const wallet = keypairToAnchorWallet(keeper);

  const targets: { pair: string; mint: string }[] = [];
  if (singlePair && singleMint) {
    targets.push({ pair: singlePair, mint: singleMint });
  } else {
    const sb = supabaseAdmin;
    if (sb) {
      const { data } = await sb
        .from("tokens")
        .select("mint, gamm_pool")
        .not("gamm_pool", "is", null)
        .order("created_at", { ascending: false })
        .limit(200);
      for (const row of data ?? []) {
        if (
          row.mint &&
          row.gamm_pool &&
          row.gamm_pool !== PublicKey.default.toBase58()
        ) {
          targets.push({ pair: row.gamm_pool, mint: row.mint });
        }
      }
    }
  }

  const results = [];
  const duskSnapshots: OmnipairPoolSnapshot[] = [];
  let openMarkets: Set<string> | null = null;
  if (!singlePair) {
    try {
      openMarkets = await duskMarketsWithOpenCollateral(connection, keeper);
    } catch (e) {
      console.warn(
        "[keeper] open-leverage scan",
        e instanceof Error ? e.message : e
      );
    }
  }
  // Liquidate live Dusk positions before walking every other graduated pool.
  // A failed open-position read falls back to every pool so a seize is not skipped.
  const urgent =
    singlePair || !openMarkets
      ? targets
      : targets.filter((t) => openMarkets.has(t.pair));
  const rest =
    singlePair || !openMarkets
      ? []
      : targets.filter((t) => !openMarkets.has(t.pair));

  async function takeSnapshot(
    t: { pair: string; mint: string },
    phase: "urgent" | "rest"
  ) {
    const snapRes = await fetchOmnipairPoolSnapshot(
      connection,
      t.pair,
      t.mint,
      null
    );
    if (!snapRes.ok) {
      results.push({ pair: t.pair, mint: t.mint, error: snapRes.message });
      return;
    }
    if (snapRes.data.protocol === "dusk") {
      if (phase === "urgent") duskSnapshots.push(snapRes.data);
      return;
    }
    const pass = await scanAndLiquidatePair({
      connection,
      keeperWallet: wallet,
      snapshot: snapRes.data,
      dryRun,
    });
    results.push({ mint: t.mint, ...pass });
  }

  const started = Date.now();
  await Promise.all(urgent.map((t) => takeSnapshot(t, "urgent")));
  if (duskSnapshots.length > 0) {
    try {
      const duskPasses = await scanAndLiquidateDuskMarkets({
        connection,
        keeper,
        snapshots: duskSnapshots,
        dryRun,
      });
      const liquidated = duskPasses.reduce((n, p) => n + p.liquidated.length, 0);
      const liquidatable = duskPasses.reduce((n, p) => n + p.liquidatable, 0);
      const scanned = duskPasses.reduce((n, p) => n + p.scanned, 0);
      console.info(
        "[keeper] dusk",
        JSON.stringify({
          ms: Date.now() - started,
          pools: duskSnapshots.length,
          scanned,
          liquidatable,
          liquidated,
          skipped: duskPasses.flatMap((p) => p.skipped).slice(0, 6),
        })
      );
      results.push(...duskPasses);
    } catch (e) {
      console.error("[keeper] dusk", e instanceof Error ? e.message : e);
      results.push({
        protocol: "dusk",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  // V1 pairs have no Dusk leverage account, so they are not in the urgent set.
  // Stop before the 60s limit so a Dusk seize is not killed mid-confirm.
  for (const t of rest) {
    if (Date.now() - started > 40_000) break;
    await takeSnapshot(t, "rest");
  }

  return NextResponse.json({
    keeper: keeper.publicKey.toBase58(),
    dryRun,
    poolsChecked: targets.length,
    results,
  });
}
