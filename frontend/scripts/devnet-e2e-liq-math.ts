/**
 * Dump Omnipair pair EMA + replicate liquidate.rs health math for the open long victim.
 */
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { AnchorProvider, Program } from "@coral-xyz/anchor";
import { IDL as OmnipairIdl } from "@omnipair/program-interface";
import type { Omnipair } from "@omnipair/program-interface";
import {
  fetchOmnipairUserPosition,
  deriveOmnipairUserPosition,
} from "../src/lib/omnipairLending";
import { OMNIPAIR_PROGRAM_ID } from "../src/lib/omnipairProgram";

const ROOT = path.resolve(__dirname, "..");
const meta = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".e2e-tmp/talesfun-test-mint.json"), "utf8")
);
const proof = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".e2e-tmp/self-liquidate-proof.json"), "utf8")
);

function bn(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (v && typeof v === "object") {
    const o = v as { toString?: () => string; words?: unknown };
    // Anchor BN / BN.js
    if (typeof o.toString === "function") {
      const s = o.toString();
      if (/^\d+$/.test(s)) return BigInt(s);
    }
  }
  return 0n;
}

function cpOut(x: bigint, y: bigint, dx: bigint): bigint {
  if (x <= 0n || y <= 0n || dx <= 0n) return 0n;
  return (dx * y) / (x + dx);
}

async function main() {
  const connection = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL!,
    "confirmed"
  );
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
  const wallet = {
    publicKey: funder.publicKey,
    signTransaction: async <T extends Transaction>(tx: T) => {
      tx.partialSign(funder);
      return tx;
    },
    signAllTransactions: async <T extends Transaction>(txs: T[]) => {
      txs.forEach(t => t.partialSign(funder));
      return txs;
    },
  };

  const program = new Program(
    { ...OmnipairIdl, address: OMNIPAIR_PROGRAM_ID.toBase58() } as Omnipair,
    new AnchorProvider(connection, wallet as never, { commitment: "confirmed" })
  );
  const pairPk = new PublicKey(meta.gammPool);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pair: any = await (program.account as any).pair.fetch(pairPk);
  const victim = new PublicKey(proof.long.victim);
  const [posPda] = deriveOmnipairUserPosition(pairPk, victim);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pos: any = await (program.account as any).userPosition.fetch(posPda);

  const reserve0 = bn(pair.reserve0);
  const reserve1 = bn(pair.reserve1);
  const coll1 = bn(pos.collateral1);
  const debt0Shares = bn(pos.debt0Shares ?? pos.debt0_shares);
  const totalDebt0 = bn(pair.totalDebt0 ?? pair.total_debt0);
  const totalDebt0Shares = bn(pair.totalDebt0Shares ?? pair.total_debt0_shares);
  const userDebt =
    totalDebt0Shares > 0n ? (debt0Shares * totalDebt0) / totalDebt0Shares : 0n;
  const cfBps = Number(
    pos.collateral1LiquidationCfBps ?? pos.collateral1_liquidation_cf_bps ?? 0
  );

  // Pull every price-ish field we can.
  const priceFields: Record<string, string> = {};
  for (const k of Object.keys(pair)) {
    if (/ema|price|nad|last/i.test(k)) {
      priceFields[k] = bn(pair[k]).toString();
    }
  }
  console.log("pair keys", Object.keys(pair).sort().join(", "));

  // Spot mid from reserves (token1 per token0? token0=WSOL, token1=project)
  // price of token1 in SOL = reserve0/reserve1
  const spotNad =
    reserve1 > 0n ? (reserve0 * 10n ** 9n) / reserve1 : 0n; // rough

  // Try common EMA field names
  const emaCandidates = [
    "emaPrice1Nad",
    "ema_price1_nad",
    "emaPrice1",
    "price1Ema",
    "lastPrice1",
  ];
  let ema1 = 0n;
  for (const k of emaCandidates) {
    if (pair[k] != null) {
      ema1 = bn(pair[k]);
      break;
    }
  }
  // Also scan
  for (const [k, v] of Object.entries(priceFields)) {
    if (/1/.test(k) && /ema|price/i.test(k) && !ema1 && /^\d+$/.test(v)) {
      ema1 = BigInt(v);
    }
  }

  // Replicate construct_virtual_reserves_at_pessimistic_price roughly:
  // k = x*y; x' = sqrt(k/P); y' = sqrt(k*P) with P = ema of collateral in debt units
  // For collateral=token1, debt=token0: P = SOL per token raw?
  const k = reserve0 * reserve1;
  // If we don't know EMA units, also compute with spot P = reserve0/reserve1
  const spotP_num = reserve0; // debt reserve
  const spotP_den = reserve1; // collateral reserve

  // Virtual at spot (identity)
  const vImpactSpot = cpOut(reserve1, reserve0, coll1);
  const limitSpot = (vImpactSpot * BigInt(cfBps)) / 10000n;

  // If EMA price is higher than spot (stale), virtual collateral reserve shrinks
  // and debt reserve grows → higher collateral value in debt units.
  // P_ema as Q64 or NAD? Print raw and try both interpretations.
  console.log(
    JSON.stringify(
      {
        victim: victim.toBase58(),
        posPda: posPda.toBase58(),
        reserve0: reserve0.toString(),
        reserve1: reserve1.toString(),
        coll1: coll1.toString(),
        userDebt: userDebt.toString(),
        cfBps,
        vImpactSpot: vImpactSpot.toString(),
        limitSpot: limitSpot.toString(),
        liquidatableSpot: userDebt >= limitSpot,
        ratioSpot: Number(userDebt) / Math.max(1, Number(limitSpot)),
        priceFields,
        ema1: ema1.toString(),
        spotNad: spotNad.toString(),
        k: k.toString(),
        spotP: `${spotP_num}/${spotP_den}`,
      },
      null,
      2
    )
  );

  const snap = await fetchOmnipairPoolSnapshot(
    connection,
    meta.gammPool,
    meta.mint,
    null
  );
  if (snap.ok) {
    const view = await fetchOmnipairUserPosition({
      connection,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wallet: wallet as any,
      snapshot: snap.data,
      owner: victim,
    });
    console.log("view debts", {
      d0: view?.debt0Raw.toString(),
      d1: view?.debt1Raw.toString(),
      c0: view?.collateral0.toString(),
      c1: view?.collateral1.toString(),
    });
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
