/**
 * Dusk V2 leverage liquidations.
 *
 * The V1 keeper only reads `userPosition` accounts. Graduated shorts and longs
 * live on leverage PDAs, so an underwater short was never seized — the owner
 * was asked to pay tokens to close it instead. This pass uses
 * `dusk.liquidations`: flash settle on the Dusk AMM when maintenance is
 * breached, then the emergency path if the flash gate rejects.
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
import { Dusk, flashLiquidationV0Transaction } from "@omnipair/dusk-sdk";
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import { resolveDuskProgramId } from "./duskProgramId";
import { ensureDuskIncomeEpochsRolled } from "./duskMarket";
import { persistOmnipairActivity } from "./persistCanonicalTrade";

export type DuskLeverageLiquidationResult = {
  pair: string;
  mint: string;
  protocol: "dusk";
  scanned: number;
  liquidatable: number;
  liquidated: {
    owner: string;
    side: "long" | "short";
    signature: string;
    path: "flash" | "emergency";
  }[];
  skipped: { owner: string; side: string; reason: string }[];
};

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

/** Equity below maintenance: debt > collateral × (1 − mm). */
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

export async function scanAndLiquidateDuskMarkets(params: {
  connection: Connection;
  keeper: Keypair;
  snapshots: OmnipairPoolSnapshot[];
  dryRun?: boolean;
  maxLiquidations?: number;
}): Promise<DuskLeverageLiquidationResult[]> {
  const { connection, keeper, snapshots, dryRun = false, maxLiquidations = 5 } =
    params;
  const byMarket = new Map<string, OmnipairPoolSnapshot>();
  for (const snap of snapshots) byMarket.set(snap.pair.toBase58(), snap);
  const results = new Map<string, DuskLeverageLiquidationResult>();
  for (const snap of snapshots) {
    results.set(snap.pair.toBase58(), {
      pair: snap.pair.toBase58(),
      mint: snap.projectMint.toBase58(),
      protocol: "dusk",
      scanned: 0,
      liquidatable: 0,
      liquidated: [],
      skipped: [],
    });
  }
  if (byMarket.size === 0) return [];

  const wallet = keeperWallet(keeper);
  const dusk = new Dusk({
    provider: new AnchorProvider(connection, wallet, { commitment: "confirmed" }),
    programId: new PublicKey(resolveDuskProgramId()),
  });
  const rolled = new Set<string>();
  let seized = 0;

  const all = await dusk.program.account.leveragePosition.all();
  for (const entry of all) {
    const acct = entry.account as {
      owner?: PublicKey;
      market?: PublicKey;
      debtAsset?: number;
      collateralAmount?: { toString(): string };
    };
    const marketKey = acct.market?.toBase58?.();
    if (!marketKey || !byMarket.has(marketKey)) continue;
    const snap = byMarket.get(marketKey)!;
    const row = results.get(marketKey)!;
    row.scanned += 1;
    const owner = acct.owner;
    if (!owner) continue;
    const collRaw = bn(acct.collateralAmount);
    if (collRaw <= BigInt(0)) continue;

    const debtAssetNum = Number(acct.debtAsset ?? 0);
    const debtAsset = debtAssetNum === 1 ? "quote" : "base";
    // Project-is-base markets: longs borrow quote (SOL), shorts borrow base.
    const projectIsBase = snap.projectSide === 0;
    const side: "long" | "short" =
      (debtAssetNum === 1) === projectIsBase ? "long" : "short";

    const position = {
      market: snap.pair,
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
    } catch (e) {
      row.skipped.push({
        owner: owner.toBase58(),
        side,
        reason: `health: ${errText(e).slice(0, 160)}`,
      });
      continue;
    }
    if (!belowMaintenance(health)) continue;
    row.liquidatable += 1;
    if (dryRun) {
      row.skipped.push({
        owner: owner.toBase58(),
        side,
        reason: "dryRun — below maintenance",
      });
      continue;
    }
    if (seized >= maxLiquidations) {
      row.skipped.push({
        owner: owner.toBase58(),
        side,
        reason: "maxLiquidations cap reached",
      });
      continue;
    }

    if (!rolled.has(marketKey)) {
      rolled.add(marketKey);
      try {
        await ensureDuskIncomeEpochsRolled({
          connection,
          wallet,
          market: snap.pair,
        });
      } catch (e) {
        console.warn("[dusk-keeper] income roll", errText(e).slice(0, 160));
      }
    }

    const debtRaw = bn(health.debt);
    let signature: string | null = null;
    let path: "flash" | "emergency" = "flash";
    let flashErr = "";
    try {
      const plan = await dusk.liquidations.buildFlash({
        ...position,
        buyer: keeper.publicKey,
        maxRepayment: debtRaw > BigInt(0) ? debtRaw.toString() : "18446744073709551615",
        full: true,
        settlement: "duskAmm",
        minBuyerCredit: "0",
        minCollateralCredit: "0",
      });
      signature = await sendV0(connection, keeper, plan.instructions);
    } catch (e) {
      flashErr = errText(e).slice(0, 180);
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
        path = "emergency";
      } catch (e2) {
        row.skipped.push({
          owner: owner.toBase58(),
          side,
          reason: `flash: ${flashErr} | emergency: ${errText(e2).slice(0, 160)}`,
        });
        continue;
      }
    }

    seized += 1;
    row.liquidated.push({
      owner: owner.toBase58(),
      side,
      signature: signature!,
      path,
    });
    void persistOmnipairActivity({
      mint: snap.projectMint.toBase58(),
      signature: signature!,
      side: "liquidate",
      sol_amount_raw: side === "short" ? collRaw.toString() : debtRaw.toString(),
      token_amount_raw: side === "short" ? debtRaw.toString() : collRaw.toString(),
      timestamp: new Date().toISOString(),
      wallet: keeper.publicKey.toBase58(),
      price_sol: snap.spotPriceSol,
      source: "omnipair",
    });
  }

  return [...results.values()];
}
