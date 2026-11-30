/**
 * Deterministic self-liquidation E2E (EMA-aware).
 *
 * Omnipair liquidates off EMA/virtual reserves, not spot. Rapid dumps leave
 * collateral overvalued until EMA catches down — so we:
 *   1) pre-move price + poke pair via swaps so EMA tracks
 *   2) open a near-max position at the new price
 *   3) push further one-sided
 *   4) wait/poke until debt >= on-chain borrow_limit, then liquidate
 *
 *   SIDE=long|short|both npx tsx --env-file=.env.local scripts/devnet-e2e-self-liquidate.ts
 */
import fs from "node:fs";
import path from "node:path";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  NATIVE_MINT,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { AnchorProvider, Program } from "@coral-xyz/anchor";
import { IDL as OmnipairIdl } from "@omnipair/program-interface";
import type { Omnipair } from "@omnipair/program-interface";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  deriveOmnipairUserPosition,
  fetchOmnipairUserPosition,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairLeverageStepTx,
  sendOmnipairLiquidateTx,
} from "../src/lib/omnipairLending";
import { OMNIPAIR_PROGRAM_ID } from "../src/lib/omnipairProgram";
import { poolMaxLeverage, poolSafeCf } from "../src/lib/poolMaxLeverage";
import { riskFromOnChainPosition } from "../src/lib/positionMetrics";

const ROOT = path.resolve(__dirname, "..");
const metaPath = process.env.META_JSON?.trim()
  ? path.resolve(process.env.META_JSON)
  : fs.existsSync(path.join(ROOT, ".e2e-tmp/fresh-launch-mint.json"))
    ? path.join(ROOT, ".e2e-tmp/fresh-launch-mint.json")
    : path.join(ROOT, ".e2e-tmp/talesfun-test-mint.json");
const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
  mint: string;
  gammPool: string;
};
const OUT = path.join(ROOT, ".e2e-tmp/self-liquidate-proof.json");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const SIDE = (process.env.SIDE || "both").toLowerCase();
const MINT = process.env.MINT || meta.mint;
const POOL = process.env.POOL || meta.gammPool;

function walletOf(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction>(tx: T) => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async <T extends Transaction>(txs: T[]) => {
      txs.forEach(t => t.partialSign(kp));
      return txs;
    },
  };
}

function loadKp(file: string) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))
  );
}

function bn(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (v && typeof v === "object" && typeof (v as { toString: () => string }).toString === "function") {
    const s = (v as { toString: () => string }).toString();
    if (/^\d+$/.test(s)) return BigInt(s);
  }
  return 0n;
}

