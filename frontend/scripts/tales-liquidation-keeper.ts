/**
 * Standalone Tales Omnipair V1 Liquidation Keeper CLI.
 *
 * Usage:
 *   npx tsx scripts/tales-liquidation-keeper.ts --pair <PAIR> --mint <MINT> --once [--dry-run]
 *   npx tsx scripts/tales-liquidation-keeper.ts --pair <PAIR> --mint <MINT> --interval 15000
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { scanAndLiquidatePair } from "../src/lib/omnipairLiquidationKeeper";

function loadEnv() {
  const p = path.resolve(__dirname, "../.env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    if (!process.env[k]) process.env[k] = v;
  }
}

loadEnv();

function arg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const pair = arg("--pair", "9yeaAQd52QtLqbNCTdnAu8YkE627GsfPqeWR647yrYzg")!;
const mint = arg("--mint", "9VhC6TeLC82h6Zb4CRqgUfstkPFCnU4Ds9nbw6tVqeZz")!;
const once = process.argv.includes("--once");
const dryRun = process.argv.includes("--dry-run");
const intervalMs = Number(arg("--interval", "15000"));

function kpWallet(kp: Keypair): AnchorWallet {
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

async function runPass(connection: Connection, wallet: AnchorWallet) {
  const snapRes = await fetchOmnipairPoolSnapshot(connection, pair, mint, null);
  if (!snapRes.ok) {
    console.error("[keeper] snapshot error:", snapRes.message);
    return;
  }
  const pass = await scanAndLiquidatePair({
    connection,
    keeperWallet: wallet,
    snapshot: snapRes.data,
    dryRun,
  });
  console.log(
    `[keeper] pair=${pair.slice(0, 8)}… halfLifeMs=${pass.halfLifeMs} dumped=${pass.directionalDumped} scanned=${pass.scannedPositions} activeDebt=${pass.activeDebtPositions} liquidated=${pass.liquidated.length}`
  );
  for (const h of pass.healthReports) {
    console.log(
      `  pos ${h.owner.slice(0, 8)}… [${h.side}] LTV=${h.ltvPct.toFixed(1)}% / ${h.liquidationLtvPct.toFixed(0)}% HF=${h.healthFactor.toFixed(3)} ${h.liquidatableBySpot ? "⚠️ UNDERWATER" : "ok"}`
    );
  }
  for (const l of pass.liquidated) {
    console.log(`  🔥 LIQUIDATED ${l.owner.slice(0, 8)}… [${l.side}] sig=${l.signature}`);
  }
  for (const s of pass.skipped) {
    console.log(`  ⏭️  skipped ${s.owner.slice(0, 8)}… [${s.side}]: ${s.reason}`);
  }
}

async function main() {
  const rpc =
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const keeperRaw = process.env.OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON;
  if (!keeperRaw) throw new Error("Missing OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON");
  const keeper = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(keeperRaw)));
  const connection = new Connection(rpc, "confirmed");
  const wallet = kpWallet(keeper);

  console.log(
    `[keeper] starting Tales Omnipair V1 liquidation keeper | signer=${keeper.publicKey.toBase58()} | dryRun=${dryRun}`
  );
  await runPass(connection, wallet);
  if (once) return;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await new Promise(r => setTimeout(r, intervalMs));
    await runPass(connection, wallet);
  }
}

main().catch(e => {
  console.error("FATAL:", e);
  process.exit(1);
});
