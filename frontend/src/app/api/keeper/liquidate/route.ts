/**
 * HTTP endpoint for Tales Omnipair V1 liquidations.
 *
 * Primary schedule: Vercel Cron hits this route every minute (`vercel.json`).
 * GitHub Actions still curls it about every 5 minutes as a backup.
 *
 * Manual / backup:
 *   GET /api/keeper/liquidate?pair=<pair>&mint=<mint>&dryRun=1
 *
 * When `CRON_SECRET` is set in env, requires `Authorization: Bearer <CRON_SECRET>`.
 */
import { NextResponse } from "next/server";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { fetchOmnipairPoolSnapshot, type OmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import { scanAndLiquidatePair } from "@/lib/omnipairLiquidationKeeper";
import { scanAndLiquidateDuskMarkets } from "@/lib/duskLiquidationKeeper";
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
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (cronSecret) {
    const auth = req.headers.get("authorization") || "";
    if (auth !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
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
        .limit(50);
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
    // Dusk leverage shorts/longs are not V1 userPosition accounts.
    if (snapRes.data.protocol === "dusk") {
      duskSnapshots.push(snapRes.data);
      continue;
    }
    const pass = await scanAndLiquidatePair({
      connection,
      keeperWallet: wallet,
      snapshot: snapRes.data,
      dryRun,
    });
    results.push({ mint: t.mint, ...pass });
  }
  if (duskSnapshots.length > 0) {
    try {
      const duskPasses = await scanAndLiquidateDuskMarkets({
        connection,
        keeper,
        snapshots: duskSnapshots,
        dryRun,
      });
      results.push(...duskPasses);
    } catch (e) {
      results.push({
        protocol: "dusk",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return NextResponse.json({
    keeper: keeper.publicKey.toBase58(),
    dryRun,
    poolsChecked: targets.length,
    results,
  });
}