function cpOut(x: bigint, y: bigint, dx: bigint): bigint {
  if (x <= 0n || y <= 0n || dx <= 0n) return 0n;
  return (dx * y) / (x + dx);
}

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const whale = loadKp(path.join(process.env.HOME!, ".config/solana/id.json"));
  const phantom = loadKp(
    path.join(process.env.HOME!, ".config/solana/phantom.json")
  );
  const funder =
    (await connection.getBalance(whale.publicKey)) >=
    (await connection.getBalance(phantom.publicKey))
      ? whale
      : phantom;

  const mint = MINT;
  const pool = POOL;
  const mintPk = new PublicKey(mint);
  const pairPk = new PublicKey(pool);
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

  const program = new Program(
    { ...OmnipairIdl, address: OMNIPAIR_PROGRAM_ID.toBase58() } as Omnipair,
    new AnchorProvider(connection, walletOf(funder) as never, {
      commitment: "confirmed",
    })
  );

  const fund = async (kp: Keypair, sol: number, from = funder) => {
    const lamports = Math.floor(sol * LAMPORTS_PER_SOL);
    if (lamports <= 0) return;
    await sendAndConfirmTransaction(
      connection,
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: from.publicKey,
          toPubkey: kp.publicKey,
          lamports,
        })
      ),
      [from],
      { commitment: "confirmed" }
    );
  };

  const tokBal = async (owner: PublicKey) => {
    try {
      const ata = getAssociatedTokenAddressSync(mintPk, owner, true);
      return Number(
        (await connection.getTokenAccountBalance(ata)).value.uiAmountString ||
          "0"
      );
    } catch {
      return 0;
    }
  };

  const snapFor = async (owner?: PublicKey | null) => {
    const s = await fetchOmnipairPoolSnapshot(
      connection,
      pool,
      mint,
      owner ?? null
    );
    if (!s.ok) throw new Error(s.message);
    return s.data;
  };

  /** On-chain liquidate health: debt vs V_impact(spot)*CF (EMA=0 falls back to spot). */
  const chainHealth = async (owner: PublicKey, side: "long" | "short") => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pair: any = await (program.account as any).pair.fetch(pairPk);
    const [posPda] = deriveOmnipairUserPosition(pairPk, owner);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pos: any = await (program.account as any).userPosition.fetch(posPda);
    if (side === "long") {
      const reserve0 = bn(pair.reserve0);
      const reserve1 = bn(pair.reserve1);
      const coll1 = bn(pos.collateral1);
      const debt0Shares = bn(pos.debt0Shares);
      const totalDebt0 = bn(pair.totalDebt0);
      const totalDebt0Shares = bn(pair.totalDebt0Shares);
      const userDebt =
        totalDebt0Shares > 0n
          ? (debt0Shares * totalDebt0 + (totalDebt0Shares - 1n)) /
            totalDebt0Shares
          : 0n;
      const cfBps = Number(pos.collateral1LiquidationCfBps || 0);
      const vImpact = cpOut(reserve1, reserve0, coll1);
      const limit = (vImpact * BigInt(cfBps)) / 10000n;
      return {
        userDebt,
        limit,
        ratio: Number(userDebt) / Math.max(1, Number(limit)),
        liquidatable: userDebt >= limit,
        cfBps,
        reserveSol: Number(reserve0) / 1e9,
      };
    }
    // short: coll0 SOL, debt1 tokens
    const reserve0 = bn(pair.reserve0);
    const reserve1 = bn(pair.reserve1);
    const coll0 = bn(pos.collateral0);
    const debt1Shares = bn(pos.debt1Shares);
    const totalDebt1 = bn(pair.totalDebt1);
    const totalDebt1Shares = bn(pair.totalDebt1Shares);
    const userDebt =
      totalDebt1Shares > 0n
        ? (debt1Shares * totalDebt1 + (totalDebt1Shares - 1n)) /
          totalDebt1Shares
        : 0n;
    const cfBps = Number(pos.collateral0LiquidationCfBps || 0);
    const vImpact = cpOut(reserve0, reserve1, coll0);
    const limit = (vImpact * BigInt(cfBps)) / 10000n;
    return {
      userDebt,
      limit,
      ratio: Number(userDebt) / Math.max(1, Number(limit)),
      liquidatable: userDebt >= limit,
      cfBps,
      reserveSol: Number(reserve0) / 1e9,
    };
  };

  /** Tiny swap to force pair.update() / EMA refresh without large inventory move. */
  const pokeEma = async (trader: Keypair) => {
    const bal = (await connection.getBalance(trader.publicKey)) / 1e9;
    if (bal < 0.03) await fund(trader, 0.04);
    const snap = await snapFor(trader.publicKey);
    const buyAmt = Math.min(0.012, ((await connection.getBalance(trader.publicKey)) / 1e9) * 0.2);
    if (buyAmt < 0.004) return;
    await sendOmnipairSwapTx({
      connection,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wallet: walletOf(trader) as any,
      snapshot: snap,
      side: "buy",
      amountUi: buyAmt,
      slippagePercent: 40,
    });
    await sleep(600);
    const tok = await tokBal(trader.publicKey);
    if (tok > 1000) {
      const snap2 = await snapFor(trader.publicKey);
      await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: walletOf(trader) as any,
        snapshot: snap2,
        side: "sell",
        amountUi: tok * 0.98,
        slippagePercent: 55,
      });
    }
  };

  const whaleDump = async (targetDropFrac: number) => {
    const before = await snapFor(whale.publicKey);
    const startSol = Number(before.reserveSolRaw) / 1e9;
    const targetSol = Math.max(0.45, startSol * (1 - targetDropFrac));
    let left = await tokBal(whale.publicKey);
    if ((await connection.getBalance(whale.publicKey)) / 1e9 < 0.05) {
      await fund(whale, 0.1, funder);
    }
    console.log("whale dump", { startSol, targetSol, left: Math.floor(left) });
    for (let i = 0; i < 20 && left > 80_000; i++) {
      const snap = await snapFor(whale.publicKey);
      const reserveSol = Number(snap.reserveSolRaw) / 1e9;
      if (reserveSol <= targetSol) break;
      const reserveTok =
        Number(snap.reserveProjectRaw) /
        10 ** Math.max(0, snap.projectTokenDecimals || 6);
      const chunk = Math.min(left * 0.4, Math.max(150_000, reserveTok * 0.07));
      try {
        await sendOmnipairSwapTx({
          connection,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          wallet: walletOf(whale) as any,
          snapshot: snap,
          side: "sell",
          amountUi: chunk,
          slippagePercent: 55,
        });
        left = await tokBal(whale.publicKey);
        console.log(`dump#${i}`, {
          chunk: Math.floor(chunk),
          reserveSol: +(
            Number((await snapFor()).reserveSolRaw) / 1e9
          ).toFixed(4),
        });
      } catch (e) {
        console.warn(
          "dump fail",
          e instanceof Error ? e.message.slice(0, 120) : e
        );
        break;
      }
      await sleep(500);
    }
  };

  const pumpBuys = async (buyer: Keypair, rounds: number) => {
    for (let i = 0; i < rounds; i++) {
      const bal = (await connection.getBalance(buyer.publicKey)) / 1e9;
      const amt = Math.min(0.18, Math.max(0.025, bal * 0.5));
      if (amt < 0.02) break;
      const snap = await snapFor(buyer.publicKey);
      await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: walletOf(buyer) as any,
        snapshot: snap,
        side: "buy",
        amountUi: amt,
        slippagePercent: 45,
      });
      console.log(`pump#${i}`, amt);
      await sleep(700);
    }
  };

  const tryLiq = async (
    owner: PublicKey,
    liquidator: Keypair,
    collateralMint: PublicKey
  ) => {
    const snap = await snapFor();
    return sendOmnipairLiquidateTx({
      connection,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wallet: walletOf(liquidator) as any,
      snapshot: snap,
      positionOwner: owner,
      collateralMint,
    });
  };

  const results: Record<string, unknown> = {
    at: new Date().toISOString(),
    mint,
    pool,
    funder: funder.publicKey.toBase58(),
  };

  const funderSol = (await connection.getBalance(funder.publicKey)) / 1e9;
  console.log({
    funder: funder.publicKey.toBase58().slice(0, 8),
    funderSol,
    whaleTok: await tokBal(whale.publicKey),
    side: SIDE,
  });
  if (funderSol < 0.2) throw new Error(`funder low ${funderSol}`);

  // ── LONG ─────────────────────────────────────────────────────────────
  if (SIDE === "long" || SIDE === "both") {
    const poker = Keypair.generate();
    await fund(poker, 0.06);

    // 1) Crash + poke EMA so valuation tracks depressed spot.
    await whaleDump(0.4);
    for (let i = 0; i < 4; i++) {
      await pokeEma(poker);
      await sleep(1500);
    }

    const victim = Keypair.generate();
    const liquidator = Keypair.generate();
    await fund(victim, Math.min(0.22, funderSol * 0.3));
    await fund(liquidator, 0.05);

    // 2) Open near-max borrow at depressed price.
    {
      const snap = await snapFor(victim.publicKey);
      const vBal = (await connection.getBalance(victim.publicKey)) / 1e9;
      await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: walletOf(victim) as any,
        snapshot: snap,
        side: "buy",
        amountUi: Math.min(0.12, vBal * 0.55),
        slippagePercent: 35,
      });
      await sleep(900);
    }
    const tok0 = await tokBal(victim.publicKey);
    const coll = tok0 * 0.92; // post almost all as collateral — less free inventory
    const snapB = await snapFor(victim.publicKey);
    const cf = poolSafeCf(Number(snapB.reserveSolRaw) / 1e9);
    const borrowSolUi = coll * snapB.spotPriceSol * Math.min(0.995, cf * 0.995);
    await sendOmnipairBorrowAgainstProjectTx({
      connection,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wallet: walletOf(victim) as any,
      snapshot: snapB,
      collateralTokenUi: coll,
      borrowSolUi,
    });
    console.log("LONG opened", { tok0, coll, borrowSolUi, cf });

    // 3) Push further with remaining whale + victim free tokens.
    {
      const free = await tokBal(victim.publicKey);
      if (free > 500) {
        const snap = await snapFor(victim.publicKey);
        await sendOmnipairSwapTx({
          connection,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          wallet: walletOf(victim) as any,
          snapshot: snap,
          side: "sell",
          amountUi: free * 0.99,
          slippagePercent: 55,
        });
      }
    }
    await whaleDump(0.25);

    // 4) Poke EMA + retry liquidate until chain health says yes.
    let liquidated: string | null = null;
    let lastHealth: Awaited<ReturnType<typeof chainHealth>> | null = null;
    for (let i = 0; i < 12 && !liquidated; i++) {
      await pokeEma(poker);
      await sleep(2000);
      lastHealth = await chainHealth(victim.publicKey, "long");
      console.log(`LONG health#${i}`, {
        ratio: +lastHealth.ratio.toFixed(4),
        liquidatable: lastHealth.liquidatable,
        debt: lastHealth.userDebt.toString(),
        limit: lastHealth.limit.toString(),
        reserveSol: lastHealth.reserveSol,
      });
      if (!lastHealth.liquidatable && i % 3 === 2) {
        await whaleDump(0.12);
      }
      try {
        const r = await tryLiq(victim.publicKey, liquidator, mintPk);
        liquidated = r.signature;
        console.log("LONG LIQUIDATED", r.signature);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const m = msg.match(/Left: (\d+)[\s\S]*Right: (\d+)/);
        if (m) console.warn("onchain", { left: m[1], right: m[2] });
        else console.warn("LONG liquidate:", msg.slice(0, 160));
        if (!/0x178d|NotUndercollateralized/i.test(msg)) throw e;
      }
    }

    const view = await fetchOmnipairUserPosition({
      connection,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wallet: walletOf(liquidator) as any,
      snapshot: await snapFor(),
      owner: victim.publicKey,
    });
    const risk = view
      ? riskFromOnChainPosition({
          pos: view,
          projectMint: mintPk,
          projectDecimals: 6,
          spotSol: (await snapFor()).spotPriceSol,
          solUsd: 140,
          fallbackLiqLtv: 0.85,
        })
      : null;

    results.long = {
      ok: Boolean(liquidated),
      liquidated,
      victim: victim.publicKey.toBase58(),
      health: lastHealth
        ? {
            ratio: lastHealth.ratio,
            liquidatable: lastHealth.liquidatable,
            debt: lastHealth.userDebt.toString(),
            limit: lastHealth.limit.toString(),
          }
        : null,
      risk: risk
        ? { ltv: risk.ltv, toLiq: risk.toLiquidationPct, liqLtv: risk.liquidationLtv }
        : null,
    };
  }

  // ── SHORT ────────────────────────────────────────────────────────────
  if (SIDE === "short" || SIDE === "both") {
    const poker = Keypair.generate();
    const pumper = Keypair.generate();
    const victim = Keypair.generate();
    const liquidator = Keypair.generate();
    const fSol = (await connection.getBalance(funder.publicKey)) / 1e9;
    await fund(poker, 0.05);
    await fund(victim, Math.min(0.16, fSol * 0.22));
    await fund(liquidator, 0.05);
    await fund(pumper, Math.min(0.35, Math.max(0.14, fSol * 0.45)));

    // Thin pool first so pumps move price hard, then open short.
    await whaleDump(0.35);
    for (let i = 0; i < 3; i++) {
      await pokeEma(poker);
      await sleep(1200);
    }

    // Short uses TOKEN margin — buy project tokens first, then open.
    let snap0 = await snapFor(victim.publicKey);
    const vBal = (await connection.getBalance(victim.publicKey)) / 1e9;
    const buySol = Math.min(0.06, Math.max(0.03, vBal * 0.4));
    await sendOmnipairSwapTx({
      connection,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wallet: walletOf(victim) as any,
      snapshot: snap0,
      side: "buy",
      amountUi: buySol,
      slippagePercent: 20,
    });
    await sleep(800);
    snap0 = await snapFor(victim.publicKey);
    const lev = poolMaxLeverage(Number(snap0.reserveSolRaw) / 1e9);
    const ata = getAssociatedTokenAddressSync(mintPk, victim.publicKey, true);
    const tokBal = await connection.getTokenAccountBalance(ata).catch(() => null);
    const tokens = Number(tokBal?.value.uiAmountString || "0");
    const marginUi = Math.max(tokens * 0.75, 1);
    if (!(marginUi > 1)) throw new Error(`short needs token margin, have ${tokens}`);
    const opened = await sendOmnipairLeverageStepTx({
      connection,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wallet: walletOf(victim) as any,
      snapshot: snap0,
      direction: "short",
      marginUi,
      leverage: lev,
      slippagePercent: 30,
    });
    console.log("SHORT opened", { buySol, tokens, marginUi, lev, sigs: opened.sigs });

    await pumpBuys(pumper, 5);
    // Keep price elevated while EMA catches up (directional rises slowly).
    let liquidated: string | null = null;
    let lastHealth: Awaited<ReturnType<typeof chainHealth>> | null = null;
    for (let i = 0; i < 14 && !liquidated; i++) {
      await pokeEma(poker);
      await sleep(2500);
      if (i % 2 === 1) await pumpBuys(pumper, 1);
      lastHealth = await chainHealth(victim.publicKey, "short");
      console.log(`SHORT health#${i}`, {
        ratio: +lastHealth.ratio.toFixed(4),
        liquidatable: lastHealth.liquidatable,
        debt: lastHealth.userDebt.toString(),
        limit: lastHealth.limit.toString(),
      });
      try {
        const r = await tryLiq(victim.publicKey, liquidator, NATIVE_MINT);
        liquidated = r.signature;
        console.log("SHORT LIQUIDATED", r.signature);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const m = msg.match(/Left: (\d+)[\s\S]*Right: (\d+)/);
        if (m) console.warn("onchain", { left: m[1], right: m[2] });
        else console.warn("SHORT liquidate:", msg.slice(0, 140));
        if (!/0x178d|NotUndercollateralized/i.test(msg)) throw e;
      }
    }

    results.short = {
      ok: Boolean(liquidated),
      liquidated,
      victim: victim.publicKey.toBase58(),
      health: lastHealth
        ? {
            ratio: lastHealth.ratio,
            liquidatable: lastHealth.liquidatable,
            debt: lastHealth.userDebt.toString(),
            limit: lastHealth.limit.toString(),
          }
        : null,
    };
  }

  const longOk =
    SIDE === "short" ? true : Boolean((results.long as { ok?: boolean })?.ok);
  const shortOk =
    SIDE === "long" ? true : Boolean((results.short as { ok?: boolean })?.ok);
  results.ok = longOk && shortOk;
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  process.exit(results.ok ? 0 : 1);
}

main().catch(e => {
  fs.writeFileSync(
    OUT,
    JSON.stringify(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      null,
      2
    )
  );
  console.error(e);
  process.exit(1);
});
