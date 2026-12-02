/**
 * Always-on Dusk liquidation worker for a VPS.
 *
 * Self-contained: only `@omnipair/dusk-sdk` + supabase + web3.
 * Does NOT import app lib files (those pull `@omnipair/program-interface`,
 * which breaks under Node+tsx on some hosts).
 *
 *   npm run liquidator
 *   LIQUIDATOR_DRY_RUN=1 npm run liquidator
 */
import { AnchorProvider } from "@coral-xyz/anchor";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  type VersionedTransaction,
} from "@solana/web3.js";
import { createClient } from "@supabase/supabase-js";
import { Dusk, flashLiquidationV0Transaction } from "@omnipair/dusk-sdk";

const DUSK_DEVNET = "9gEvWS1Vqxmd9qr9w5KpEN2PGcn9DN1rE5NptD1ZcqXH";
const DUSK_MAINNET = "DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj";

const INTERVAL_MS = Math.max(
  1_000,
  Number(process.env.LIQUIDATOR_INTERVAL_MS || "3000") || 3_000
);
const MAX_LIQS = Math.max(
  1,
  Number(process.env.LIQUIDATOR_MAX_PER_PASS || "8") || 8
);
const DRY_RUN = process.env.LIQUIDATOR_DRY_RUN === "1";

function duskProgramId(): string {
  const fromEnv =
    process.env.NEXT_PUBLIC_DUSK_PROGRAM_ID?.trim() ||
    process.env.DUSK_PROGRAM_ID?.trim();
  if (fromEnv) return fromEnv;
  const network = (process.env.NEXT_PUBLIC_NETWORK || "").toLowerCase();
  if (network === "devnet" || network === "testnet") return DUSK_DEVNET;
  return DUSK_MAINNET;
}

