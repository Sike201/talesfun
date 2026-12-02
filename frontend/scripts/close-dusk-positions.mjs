import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { Dusk } from "@omnipair/dusk-sdk";
import { AnchorProvider } from "@coral-xyz/anchor";
import fs from "fs";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  sendDuskCloseLeverageTx,
  sendDuskCloseBorrowTx,
} from "../src/lib/duskMarket.ts";

async function main() {
  const secret = JSON.parse(
    fs.readFileSync(process.env.HOME + "/.config/solana/phantom.json", "utf8")
  );
  const kp = Keypair.fromSecretKey(Uint8Array.from(secret));
  const connection = new Connection(
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL,
    "confirmed"
  );
  const wallet = {
    publicKey: kp.publicKey,
    signTransaction: async tx => {
      if (typeof tx.sign === "function" && !tx.partialSign) tx.sign([kp]);
      else tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async txs => {
      for (const t of txs) {
        if (typeof t.sign === "function" && !t.partialSign) t.sign([kp]);
        else t.partialSign(kp);
      }
      return txs;
    },
  };
  const market = new PublicKey(
    process.env.REUSE_MARKET ||
      "2xbVr3QrJyXsWewGEKD6R6dJnkGNXgXvHzHy1fK5aXz7"
  );
  const mint =
    process.env.REUSE_MINT || "8GqC3VsW5prEhqfKBCspN546ALoVERhGmMYJHnZkZESk";
  const dusk = new Dusk({
    provider: new AnchorProvider(connection, wallet, {
      commitment: "confirmed",
    }),
    programId: new PublicKey(process.env.DUSK_PROGRAM_ID),
  });
  const snap = await fetchOmnipairPoolSnapshot(
    connection,
    market.toBase58(),
    mint,
    kp.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);

  const all = await dusk.program.account.leveragePosition.all();
  const mine = all.filter(
    p =>
      p.account.owner?.equals?.(kp.publicKey) &&
      p.account.market?.equals?.(market)
  );
  console.log("closing", mine.length, "leverage positions");
  for (const p of mine) {
    const debtAsset = p.account.debtAsset; // 0 base / 1 quote
    const direction = debtAsset === 1 ? "long" : "short";
    try {
      const r = await sendDuskCloseLeverageTx({
        connection,
        wallet,
        snapshot: snap.data,
        direction,
        positionId: p.account.positionId,
        slippagePercent: 40,
      });
      console.log("closed", direction, p.account.positionId.toBase58().slice(0, 8), r.signature);
    } catch (e) {
      console.log(
        "fail close",
        direction,
        p.account.positionId.toBase58().slice(0, 8),
        e.message?.match(/Error Code: \w+/)?.[0] || e.message?.slice(0, 80)
      );
    }
  }

  try {
    const borrows = await dusk.program.account.borrowPosition.all();
    const myB = borrows.filter(
      p =>
        p.account.owner?.equals?.(kp.publicKey) &&
        p.account.market?.equals?.(market)
    );
    console.log("closing", myB.length, "borrows");
    for (const b of myB) {
      // positionId is the seed pubkey stored on the account — NOT the PDA address.
      const seed =
        b.account.positionId ??
        b.account.position_id ??
        null;
      if (!seed) {
        console.log(
          "borrow skip (no positionId seed)",
          b.publicKey.toBase58().slice(0, 8)
        );
        continue;
      }
      try {
        const r = await sendDuskCloseBorrowTx({
          connection,
          wallet,
          snapshot: snap.data,
          positionId: seed instanceof PublicKey ? seed : new PublicKey(seed),
        });
        console.log(
          "borrow closed",
          seed.toBase58?.()?.slice(0, 8) || String(seed).slice(0, 8),
          r.signature || r
        );
      } catch (e) {
        console.log(
          "borrow fail",
          seed.toBase58?.()?.slice(0, 8) || String(seed).slice(0, 8),
          e.message?.match(/Error Code: \w+/)?.[0] || e.message?.slice(0, 120)
        );
      }
    }
  } catch (e) {
    console.log("borrow enum fail", e.message?.slice(0, 80));
  }

  console.log("bal", (await connection.getBalance(kp.publicKey)) / 1e9);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
