import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import fs from "fs";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState.ts";
import {
  sendDuskOpenLeverageTx,
  sendDuskCloseLeverageTx,
} from "../src/lib/duskMarket.ts";
import { maxLeverageFromBorrowHeadroom } from "../src/lib/leverageSizePreview.ts";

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
  const market =
    process.env.REUSE_MARKET ||
    "2xbVr3QrJyXsWewGEKD6R6dJnkGNXgXvHzHy1fK5aXz7";
  const mint =
    process.env.REUSE_MINT || "8GqC3VsW5prEhqfKBCspN546ALoVERhGmMYJHnZkZESk";
  let snap = await fetchOmnipairPoolSnapshot(
    connection,
    market,
    mint,
    kp.publicKey
  );
  if (!snap.ok) throw new Error(snap.message);
  console.log(
    "spot",
    snap.data.spotPriceSol,
    "cashSol",
    Number(snap.data.cashReserveSolRaw) / 1e9,
    "levQuote",
    snap.data.leverageQuoteCollateralSol
  );

  const tinyM = 0.008;
  const fatM = 0.06;
  const tinyMax = maxLeverageFromBorrowHeadroom({
    direction: "long",
    marginUi: tinyM,
    snapshot: snap.data,
    protocol: "dusk",
  });
  const fatMax = maxLeverageFromBorrowHeadroom({
    direction: "long",
    marginUi: fatM,
    snapshot: snap.data,
    protocol: "dusk",
  });
  console.log({ tinyMax, fatMax, ok: tinyMax > fatMax });

  for (const [label, margin, lev] of [
    ["tiny", tinyM, tinyMax],
    ["fat", fatM, fatMax],
  ]) {
    snap = await fetchOmnipairPoolSnapshot(
      connection,
      market,
      mint,
      kp.publicKey
    );
    if (!snap.ok) throw new Error(snap.message);
    try {
      const r = await sendDuskOpenLeverageTx({
        connection,
        wallet,
        snapshot: snap.data,
        direction: "long",
        marginUi: margin,
        leverage: Math.max(1.15, lev),
        slippagePercent: 30,
      });
      console.log(label, "OPEN OK", "lev", lev, r.sigs[0]);
      try {
        await sendDuskCloseLeverageTx({
          connection,
          wallet,
          snapshot: snap.data,
          direction: "long",
          positionId: new PublicKey(r.positionId),
          slippagePercent: 30,
        });
        console.log(label, "CLOSE OK");
      } catch (e) {
        console.log(label, "CLOSE FAIL", e.message?.slice(0, 100));
      }
    } catch (e) {
      console.log(
        label,
        "OPEN FAIL",
        e.message?.match(/Error Code: \w+/)?.[0] || e.message?.slice(0, 100)
      );
    }
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