function loadKeeper(): Keypair {
  const raw = process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON?.trim();
  if (!raw) {
    throw new Error("OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON is required");
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}

function keeperWallet(kp: Keypair): AnchorWallet {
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

function bn(value: { toString(): string } | bigint | number | undefined): bigint {
  if (value == null) return BigInt(0);
  return BigInt(value.toString());
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function belowMaintenance(health: {
  collateralValue?: { toString(): string };
  debt?: { toString(): string };
  maintenanceBps?: number;
}): boolean {
  const coll = bn(health.collateralValue);
  const debt = bn(health.debt);
  if (debt <= BigInt(0)) return false;
  if (coll <= BigInt(0)) return true;
  const mm = BigInt(Math.max(0, Math.min(10_000, health.maintenanceBps ?? 700)));
  return debt * BigInt(10_000) > coll * (BigInt(10_000) - mm);
}

async function sendV0(
  connection: Connection,
  keeper: Keypair,
  instructions: Parameters<typeof flashLiquidationV0Transaction>[0]["instructions"]
): Promise<string> {
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const vtx: VersionedTransaction = flashLiquidationV0Transaction({
    payer: keeper.publicKey,
    recentBlockhash: blockhash,
    instructions,
  });
  vtx.sign([keeper]);
  const sim = await connection.simulateTransaction(vtx, {
    commitment: "confirmed",
  });
  if (sim.value.err) {
    const logs = (sim.value.logs ?? []).slice(-6).join(" | ");
    throw new Error(logs || JSON.stringify(sim.value.err));
  }
  const signature = await connection.sendRawTransaction(vtx.serialize(), {
    maxRetries: 3,
  });
  await connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    "confirmed"
  );
  return signature;
}

function supabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required"
    );
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function listTargets(): Promise<{ pair: string; mint: string }[]> {
  const sb = supabaseAdmin();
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

/** Write Activity / History row so UI shows Liquidate after a VPS seize. */
async function persistLiquidation(row: {
  mint: string;
  signature: string;
  side: "long" | "short";
  owner: string;
  collRaw: bigint;
  debtRaw: bigint;
  priceSol: number;
}) {
  const sol_amount_raw =
    row.side === "short" ? row.collRaw.toString() : row.debtRaw.toString();
  const token_amount_raw =
    row.side === "short" ? row.debtRaw.toString() : row.collRaw.toString();
  try {
    const { error } = await supabaseAdmin()
      .from("trades")
      .upsert(
        {
          mint: row.mint,
          signature: row.signature,
          side: "liquidate",
          sol_amount_raw,
          token_amount_raw,
          timestamp: new Date().toISOString(),
          wallet: row.owner,
          price_sol: Number.isFinite(row.priceSol) ? row.priceSol : 0,
          source: "omnipair",
        },
        { onConflict: "signature" }
      );
    if (error) {
      console.warn("[liquidator] trades upsert failed", error.message);
    }
  } catch (e) {
    console.warn(
      "[liquidator] trades upsert error",
      e instanceof Error ? e.message : e
    );
  }
}

type MarketMeta = {
  pair: PublicKey;
  mint: PublicKey;
  projectIsBase: boolean;
};

async function resolveDuskMarkets(
  dusk: Dusk,
  targets: { pair: string; mint: string }[]
): Promise<{ markets: Map<string, MarketMeta>; skipped: number }> {
  const markets = new Map<string, MarketMeta>();
  let skipped = 0;
  for (const t of targets) {
    try {
      const pair = new PublicKey(t.pair);
      const mint = new PublicKey(t.mint);
      const market = await dusk.get.market(pair);
      const baseMint = new PublicKey(
        (market.baseSide as { assetMint: PublicKey }).assetMint
      );
      markets.set(pair.toBase58(), {
        pair,
        mint,
        projectIsBase: baseMint.equals(mint),
      });
    } catch {
      skipped += 1;
    }
  }
  return { markets, skipped };
}

async function onePass(connection: Connection, keeper: Keypair) {
  const targets = await listTargets();
  const wallet = keeperWallet(keeper);
  const dusk = new Dusk({
    provider: new AnchorProvider(connection, wallet, {
      commitment: "confirmed",
    }),
    programId: new PublicKey(duskProgramId()),
  });

  const { markets, skipped } = await resolveDuskMarkets(dusk, targets);
  if (markets.size === 0) {
    return {
      pools: targets.length,
      dusk: 0,
      scanned: 0,
      liquidatable: 0,
      liquidated: 0,
      sigs: [] as string[],
      skipped,
    };
  }

  let scanned = 0;
  let liquidatable = 0;
  let seized = 0;
  const sigs: string[] = [];

  const all = await dusk.program.account.leveragePosition.all();
  for (const entry of all) {
    const acct = entry.account as {
      owner?: PublicKey;
      market?: PublicKey;
      debtAsset?: number;
      collateralAmount?: { toString(): string };
    };
    const marketKey = acct.market?.toBase58?.();
    if (!marketKey || !markets.has(marketKey)) continue;
    const meta = markets.get(marketKey)!;
    scanned += 1;

    const owner = acct.owner;
    if (!owner) continue;
    const collRaw = bn(acct.collateralAmount);
    if (collRaw <= BigInt(0)) continue;

    const debtAssetNum = Number(acct.debtAsset ?? 0);
    const debtAsset = debtAssetNum === 1 ? "quote" : "base";
    const side: "long" | "short" =
      (debtAssetNum === 1) === meta.projectIsBase ? "long" : "short";

    const position = {
      market: meta.pair,
      position: entry.publicKey,
      kind: "leverage" as const,
      debtAsset: debtAsset as "base" | "quote",
    };

    let health: {
      collateralValue?: { toString(): string };
      debt?: { toString(): string };
      maintenanceBps?: number;
    };
    try {
      health = await dusk.liquidations.previewHealth(position);
    } catch {
      continue;
    }
    if (!belowMaintenance(health)) continue;
    liquidatable += 1;
    if (DRY_RUN) continue;
    if (seized >= MAX_LIQS) continue;

    const debtRaw = bn(health.debt);
    let signature: string | null = null;
    try {
      const plan = await dusk.liquidations.buildFlash({
        ...position,
        buyer: keeper.publicKey,
        maxRepayment:
          debtRaw > BigInt(0)
            ? debtRaw.toString()
            : "18446744073709551615",
        full: true,
        settlement: "duskAmm",
        minBuyerCredit: "0",
        minCollateralCredit: "0",
      });
      signature = await sendV0(connection, keeper, plan.instructions);
    } catch (flashErr) {
      try {
        const built = await dusk.liquidations.buildEmergency({
          ...position,
          caller: keeper.publicKey,
          collateralDebit: collRaw.toString(),
          full: true,
          minRewardCredit: "0",
          minSwapOutput: "0",
        });
        signature = await sendV0(connection, keeper, built.instructions);
      } catch (e2) {
        console.warn(
          `[liquidator] seize failed ${owner.toBase58().slice(0, 8)} ${side}`,
          errText(flashErr).slice(0, 100),
          errText(e2).slice(0, 100)
        );
        continue;
      }
    }

    seized += 1;
    sigs.push(signature!);
    console.log(
      `[liquidator] seized ${side} ${owner.toBase58().slice(0, 8)}… ${signature}`
    );
    await persistLiquidation({
      mint: meta.mint.toBase58(),
      signature: signature!,
      side,
      owner: owner.toBase58(),
      collRaw,
      debtRaw,
      priceSol: 0,
    });
  }

  return {
    pools: targets.length,
    dusk: markets.size,
    scanned,
    liquidatable,
    liquidated: seized,
    sigs,
    skipped,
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
        duskProgram: duskProgramId(),
        intervalMs: INTERVAL_MS,
        maxPerPass: MAX_LIQS,
        dryRun: DRY_RUN,
        network: process.env.NEXT_PUBLIC_NETWORK || "devnet",
        mode: "dusk-standalone",
      },
      null,
      2
    )
  );

  // Sequential loop: wait for each pass to finish, then sleep INTERVAL_MS.
  // setInterval overlapped when a pass took ≈ the interval (~3s).
  const loop = async () => {
    for (;;) {
      const t0 = Date.now();
      try {
        const summary = await onePass(connection, keeper);
        console.log(
          `[liquidator] ${new Date().toISOString()} pools=${summary.pools} dusk=${summary.dusk} scanned=${summary.scanned} liquidatable=${summary.liquidatable} seized=${summary.liquidated} skipped=${summary.skipped} ${Date.now() - t0}ms`,
          summary.sigs.length ? summary.sigs : ""
        );
      } catch (e) {
        console.error(
          `[liquidator] pass failed ${Date.now() - t0}ms`,
          e instanceof Error ? e.message : e
        );
      }
      await new Promise(r => setTimeout(r, INTERVAL_MS));
    }
  };
  await loop();
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
