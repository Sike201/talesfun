/**
 * Finish LONG liquidation against an existing victim:
 * consolidate leftover tokens → dump → poke/wait for symmetric EMA → liquidate.
 *
 * VICTIM=<pubkey> optional; else uses self-liquidate-proof.json long.victim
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
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { AnchorProvider, Program } from "@coral-xyz/anchor";
import { IDL as OmnipairIdl } from "@omnipair/program-interface";
import type { Omnipair } from "@omnipair/program-interface";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  deriveOmnipairUserPosition,
  sendOmnipairLiquidateTx,
} from "../src/lib/omnipairLending";
import { OMNIPAIR_PROGRAM_ID } from "../src/lib/omnipairProgram";

const ROOT = path.resolve(__dirname, "..");
const meta = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".e2e-tmp/talesfun-test-mint.json"), "utf8")
) as { mint: string; gammPool: string };
const proofPath = path.join(ROOT, ".e2e-tmp/self-liquidate-proof.json");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";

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

function bn(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (v && typeof v === "object" && typeof (v as { toString: () => string }).toString === "function") {
    const s = (v as { toString: () => string }).toString();
    if (/^\d+$/.test(s)) return BigInt(s);
  }
  return 0n;
}

function extractKeypairs(raw: unknown): Keypair[] {
  const out: Keypair[] = [];
  const push = (s: unknown) => {
    if (!Array.isArray(s) || typeof s[0] !== "number") return;
    try {
      out.push(Keypair.fromSecretKey(Uint8Array.from(s as number[])));
    } catch {
      /* ignore */
    }
  };
  if (Array.isArray(raw) && typeof raw[0] === "number") {
    push(raw);
    return out;
  }
  if (Array.isArray(raw)) {
    for (const row of raw) {
      if (row && typeof row === "object") {
        const r = row as Record<string, unknown>;
        push(r.secret ?? r.secretKey);
      } else push(row);
    }
    return out;
  }
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    push(o.secret ?? o.secretKey);
    for (const key of ["traders", "wallets", "keys"]) {
      if (Array.isArray(o[key])) out.push(...extractKeypairs(o[key]));
    }
  }
  return out;
}

function cpOut(x: bigint, y: bigint, dx: bigint): bigint {
  if (x <= 0n || y <= 0n || dx <= 0n) return 0n;
  return (dx * y) / (x + dx);
}

