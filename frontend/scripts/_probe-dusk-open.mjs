/**
 * Probe Dusk open_leverage simulation (no broadcast).
 * npx tsx --env-file=.env.local scripts/_probe-dusk-open.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  getReadOnlyProgram,
  getTokenStatePDA,
  tokenStateToToken,
} from "../src/lib/program.ts";
import { sendDuskOpenLeverageTx } from "../src/lib/duskMarket.ts";
import { sendOmnipairLeverageStepTx } from "../src/lib/omnipairLending.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MINT =
  process.env.MINT || "vgACbDyQWY6hK3rK2WDxfc2PbGNnTTKvKAjwgsS11Ez";
const MARGIN = Number(process.env.MARGIN_SOL || "0.02");
const LEV = Number(process.env.LEV || "1.5");

function loadExc() {
  const secret = JSON.parse(
    fs.readFileSync(
      path.join(process.env.HOME, ".config/solana/phantom.json"),
      "utf8"
    )
  );
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

function walletFromKp(kp) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async tx => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async txs => {
      txs.forEach(t => t.partialSign(kp));
      return txs;
    },
  };
}

async function main() {
  const kp = loadExc();
  const connection = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL,
    "confirmed"
  );
  const wallet = walletFromKp(kp);
  const program = getReadOnlyProgram(connection);
  const [pda] = getTokenStatePDA(new PublicKey(MINT));
  const state = await program.account.tokenState.fetch(pda);
  const token = tokenStateToToken(state, MINT);
  if (!token.gammPool) throw new Error("no gamm pool");

  const snap = await fetchOmnipairPoolSnapshot(
    connection,
    token.gammPool,
    MINT,
    kp.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);

  console.log({
    protocol: snap.data.protocol,
    pair: snap.data.pair.toBase58(),
    spot: snap.data.spotPriceSol,
    margin: MARGIN,
    lev: LEV,
  });

  const direction = process.env.DIR === "short" ? "short" : "long";
  const dryOnly = process.env.DRY !== "0";

  if (snap.data.protocol === "dusk") {
    const fn = sendDuskOpenLeverageTx;
    const r = await fn({
      connection,
      wallet,
      snapshot: snap.data,
      direction,
      marginUi: MARGIN,
      leverage: LEV,
      slippagePercent: 15,
    });
    console.log("DUSK OPEN OK", r);
    return;
  }

  if (dryOnly) {
    const dry = await sendOmnipairLeverageStepTx({
      connection,
      wallet,
      snapshot: snap.data,
      direction,
      marginUi: MARGIN,
      leverage: LEV,
      slippagePercent: 15,
      dryRun: true,
    });
    console.log("V1 dryRun", dry);
    return;
  }

  const opened = await sendOmnipairLeverageStepTx({
    connection,
    wallet,
    snapshot: snap.data,
    direction,
    marginUi: MARGIN,
    leverage: LEV,
    slippagePercent: 15,
  });
  console.log("V1 OPEN OK", opened);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});