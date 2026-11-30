/**
 * Quiet EMA wait → liquidate.
 * No buy/sell pokes (those re-inflate price). Just sleep so pair.update()
 * during liquidate advances the 1h symmetric EMA toward spot.
 *
 *   VICTIM=... SLEEP_SEC=120 MAX_HOURS=5 npx tsx --env-file=.env.local scripts/devnet-e2e-wait-liquidate-long.ts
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
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairLiquidateTx } from "../src/lib/omnipairLending";

const ROOT = path.resolve(__dirname, "..");
const meta = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".e2e-tmp/talesfun-test-mint.json"), "utf8")
);
const proofPath = path.join(ROOT, ".e2e-tmp/self-liquidate-proof.json");
const OUT = path.join(ROOT, ".e2e-tmp/wait-liquidate-long-proof.json");
const SLEEP_SEC = Number(process.env.SLEEP_SEC || "120");
const MAX_HOURS = Number(process.env.MAX_HOURS || "5");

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

async function main() {
  const prev = JSON.parse(fs.readFileSync(proofPath, "utf8")) as {
    long?: { victim?: string };
  };
  const victimStr =
    process.env.VICTIM || prev.long?.victim ||
    "5ndysdkK11BNt3HYMVTLV3SJgp2cqqw11E7DDu8moccg";
  const victim = new PublicKey(victimStr);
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
  const liquidator = Keypair.generate();
  await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: funder.publicKey,
        toPubkey: liquidator.publicKey,
        lamports: Math.floor(0.05 * LAMPORTS_PER_SOL),
      })
    ),
    [funder],
    { commitment: "confirmed" }
  );

  const deadline = Date.now() + MAX_HOURS * 3600_000;
  let round = 0;
  let liquidated: string | null = null;
  let last: { left?: string; right?: string; ratio?: number } = {};

  console.log({
    victim: victim.toBase58(),
    sleepSec: SLEEP_SEC,
    maxHours: MAX_HOURS,
  });

  while (Date.now() < deadline && !liquidated) {
    round++;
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
        collateralMint: new PublicKey(meta.mint),
      });
      liquidated = r.signature;
      console.log("LONG LIQUIDATED", r.signature);
      break;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const m = msg.match(/Left: (\d+)[\s\S]*Right: (\d+)/);
      if (m) {
        const left = Number(m[1]);
        const right = Number(m[2]);
        last = { left: m[1], right: m[2], ratio: left / right };
        console.log(`wait#${round}`, {
          ...last,
          minsLeft: +((deadline - Date.now()) / 60000).toFixed(1),
        });
      } else {
        console.warn("err", msg.slice(0, 200));
        const retryable =
          /0x178d|NotUndercollateralized|fetch failed|ECONNRESET|ETIMEDOUT|429|503|socket|network/i.test(
            msg
          );
        if (!retryable) throw e;
      }
    }
    await new Promise(r => setTimeout(r, SLEEP_SEC * 1000));
  }

  const proof = {
    ok: Boolean(liquidated),
    liquidated,
    victim: victim.toBase58(),
    rounds: round,
    last,
    at: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(proof, null, 2));
  if (liquidated) {
    const merged = {
      ...prev,
      at: proof.at,
      long: { ...(prev.long || {}), ok: true, liquidated, wait: proof },
      ok: true,
    };
    fs.writeFileSync(proofPath, JSON.stringify(merged, null, 2));
  }
  console.log(JSON.stringify(proof, null, 2));
  process.exit(liquidated ? 0 : 1);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
