/**
 * Tales Liquidation Keeper (dusk-keepers-style scanner + executor).
 *
 * Pricing / EMA (aligned with Omnipair docs + Dusk V2 defaults):
 *   - Pair stores double-EMA books: `lastPrice{0,1}Ema.{symmetric,directional}`
 *   - Pessimistic price = min(directional, symmetric) — used on-chain for
 *     collateral valuation / liquidate eligibility (docs.omnipair.fi)
 *   - Directional snaps down on dumps; rises with ~3s half-life
 *   - Symmetric half-life defaults to **60_000 ms (1 min)** matching Dusk V2
 *     (`defaultMarketLaunchConfig.emaHalfLifeMs` / `MIN_HALF_LIFE_MS`)
 *
 * On clusters without Dusk, Tales still calls Omnipair V1 `liquidate` on
 * `OMNIPAIR_PROGRAM_ID`. New pools bootstrap with the V2 1-minute half-life.
 * Usable from:
 *   - GitHub Actions (`.github/workflows/tales-keepers.yml`) — primary, free cadence
 *   - API route (`/api/keeper/liquidate`) — daily Vercel Hobby backup + manual
 *   - Standalone CLI (`scripts/tales-liquidation-keeper.ts --all --once`)
 */
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { Connection, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import { IDL as OmnipairIdl } from "@omnipair/program-interface";
import type { Omnipair } from "@omnipair/program-interface";
import { OMNIPAIR_PROGRAM_ID } from "@/lib/omnipairProgram";
import type { OmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import { sendOmnipairLiquidateTx } from "@/lib/omnipairLending";
import { persistOmnipairActivity } from "@/lib/persistCanonicalTrade";

export type ScannedPositionHealth = {
  positionPda: string;
  owner: string;
  side: "long_or_borrow" | "short";
  collateralMint: string;
  collateralUi: number;
  debtUi: number;
  ltvPct: number;
  liquidationLtvPct: number;
  healthFactor: number;
  liquidatableBySpot: boolean;
};

export type LiquidationPassResult = {
  pair: string;
  /** On-chain pair EMA half-life (ms). V2 default / Tales bootstrap = 60_000. */
  halfLifeMs: number;
  /** True when directional EMA < symmetric (adverse dump already booked). */
  directionalDumped: boolean;
  scannedPositions: number;
  activeDebtPositions: number;
  healthReports: ScannedPositionHealth[];
  liquidated: {
    owner: string;
    side: "long_or_borrow" | "short";
    collateralMint: string;
    signature: string;
  }[];
  skipped: { owner: string; side: string; reason: string }[];
};

function sharesToDebt(shares: BN, totalDebt: BN, totalShares: BN): bigint {
  const s = BigInt(shares.toString());
  const d = BigInt(totalDebt.toString());
  const ts = BigInt(totalShares.toString());
  if (s === BigInt(0) || ts === BigInt(0)) return BigInt(0);
  return (s * d + ts - BigInt(1)) / ts;
}

export async function scanAndLiquidatePair(params: {
  connection: Connection;
  keeperWallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  /** If true, scans and logs health only without submitting liquidate txs. */
  dryRun?: boolean;
  /** Max liquidations to execute in a single pass (default 5). */
  maxLiquidations?: number;
  /**
   * Attempt liquidation even if spot LTV is near threshold (e.g. >= 85% of liqLtv)
   * so EMA/interest accrual edge cases are caught cleanly.
   */
  attemptThresholdRatio?: number;
}): Promise<LiquidationPassResult> {
  const {
    connection,
    keeperWallet,
    snapshot,
    dryRun = false,
    maxLiquidations = 5,
    attemptThresholdRatio = 0.9,
  } = params;

  const provider = new AnchorProvider(connection, keeperWallet, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const idl = { ...OmnipairIdl, address: OMNIPAIR_PROGRAM_ID.toBase58() };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const program = new Program(idl as any, provider) as unknown as Program<Omnipair>;

  const pairPk = snapshot.pair;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pairAcct = await (program.account as any).pair.fetch(pairPk);
  const token0 = pairAcct.token0 as PublicKey;
  const token1 = pairAcct.token1 as PublicKey;
  const projectIs0 = token0.equals(snapshot.projectMint);
  const dec = snapshot.projectTokenDecimals || 6;
  const scale = 10 ** dec;
  const spotSol = snapshot.spotPriceSol;
  const halfLifeMs = Number(
    (pairAcct.halfLife as { toString?: () => string })?.toString?.() ?? "0"
  );
  // Double-EMA books are on the Pair account (symmetric + directional). On-chain
  // liquidate already applies pessimistic = min(dir, sym); we only need them for
  // logging / attempt thresholds. Impact-aware V_impact below mirrors docs.
  const ema0 = pairAcct.lastPrice0Ema as
    | { symmetric?: BN; directional?: BN }
    | undefined;
  const dumped =
    ema0?.directional != null &&
    ema0?.symmetric != null &&
    BigInt(ema0.directional.toString()) < BigInt(ema0.symmetric.toString());

  // Fetch all UserPosition accounts for this pair
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const allPositions: { publicKey: PublicKey; account: any }[] = await (
    program.account as any
  ).userPosition.all();

  const pairPositions = allPositions.filter(p => {
    const pairField = p.account.pair as PublicKey | undefined;
    return pairField != null && pairField.equals(pairPk);
  });

  const healthReports: ScannedPositionHealth[] = [];
  const liquidated: LiquidationPassResult["liquidated"] = [];
  const skipped: LiquidationPassResult["skipped"] = [];
  let activeDebtPositions = 0;

  for (const entry of pairPositions) {
    const pos = entry.account;
    const owner = pos.owner as PublicKey;
    const debt0 = sharesToDebt(
      pos.debt0Shares as BN,
      pairAcct.totalDebt0 as BN,
      pairAcct.totalDebt0Shares as BN
    );
    const debt1 = sharesToDebt(
      pos.debt1Shares as BN,
      pairAcct.totalDebt1 as BN,
      pairAcct.totalDebt1Shares as BN
    );
    const coll0 = BigInt((pos.collateral0 as BN).toString());
    const coll1 = BigInt((pos.collateral1 as BN).toString());

    const debtSol = NATIVE_MINT.equals(token0) ? debt0 : debt1;
    const debtProj = projectIs0 ? debt0 : debt1;
    const collSol = NATIVE_MINT.equals(token0) ? coll0 : coll1;
    const collProj = projectIs0 ? coll0 : coll1;

    const liqCfProjBps = Number(
      projectIs0
        ? (pos.collateral0LiquidationCfBps ?? pos.collateral0_liquidation_cf_bps ?? 0)
        : (pos.collateral1LiquidationCfBps ?? pos.collateral1_liquidation_cf_bps ?? 0)
    );
    const liqCfSolBps = Number(
      NATIVE_MINT.equals(token0)
        ? (pos.collateral0LiquidationCfBps ?? pos.collateral0_liquidation_cf_bps ?? 0)
        : (pos.collateral1LiquidationCfBps ?? pos.collateral1_liquidation_cf_bps ?? 0)
    );

    const legs: {
      side: "long_or_borrow" | "short";
      collateralMint: PublicKey;
      collUi: number;
      debtUi: number;
      collValueInDebt: number;
      liqLtv: number;
    }[] = [];

    // Impact-aware collateral value (Omnipair docs):
    // V_impact = CPCurve.calculate_amount_out(R_coll, R_debt, collateral).
    // Prefer GAMM virtual reserves; fall back to vault balances.
    const vrProj = BigInt(
      snapshot.virtualReserveProjectRaw ?? snapshot.reserveProjectRaw
    );
    const vrSol = BigInt(
      snapshot.virtualReserveSolRaw ?? snapshot.reserveSolRaw
    );
    const cpOut = (x: bigint, y: bigint, dx: bigint): bigint => {
      if (x <= BigInt(0) || y <= BigInt(0) || dx <= BigInt(0)) return BigInt(0);
      return (dx * y) / (x + dx);
    };

    if (debtSol > BigInt(0) && collProj > BigInt(0)) {
      const collUi = Number(collProj) / scale;
      const debtUi = Number(debtSol) / 1e9;
      const vImpactSol = Number(cpOut(vrProj, vrSol, collProj)) / 1e9;
      legs.push({
        side: "long_or_borrow",
        collateralMint: snapshot.projectMint,
        collUi,
        debtUi,
        collValueInDebt: vImpactSol > 0 ? vImpactSol : collUi * spotSol,
        liqLtv: liqCfProjBps > 0 ? liqCfProjBps / 10_000 : 0.75,
      });
    }

    if (debtProj > BigInt(0) && collSol > BigInt(0)) {
      const collUi = Number(collSol) / 1e9;
      const debtUi = Number(debtProj) / scale;
      const vImpactProj = Number(cpOut(vrSol, vrProj, collSol)) / scale;
      legs.push({
        side: "short",
        collateralMint: NATIVE_MINT,
        collUi,
        debtUi,
        collValueInDebt:
          vImpactProj > 0
            ? vImpactProj
            : spotSol > 0
              ? collUi / spotSol
              : 0,
        liqLtv: liqCfSolBps > 0 ? liqCfSolBps / 10_000 : 0.75,
      });
    }

    if (legs.length === 0) continue;
    activeDebtPositions++;

    for (const leg of legs) {
      const ltv =
        leg.collValueInDebt > 0 ? leg.debtUi / leg.collValueInDebt : 999;
      const healthFactor =
        leg.debtUi > 0 ? (leg.collValueInDebt * leg.liqLtv) / leg.debtUi : 999;
      const liquidatableBySpot = healthFactor <= 1.0;

      healthReports.push({
        positionPda: entry.publicKey.toBase58(),
        owner: owner.toBase58(),
        side: leg.side,
        collateralMint: leg.collateralMint.toBase58(),
        collateralUi: leg.collUi,
        debtUi: leg.debtUi,
        ltvPct: ltv * 100,
        liquidationLtvPct: leg.liqLtv * 100,
        healthFactor,
        liquidatableBySpot,
      });

      // When directional EMA has already snapped down, be more aggressive about
      // attempting liquidate (symmetric may still be catching up at 1m half-life).
      const threshold = dumped
        ? attemptThresholdRatio * 0.85
        : attemptThresholdRatio;
      if (ltv < leg.liqLtv * threshold) continue;
      if (dryRun) {
        skipped.push({
          owner: owner.toBase58(),
          side: leg.side,
          reason: `dryRun (HF=${healthFactor.toFixed(3)})`,
        });
        continue;
      }
      if (liquidated.length >= maxLiquidations) {
        skipped.push({
          owner: owner.toBase58(),
          side: leg.side,
          reason: "maxLiquidations cap reached",
        });
        continue;
      }

      try {
        const res = await sendOmnipairLiquidateTx({
          connection,
          wallet: keeperWallet,
          snapshot,
          positionOwner: owner,
          collateralMint: leg.collateralMint,
        });
        liquidated.push({
          owner: owner.toBase58(),
          side: leg.side,
          collateralMint: leg.collateralMint.toBase58(),
          signature: res.signature,
        });
        // Activity feed: record every successful liquidation.
        const solRaw =
          leg.side === "short"
            ? BigInt(Math.max(0, Math.floor(leg.collUi * 1e9)))
            : BigInt(Math.max(0, Math.floor(leg.debtUi * 1e9)));
        const tokRaw =
          leg.side === "short"
            ? BigInt(Math.max(0, Math.floor(leg.debtUi * scale)))
            : BigInt(Math.max(0, Math.floor(leg.collUi * scale)));
        void persistOmnipairActivity({
          mint: snapshot.projectMint.toBase58(),
          signature: res.signature,
          side: "liquidate",
          sol_amount_raw: solRaw.toString(),
          token_amount_raw: tokRaw.toString(),
          timestamp: new Date().toISOString(),
          wallet: keeperWallet.publicKey.toBase58(),
          price_sol: spotSol,
          source: "omnipair",
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Position may still be healthy under on-chain EMA price even if spot crossed.
        skipped.push({
          owner: owner.toBase58(),
          side: leg.side,
          reason: msg.slice(0, 180),
        });
      }
    }
  }

  return {
    pair: pairPk.toBase58(),
    halfLifeMs,
    directionalDumped: dumped,
    scannedPositions: pairPositions.length,
    activeDebtPositions,
    healthReports,
    liquidated,
    skipped,
  };
}
