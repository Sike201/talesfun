/**
 * Sell a chunk of graduated inventory (E2E mint) into Omnipair to raise payer SOL
 * above the graduation threshold, then exit.
 *
 *   npx tsx --env-file=.env.local scripts/devnet-raise-sol-for-traction.ts
 */
import fs from "node:fs";
import path from "node:path";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  getReadOnlyProgram,
  getTokenStatePDA,
  tokenStateToToken,
} from "../src/lib/program";

const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const TARGET_SOL = Number(process.env.RAISE_TARGET_SOL || "8.5");
const MINT =
  process.env.RAISE_MINT ||
  "E2ETQHyxfb223BYgoVzbTBtoVLLU91NXhfoRaWUesmtt";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const payer = Keypair.fromSecretKey(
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
    publicKey: payer.publicKey,
    signTransaction: async <T extends Transaction>(tx: T) => {
      tx.partialSign(payer);
      return tx;
    },
    signAllTransactions: async <T extends Transaction>(txs: T[]) => {
      txs.forEach((t) => t.partialSign(payer));
      return txs;
    },
  };

  const mint = new PublicKey(MINT);
  const program = getReadOnlyProgram(connection);
  const [pda] = getTokenStatePDA(mint);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await (program.account as any).tokenState.fetch(pda);
  const token = tokenStateToToken(state, MINT);
  if (!token.gammPool) throw new Error("mint has no gamm pool");

  const ata = getAssociatedTokenAddressSync(mint, payer.publicKey, true);
  let bal = await connection.getBalance(payer.publicKey);
  let tok = Number(
    (await connection.getTokenAccountBalance(ata)).value.uiAmountString || "0"
  );
  console.log("start", {
    sol: bal / 1e9,
    tokens: tok,
    targetSol: TARGET_SOL,
    pool: token.gammPool,
  });

  let sells = 0;
  while (bal / 1e9 < TARGET_SOL && tok > 50_000 && sells < 25) {
    const snap = await fetchOmnipairPoolSnapshot(
      connection,
      token.gammPool,
      MINT,
      payer.publicKey
    );
    if (!snap.ok) throw new Error(snap.message);
    const reserveSol = Number(snap.data.reserveSolRaw) / 1e9;
    // Keep pool healthy — don't drain more than ~12% of reserve per sell.
    const maxSolOut = Math.max(0.05, reserveSol * 0.12);
    const spot = snap.data.spotPriceSol || 0;
    const roughTokForMax =
      spot > 0 ? (maxSolOut / spot) * 0.85 : Math.min(tok * 0.04, 2_000_000);
    const sellUi = Math.min(tok * 0.08, Math.max(80_000, roughTokForMax));
    try {
      const r = await sendOmnipairSwapTx({
        connection,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wallet: wallet as any,
        snapshot: snap.data,
        side: "sell",
        amountUi: sellUi,
        slippagePercent: 25,
      });
      sells += 1;
      bal = await connection.getBalance(payer.publicKey);
      tok = Number(
        (await connection.getTokenAccountBalance(ata)).value.uiAmountString ||
          "0"
      );
      console.log("SELL OK", {
        sells,
        sellUi: sellUi.toFixed(0),
        sig: r.signature.slice(0, 12),
        sol: (bal / 1e9).toFixed(4),
        tokensLeft: tok.toFixed(0),
      });
    } catch (e) {
      console.warn(
        "SELL FAIL",
        e instanceof Error ? e.message.slice(0, 180) : e
      );
      await sleep(1200);
    }
    await sleep(500);
  }

  // Omnipair sells credit WSOL ATA — unwrap to native SOL for graduation funding.
  const wsolAta = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    payer.publicKey,
    true
  );
  const wsolInfo = await connection.getAccountInfo(wsolAta);
  if (wsolInfo) {
    const closeTx = new Transaction().add(
      createCloseAccountInstruction(
        wsolAta,
        payer.publicKey,
        payer.publicKey,
        [],
        TOKEN_PROGRAM_ID
      )
    );
    const closeSig = await sendAndConfirmTransaction(
      connection,
      closeTx,
      [payer],
      { commitment: "confirmed" }
    );
    console.log("unwrapped WSOL", closeSig.slice(0, 12));
    bal = await connection.getBalance(payer.publicKey);
  }

  console.log(
    JSON.stringify(
      {
        ok: bal / 1e9 >= TARGET_SOL,
        sells,
        sol: bal / 1e9,
        tokens: tok,
        targetSol: TARGET_SOL,
      },
      null,
      2
    )
  );
  if (bal / 1e9 < TARGET_SOL) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