async function main() {
  const prev = JSON.parse(fs.readFileSync(proofPath, "utf8")) as {
    long?: { victim?: string };
  };
  const victimStr = process.env.VICTIM || prev.long?.victim;
  if (!victimStr) throw new Error("no victim");

  const connection = new Connection(RPC, "confirmed");
  const funder = Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(
        fs.readFileSync(
          path.join(process.env.HOME!, ".config/solana/phantom.json"),
          "utf8"
        )
      )
    )
  );
  const id = Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(
        fs.readFileSync(
          path.join(process.env.HOME!, ".config/solana/id.json"),
          "utf8"
        )
      )
    )
  );
  // Prefer richer funder
  const pay =
    (await connection.getBalance(id.publicKey)) >
    (await connection.getBalance(funder.publicKey))
      ? id
      : funder;

  const whale = id;
  const liquidator = Keypair.generate();
  const poker = Keypair.generate();
  const victim = new PublicKey(victimStr);
  const mintPk = new PublicKey(meta.mint);
  const pairPk = new PublicKey(meta.gammPool);
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

  const program = new Program(
    { ...OmnipairIdl, address: OMNIPAIR_PROGRAM_ID.toBase58() } as Omnipair,
    new AnchorProvider(connection, walletOf(pay) as never, {
      commitment: "confirmed",
    })
  );

  const fund = async (kp: Keypair, sol: number) => {
    await sendAndConfirmTransaction(
      connection,
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: pay.publicKey,
          toPubkey: kp.publicKey,
          lamports: Math.floor(sol * LAMPORTS_PER_SOL),
        })
      ),
      [pay],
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

  await fund(liquidator, 0.05);
  await fund(poker, 0.06);
  if ((await connection.getBalance(whale.publicKey)) / 1e9 < 0.08) {
    await fund(whale, 0.12);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pair0: any = await (program.account as any).pair.fetch(pairPk);
  console.log({
    victim: victim.toBase58(),
    halfLife: bn(pair0.halfLife).toString(),
    fixedCf: pair0.fixedCfBps?.toString?.() ?? pair0.fixedCfBps,
    whaleTok: await tokBal(whale.publicKey),
    paySol: (await connection.getBalance(pay.publicKey)) / 1e9,
  });

  // Gather traders
  const seen = new Set<string>();
  const sellers: Keypair[] = [];
  const pushKp = (kp: Keypair) => {
    const pk = kp.publicKey.toBase58();
    if (seen.has(pk) || pk === whale.publicKey.toBase58()) return;
    seen.add(pk);
    sellers.push(kp);
  };
  const tmp = path.join(ROOT, ".e2e-tmp");
  for (const f of fs.readdirSync(tmp).filter(x => x.endsWith(".json"))) {
    try {
      for (const kp of extractKeypairs(
        JSON.parse(fs.readFileSync(path.join(tmp, f), "utf8"))
      )) {
        pushKp(kp);
      }
    } catch {
      /* ignore */
    }
  }

  const whaleAta = getAssociatedTokenAddressSync(mintPk, whale.publicKey, true);
  await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(
        pay.publicKey,
        whaleAta,
        whale.publicKey,
        mintPk
      )
    ),
    [pay],
    { commitment: "confirmed" }
  );

  // Consolidate tokens → whale
  for (const kp of sellers) {
    const tokens = await tokBal(kp.publicKey);
    if (tokens < 25_000) continue;
    const sol = (await connection.getBalance(kp.publicKey)) / 1e9;
    if (sol < 0.01) {
      const pSol = (await connection.getBalance(pay.publicKey)) / 1e9;
      if (pSol < 0.03) break;
      await fund(kp, 0.012);
    }
    try {
      const fromAta = getAssociatedTokenAddressSync(mintPk, kp.publicKey, true);
      const raw = BigInt(
        (await connection.getTokenAccountBalance(fromAta)).value.amount
      );
      if (raw <= 0n) continue;
      await sendAndConfirmTransaction(
        connection,
        new Transaction().add(
          createTransferInstruction(
            fromAta,
            whaleAta,
            kp.publicKey,
            raw,
            [],
            TOKEN_PROGRAM_ID
          )
        ),
        [kp],
        { commitment: "confirmed" }
      );
      console.log(
        "consolidated",
        kp.publicKey.toBase58().slice(0, 8),
        Math.floor(tokens)
      );
    } catch (e) {
      console.warn(
        "consol fail",
        kp.publicKey.toBase58().slice(0, 8),
        e instanceof Error ? e.message.slice(0, 80) : e
      );
    }
  }

  console.log("whale tokens after consol", Math.floor(await tokBal(whale.publicKey)));

  // Dump hard
  let left = await tokBal(whale.publicKey);
  for (let i = 0; i < 18 && left > 100_000; i++) {
    try {
      const snap = await fetchOmnipairPoolSnapshot(
        connection,
        meta.gammPool,
        meta.mint,
        whale.publicKey
      );
      if (!snap.ok) break;
      const reserveTok =
        Number(snap.data.reserveProjectRaw) /
        10 ** Math.max(0, snap.data.projectTokenDecimals || 6);
      const chunk = Math.min(left * 0.45, Math.max(200_000, reserveTok * 0.09));
      await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: walletOf(whale) as any,
        snapshot: snap.data,
        side: "sell",
        amountUi: chunk,
        slippagePercent: 55,
      });
      left = await tokBal(whale.publicKey);
      console.log("dump", i, Math.floor(chunk), "left", Math.floor(left));
    } catch (e) {
      console.warn("dump fail", e instanceof Error ? e.message.slice(0, 100) : e);
      break;
    }
    await sleep(500);
  }

  const health = async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pair: any = await (program.account as any).pair.fetch(pairPk);
    const [posPda] = deriveOmnipairUserPosition(pairPk, victim);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pos: any = await (program.account as any).userPosition.fetchNullable(
      posPda
    );
    if (!pos) return null;
    const reserve0 = bn(pair.reserve0);
    const reserve1 = bn(pair.reserve1);
    const coll1 = bn(pos.collateral1);
    const debt0Shares = bn(pos.debt0Shares);
    const totalDebt0 = bn(pair.totalDebt0);
    const totalDebt0Shares = bn(pair.totalDebt0Shares);
    const userDebt =
      totalDebt0Shares > 0n
        ? (debt0Shares * totalDebt0 + (totalDebt0Shares - 1n)) / totalDebt0Shares
        : 0n;
    const cfBps = Number(pos.collateral1LiquidationCfBps || 0);
    const vImpact = cpOut(reserve1, reserve0, coll1);
    const limitSpot = (vImpact * BigInt(cfBps)) / 10000n;
    const spot = Number(reserve0) / Math.max(1, Number(reserve1));
    const emaStruct = pair.lastPrice1Ema || pair.last_price1_ema;
    return {
      userDebt,
      limitSpot,
      ratioSpot: Number(userDebt) / Math.max(1, Number(limitSpot)),
      spot,
      emaSym: bn(emaStruct?.symmetric ?? emaStruct).toString(),
      emaDir: bn(emaStruct?.directional).toString(),
      halfLife: bn(pair.halfLife).toString(),
      reserveSol: Number(reserve0) / 1e9,
      cfBps,
    };
  };

  const poke = async () => {
    const bal = (await connection.getBalance(poker.publicKey)) / 1e9;
    if (bal < 0.025) await fund(poker, 0.04);
    const snap = await fetchOmnipairPoolSnapshot(
      connection,
      meta.gammPool,
      meta.mint,
      poker.publicKey
    );
    if (!snap.ok) return;
    const amt = Math.min(
      0.01,
      ((await connection.getBalance(poker.publicKey)) / 1e9) * 0.25
    );
    if (amt < 0.004) return;
    await sendOmnipairSwapTx({
      connection,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wallet: walletOf(poker) as any,
      snapshot: snap.data,
      side: "buy",
      amountUi: amt,
      slippagePercent: 40,
    });
    await sleep(500);
    const t = await tokBal(poker.publicKey);
    if (t > 500) {
      const snap2 = await fetchOmnipairPoolSnapshot(
        connection,
        meta.gammPool,
        meta.mint,
        poker.publicKey
      );
      if (!snap2.ok) return;
      await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: walletOf(poker) as any,
        snapshot: snap2.data,
        side: "sell",
        amountUi: t * 0.98,
        slippagePercent: 55,
      });
    }
  };

  let liquidated: string | null = null;
  let last: Awaited<ReturnType<typeof health>> = null;
  const maxRounds = Number(process.env.LIQ_ROUNDS || "40");
  for (let i = 0; i < maxRounds && !liquidated; i++) {
    await poke();
    await sleep(3000);
    last = await health();
    if (!last) throw new Error("position gone");
    console.log(`health#${i}`, {
      ratioSpot: +last.ratioSpot.toFixed(4),
      debt: last.userDebt.toString(),
      limitSpot: last.limitSpot.toString(),
      emaSym: last.emaSym,
      emaDir: last.emaDir,
      reserveSol: +last.reserveSol.toFixed(4),
    });

    try {
      const snap = await fetchOmnipairPoolSnapshot(
        connection,
        meta.gammPool,
        meta.mint,
        null
      );
      if (!snap.ok) throw new Error(snap.message);
      const r = await sendOmnipairLiquidateTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: walletOf(liquidator) as any,
        snapshot: snap.data,
        positionOwner: victim,
        collateralMint: mintPk,
      });
      liquidated = r.signature;
      console.log("LONG LIQUIDATED", r.signature);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const m = msg.match(/Left: (\d+)[\s\S]*Right: (\d+)/);
      if (m) {
        const leftN = Number(m[1]);
        const rightN = Number(m[2]);
        console.warn("onchain", {
          left: m[1],
          right: m[2],
          ratio: +(leftN / rightN).toFixed(4),
        });
      } else {
        console.warn("liq", msg.slice(0, 160));
      }
      if (!/0x178d|NotUndercollateralized/i.test(msg)) throw e;
    }
  }

  const out = {
    ...prev,
    at: new Date().toISOString(),
    long: {
      ...(prev as { long?: object }).long,
      ok: Boolean(liquidated),
      liquidated,
      victim: victim.toBase58(),
      finish: last
        ? {
            ratioSpot: last.ratioSpot,
            debt: last.userDebt.toString(),
            limitSpot: last.limitSpot.toString(),
            emaSym: last.emaSym,
            emaDir: last.emaDir,
            halfLife: last.halfLife,
          }
        : null,
      note: liquidated
        ? "Liquidate IX succeeded after EMA catch-up"
        : "EMA lag: liquidate uses symmetric EMA only; keep waiting/poking",
    },
    ok: Boolean(liquidated),
  };
  fs.writeFileSync(proofPath, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  process.exit(liquidated ? 0 : 1);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
