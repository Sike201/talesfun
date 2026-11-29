/**
 * High-traction E2E simulation:
 *  1) Create a fresh token
 *  2) Multi-trader bonding buys/sells until graduation
 *  3) Bootstrap Omnipair + sync graduation burn metrics
 *  4) Swarm post-grad Omnipair swaps (and lightly hit another live pool)
 *
 * Usage (from frontend/):
 *   STRESS_PAYER_KEYPAIR=~/.config/solana/phantom.json \
 *     npx tsx --env-file=.env.local scripts/devnet-traction-sim.ts
 *
 * Env:
 *   TRADER_COUNT=12
 *   FUND_SOL=0.35
 *   POSTGRAD_MINUTES=12
 *   POSTGRAD_ROUNDS=40
 *   CONCURRENCY=4
 *   API_BASE=http://localhost:3000
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { BN, AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import {
  PROGRAM_ID,
  getReadOnlyProgram,
  getTokenStatePDA,
  tokenStateToToken,
} from "../src/lib/program";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade";

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(ROOT, ".e2e-tmp");
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const GRADUATION_SOL = Number(process.env.NEXT_PUBLIC_GRADUATION_SOL || "5");
const TRADER_COUNT = Math.max(
  6,
  Math.min(24, Number(process.env.TRADER_COUNT || "12"))
);
const FUND_SOL = Math.max(0.12, Number(process.env.FUND_SOL || "0.35"));
const POSTGRAD_MINUTES = Math.max(
  3,
  Number(process.env.POSTGRAD_MINUTES || "12")
);
const POSTGRAD_ROUNDS = Math.max(
  10,
  Number(process.env.POSTGRAD_ROUNDS || "40")
);
const CONCURRENCY = Math.max(
  1,
  Math.min(8, Number(process.env.CONCURRENCY || "4"))
);
const API_BASE = process.env.VERIFY_API_BASE || "http://localhost:3000";
const CRON_SECRET = process.env.CRON_SECRET || "tales-local-cron";

type Stats = {
  mint: string;
  ticker: string;
  gammPool: string;
  bondingBuys: number;
  bondingSells: number;
  postBuys: number;
  postSells: number;
  fails: number;
  raisedSol: number;
  preSupplyUi: number;
  postSupplyUi: number;
  burnedUi: number;
  startedAt: string;
  finishedAt?: string;
  page?: string;
  errors: string[];
};

function log(...a: unknown[]) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadPayer(): Keypair {
  const p =
    process.env.STRESS_PAYER_KEYPAIR ||
    path.join(process.env.HOME!, ".config/solana/phantom.json");
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8")))
  );
}

function loadIdl() {
  return JSON.parse(
    fs.readFileSync(
      path.join(ROOT, "src/lib/idl/higher_launchpad.json"),
      "utf8"
    )
  );
}

function pda(seeds: Buffer[]) {
  return PublicKey.findProgramAddressSync(seeds, PROGRAM_ID);
}

function walletOf(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction>(tx: T) => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async <T extends Transaction>(txs: T[]) => {
      txs.forEach((t) => t.partialSign(kp));
      return txs;
    },
  };
}

async function confirm(connection: Connection, sig: string) {
  const start = Date.now();
  while (Date.now() - start < 120_000) {
    const { value } = await connection.getSignatureStatuses([sig], {
      searchTransactionHistory: true,
    });
    const st = value[0];
    if (st?.err) throw new Error(JSON.stringify(st.err));
    if (
      st?.confirmationStatus === "confirmed" ||
      st?.confirmationStatus === "finalized"
    ) {
      return;
    }
    await sleep(350);
  }
  throw new Error(`confirm timeout ${sig}`);
}

async function uploadLogoViaPinata(
  imagePath: string,
  meta: { name: string; ticker: string; description: string }
) {
  const jwt = process.env.PINATA_JWT;
  if (!jwt) throw new Error("PINATA_JWT missing");
  const buf = fs.readFileSync(imagePath);
  const ext = path.extname(imagePath).toLowerCase();
  const type = ext === ".png" ? "image/png" : "image/jpeg";
  const imgForm = new FormData();
  imgForm.append(
    "file",
    new Blob([buf], { type }),
    path.basename(imagePath)
  );
  const imgRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: imgForm,
  });
  const imgJson = (await imgRes.json()) as { IpfsHash?: string };
  if (!imgRes.ok || !imgJson.IpfsHash) {
    throw new Error(`pin image: ${JSON.stringify(imgJson)}`);
  }
  const imageUrl = `https://gateway.pinata.cloud/ipfs/${imgJson.IpfsHash}`;
  const metaRes = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: meta.name,
      symbol: meta.ticker,
      description: meta.description,
      image: imageUrl,
    }),
  });
  const metaJson = (await metaRes.json()) as { IpfsHash?: string };
  if (!metaRes.ok || !metaJson.IpfsHash) {
    throw new Error(`pin meta: ${JSON.stringify(metaJson)}`);
  }
  return {
    uri: `https://gateway.pinata.cloud/ipfs/${metaJson.IpfsHash}`,
    imageUrl,
  };
}

async function fundTraders(
  connection: Connection,
  payer: Keypair,
  traders: Keypair[]
) {
  const want = Math.floor(FUND_SOL * LAMPORTS_PER_SOL);
  for (let i = 0; i < traders.length; i++) {
    const t = traders[i]!;
    const bal = await connection.getBalance(t.publicKey);
    if (bal >= want * 0.9) continue;
    const topUp = want - bal;
    const left = await connection.getBalance(payer.publicKey);
    if (left < topUp + 50_000_000) {
      log(`stop funding at #${i}; payer low`, left / 1e9);
      break;
    }
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: t.publicKey,
        lamports: topUp,
      })
    );
    await sendAndConfirmTransaction(connection, tx, [payer], {
      commitment: "confirmed",
      maxRetries: 3,
    });
    log(`funded trader#${i}`, t.publicKey.toBase58().slice(0, 8), FUND_SOL);
    await sleep(200);
  }
}

async function tokenUiBalance(
  connection: Connection,
  mint: PublicKey,
  owner: PublicKey
) {
  try {
    const ata = getAssociatedTokenAddressSync(mint, owner, true);
    const bal = await connection.getTokenAccountBalance(ata, "confirmed");
    return Number(bal.value.uiAmountString || "0");
  } catch {
    return 0;
  }
}

async function syncApis(mint: string, bootstrapSignature?: string) {
  try {
    await fetch(`${API_BASE}/api/tokens/${encodeURIComponent(mint)}/sync-phase`, {
      method: "POST",
    });
  } catch {
    /* optional if local API down */
  }
  try {
    await fetch(
      `${API_BASE}/api/tokens/${encodeURIComponent(mint)}/sync-graduation`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bootstrapSignature: bootstrapSignature ?? null }),
      }
    );
  } catch {
    /* optional */
  }
  try {
    await fetch(
      `${API_BASE}/api/cron/bonding-trades?mint=${encodeURIComponent(mint)}&limit=160`,
      {
        headers: {
          Authorization: `Bearer ${CRON_SECRET}`,
          "x-cron-secret": CRON_SECRET,
        },
      }
    );
  } catch {
    /* optional */
  }
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const connection = new Connection(RPC, "confirmed");
  const payer = loadPayer();
  const payerBal = await connection.getBalance(payer.publicKey);
  log("payer", payer.publicKey.toBase58(), "SOL", payerBal / 1e9);
  log("graduation", GRADUATION_SOL, "traders", TRADER_COUNT, "fund", FUND_SOL);

  const need =
    (GRADUATION_SOL + FUND_SOL * TRADER_COUNT * 0.15 + 1.0) * LAMPORTS_PER_SOL;
  if (payerBal < need) {
    throw new Error(
      `Need ~${(need / 1e9).toFixed(2)} SOL for traction sim; have ${(payerBal / 1e9).toFixed(4)}. Run raise-sol script first.`
    );
  }

  const imgCandidates = [
    path.join(TMP, "GRAD.jpg"),
    path.join(TMP, "VOLT2622.jpg"),
    path.join(ROOT, "public", "tales-mark.png"),
  ];
  const imagePath = imgCandidates.find((p) => fs.existsSync(p));
  if (!imagePath) throw new Error("No image found for token metadata");

  const stamp = Date.now().toString().slice(-4);
  const name = `Traction ${stamp}`;
  const ticker = `TRAC${stamp}`.slice(0, 10);
  const description =
    "High-traction E2E sim — multi-trader bonding + graduated Omnipair swarm.";

  const { uri, imageUrl } = await uploadLogoViaPinata(imagePath, {
    name,
    ticker,
    description,
  });
  log("pinned", imageUrl);

  const idl = loadIdl() as { address?: string };
  idl.address = PROGRAM_ID.toBase58();
  const program = new Program(
    idl as never,
    new AnchorProvider(connection, new Wallet(payer), {
      commitment: "confirmed",
    })
  );

  const mint = Keypair.generate();
  const [tokenState] = pda([
    Buffer.from("token_state"),
    mint.publicKey.toBuffer(),
  ]);
  const [mintAuthority] = pda([
    Buffer.from("mint_authority"),
    mint.publicKey.toBuffer(),
  ]);
  const [solVault] = pda([Buffer.from("sol_vault"), mint.publicKey.toBuffer()]);
  const [platform] = pda([Buffer.from("platform")]);
  const [feeEscrow] = pda([
    Buffer.from("fee_escrow"),
    mint.publicKey.toBuffer(),
  ]);
  const [metadata] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("metadata"),
      METADATA_PROGRAM_ID.toBuffer(),
      mint.publicKey.toBuffer(),
    ],
    METADATA_PROGRAM_ID
  );
  const tokenVault = getAssociatedTokenAddressSync(
    mint.publicKey,
    solVault,
    true
  );

  log("createToken", name, ticker, mint.publicKey.toBase58());
  const createSig = await program.methods
    .createToken({
      name,
      symbol: ticker,
      uri,
      creatorFeeRecipient: payer.publicKey,
    })
    .accountsPartial({
      mint: mint.publicKey,
      mintAuthority,
      solVault,
      tokenVault,
      tokenState,
      metadata,
      platform,
      creator: payer.publicKey,
      rent: SYSVAR_RENT_PUBKEY,
      systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      metadataProgram: METADATA_PROGRAM_ID,
    })
    .signers([mint])
    .rpc();
  await confirm(connection, createSig);

  try {
    await fetch(`${API_BASE}/api/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mint: mint.publicKey.toBase58(),
        name,
        symbol: ticker,
        creator: payer.publicKey.toBase58(),
        creator_fee_recipient: payer.publicKey.toBase58(),
        phase: "bonding",
        uri,
        image_url: imageUrl,
        description,
        total_supply: 1_000_000_000_000_000,
      }),
    });
  } catch {
    /* optional */
  }

  const traders = Array.from({ length: TRADER_COUNT }, () => Keypair.generate());
  fs.writeFileSync(
    path.join(TMP, "traction-traders.json"),
    JSON.stringify(
      traders.map((t) => ({
        secret: Array.from(t.secretKey),
        pubkey: t.publicKey.toBase58(),
      })),
      null,
      2
    )
  );
  await fundTraders(connection, payer, traders);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const platformState = await (program.account as any).platformState.fetch(
    platform
  );

  const stats: Stats = {
    mint: mint.publicKey.toBase58(),
    ticker,
    gammPool: "",
    bondingBuys: 0,
    bondingSells: 0,
    postBuys: 0,
    postSells: 0,
    fails: 0,
    raisedSol: 0,
    preSupplyUi: 1_000_000_000,
    postSupplyUi: 1_000_000_000,
    burnedUi: 0,
    startedAt: new Date().toISOString(),
    errors: [],
  };

  const targetLamports = BigInt(Math.round(GRADUATION_SOL * 1e9));
  let state = await program.account.tokenState.fetch(tokenState);
  let raised = BigInt(state.solRaised.toString());
  let i = 0;

  log("bonding swarm start", { targetSol: GRADUATION_SOL });
  while (raised < targetLamports) {
    const trader = traders[i % traders.length]!;
    i += 1;
    const bal = await connection.getBalance(trader.publicKey);
    if (bal < 0.05 * LAMPORTS_PER_SOL) {
      // top-up from payer if possible
      const left = await connection.getBalance(payer.publicKey);
      if (left > 0.2 * LAMPORTS_PER_SOL) {
        const top = Math.min(
          Math.floor(0.2 * LAMPORTS_PER_SOL),
          left - Math.floor(0.15 * LAMPORTS_PER_SOL)
        );
        if (top > 0) {
          await sendAndConfirmTransaction(
            connection,
            new Transaction().add(
              SystemProgram.transfer({
                fromPubkey: payer.publicKey,
                toPubkey: trader.publicKey,
                lamports: top,
              })
            ),
            [payer],
            { commitment: "confirmed" }
          );
        }
      }
    }

    const remaining = targetLamports - raised;
    const wantSell = Math.random() < 0.28;
    const ata = getAssociatedTokenAddressSync(
      mint.publicKey,
      trader.publicKey
    );

    try {
      if (wantSell) {
        const tok = await tokenUiBalance(
          connection,
          mint.publicKey,
          trader.publicKey
        );
        if (tok > 5_000) {
          const sellUi = Math.min(tok * (0.15 + Math.random() * 0.35), tok * 0.5);
          const sellRaw = BigInt(Math.floor(sellUi * 1e6));
          const sig = await program.methods
            .sell(new BN(sellRaw.toString()), new BN(1))
            .accountsPartial({
              tokenState,
              mint: mint.publicKey,
              mintAuthority,
              solVault,
              tokenVault,
              userTokenAccount: ata,
              user: trader.publicKey,
              feeEscrow,
              platform,
              platformFeeRecipient: platformState.feeRecipient,
              gammPoolPlaceholder: PublicKey.default,
              systemProgram: SystemProgram.programId,
              tokenProgram: TOKEN_PROGRAM_ID,
              associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
            })
            .signers([trader])
            .rpc();
          await confirm(connection, sig);
          stats.bondingSells += 1;
          await upsertCanonicalTrade({
            mint: stats.mint,
            signature: sig,
            side: "sell",
            sol_amount_raw: "0",
            token_amount_raw: sellRaw.toString(),
            timestamp: new Date().toISOString(),
            wallet: trader.publicKey.toBase58(),
            price_sol: 0,
            source: "bonding",
          }).catch(() => undefined);
          log("bonding SELL", trader.publicKey.toBase58().slice(0, 6), sellUi.toFixed(0));
        }
      }

      const traderBal = await connection.getBalance(trader.publicKey);
      const maxBuy = BigInt(Math.max(0, traderBal - Math.floor(0.02 * 1e9)));
      if (maxBuy < 20_000_000n) {
        continue;
      }
      const chunkIdeal =
        remaining > 250_000_000n
          ? BigInt(Math.floor((0.05 + Math.random() * 0.12) * 1e9))
          : remaining + 8_000_000n;
      const solAmount =
        chunkIdeal > maxBuy ? maxBuy : chunkIdeal > remaining + 20_000_000n
          ? remaining + 5_000_000n
          : chunkIdeal;

      const sig = await program.methods
        .buy(new BN(solAmount.toString()), new BN(1))
        .accountsPartial({
          tokenState,
          mint: mint.publicKey,
          mintAuthority,
          solVault,
          tokenVault,
          userTokenAccount: ata,
          user: trader.publicKey,
          feeEscrow,
          platform,
          platformFeeRecipient: platformState.feeRecipient,
          gammPoolPlaceholder: PublicKey.default,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        })
        .signers([trader])
        .rpc();
      await confirm(connection, sig);
      stats.bondingBuys += 1;
      await upsertCanonicalTrade({
        mint: stats.mint,
        signature: sig,
        side: "buy",
        sol_amount_raw: solAmount.toString(),
        token_amount_raw: "0",
        timestamp: new Date().toISOString(),
        wallet: trader.publicKey.toBase58(),
        price_sol: 0,
        source: "bonding",
      }).catch(() => undefined);

      state = await program.account.tokenState.fetch(tokenState);
      raised = BigInt(state.solRaised.toString());
      stats.raisedSol = Number(raised) / 1e9;
      log(
        "bonding BUY",
        trader.publicKey.toBase58().slice(0, 6),
        Number(solAmount) / 1e9,
        "raised",
        stats.raisedSol.toFixed(3)
      );
    } catch (e) {
      stats.fails += 1;
      const msg = e instanceof Error ? e.message.slice(0, 160) : String(e);
      stats.errors.push(msg);
      log("bonding fail", msg);
      await sleep(700);
    }

    // keep loop from hanging forever if SOL evaporates
    if (i > TRADER_COUNT * 80) {
      throw new Error(
        `bonding loop exhausted without graduation (raised=${stats.raisedSol})`
      );
    }
    await sleep(180 + Math.floor(Math.random() * 220));
  }

  state = await program.account.tokenState.fetch(tokenState);
  const phase = Object.keys(state.phase as object)[0] ?? "";
  log("phase after bond", phase, "raised", Number(state.solRaised) / 1e9);
  if (phase !== "graduated" && phase !== "readyToGraduate") {
    throw new Error(`did not graduate (phase=${phase})`);
  }

  // Bootstrap Omnipair via existing helper (keeper/platform signer).
  const boot = spawnSync(
    "npx",
    [
      "tsx",
      "--env-file=.env.local",
      "scripts/devnet-bootstrap-mint.ts",
      mint.publicKey.toBase58(),
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        STRESS_PAYER_KEYPAIR:
          process.env.STRESS_PAYER_KEYPAIR ||
          path.join(process.env.HOME!, ".config/solana/phantom.json"),
      },
      encoding: "utf8",
    }
  );
  if (boot.status !== 0) {
    console.error(boot.stdout);
    console.error(boot.stderr);
    throw new Error("bootstrap failed");
  }
  const bootSig =
    (boot.stdout || "").match(/BOOTSTRAP OK\s+(\S+)/)?.[1] ||
    (boot.stdout || "").match(/bootstrap tx confirmed:\s+(\S+)/)?.[1] ||
    "";

  const refreshed = await program.account.tokenState.fetch(tokenState);
  const token = tokenStateToToken(refreshed, stats.mint);
  stats.gammPool = token.gammPool || "";
  if (!stats.gammPool) throw new Error("gamm_pool missing after bootstrap");
  log("bootstrapped", stats.gammPool, bootSig.slice(0, 12));

  const supply = await connection.getTokenSupply(mint.publicKey);
  stats.postSupplyUi =
    supply.value.uiAmount ?? Number(supply.value.amount) / 1e6;
  stats.burnedUi = Math.max(0, stats.preSupplyUi - stats.postSupplyUi);
  log("burn metrics", {
    pre: stats.preSupplyUi,
    post: stats.postSupplyUi,
    burned: stats.burnedUi,
  });

  await syncApis(stats.mint, bootSig || undefined);

  // Post-grad swarm on this mint (+ optional already-live E2E mint)
  const targets: { mint: string; gammPool: string; symbol: string }[] = [
    { mint: stats.mint, gammPool: stats.gammPool, symbol: ticker },
  ];
  const e2e = "E2ETQHyxfb223BYgoVzbTBtoVLLU91NXhfoRaWUesmtt";
  try {
    const e2ePk = new PublicKey(e2e);
    const [e2ePda] = getTokenStatePDA(e2ePk);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e2eState = await (getReadOnlyProgram(connection).account as any)
      .tokenState.fetch(e2ePda);
    const e2eTok = tokenStateToToken(e2eState, e2e);
    if (e2eTok.gammPool) {
      targets.push({
        mint: e2e,
        gammPool: e2eTok.gammPool,
        symbol: e2eTok.ticker || "E2E",
      });
    }
  } catch {
    /* ignore */
  }

  // Refill traders a bit for post-grad activity
  await fundTraders(connection, payer, traders);

  const deadline = Date.now() + POSTGRAD_MINUTES * 60_000;
  let round = 0;
  log("postgrad swarm start", {
    minutes: POSTGRAD_MINUTES,
    rounds: POSTGRAD_ROUNDS,
    targets: targets.map((t) => t.symbol),
  });

  while (Date.now() < deadline && round < POSTGRAD_ROUNDS) {
    round += 1;
    const batch = traders
      .map((t, idx) => ({ t, idx }))
      .sort(() => Math.random() - 0.5)
      .slice(0, CONCURRENCY);

    await Promise.all(
      batch.map(async ({ t, idx }) => {
        const target = targets[Math.floor(Math.random() * targets.length)]!;
        const mintPk = new PublicKey(target.mint);
        const wallet = walletOf(t);
        try {
          const snap = await fetchOmnipairPoolSnapshot(
            connection,
            target.gammPool,
            target.mint,
            t.publicKey
          );
          if (!snap.ok) throw new Error(snap.message);
          const balSol = (await connection.getBalance(t.publicKey)) / 1e9;
          const tok = await tokenUiBalance(connection, mintPk, t.publicKey);
          const sellFirst = Math.random() < 0.4 && tok > 200;

          if (sellFirst) {
            const sellUi = Math.min(tok * (0.1 + Math.random() * 0.35), tok);
            const sell = await sendOmnipairSwapTx({
              connection,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              wallet: wallet as any,
              snapshot: snap.data,
              side: "sell",
              amountUi: sellUi,
              slippagePercent: 18,
            });
            stats.postSells += 1;
            await upsertCanonicalTrade({
              mint: target.mint,
              signature: sell.signature,
              side: "sell",
              sol_amount_raw: sell.fill.sol_amount_raw,
              token_amount_raw: sell.fill.token_amount_raw,
              timestamp: sell.fill.timestamp,
              wallet: t.publicKey.toBase58(),
              price_sol: sell.fill.price_sol,
              source: "omnipair",
            }).catch(() => undefined);
            log(`r${round} t#${idx} SELL`, target.symbol, sellUi.toFixed(0));
          } else if (balSol > 0.03) {
            const buySol = Math.min(
              balSol * (0.08 + Math.random() * 0.18),
              0.08
            );
            const buy = await sendOmnipairSwapTx({
              connection,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              wallet: wallet as any,
              snapshot: snap.data,
              side: "buy",
              amountUi: buySol,
              slippagePercent: 16,
            });
            stats.postBuys += 1;
            await upsertCanonicalTrade({
              mint: target.mint,
              signature: buy.signature,
              side: "buy",
              sol_amount_raw: buy.fill.sol_amount_raw,
              token_amount_raw: buy.fill.token_amount_raw,
              timestamp: buy.fill.timestamp,
              wallet: t.publicKey.toBase58(),
              price_sol: buy.fill.price_sol,
              source: "omnipair",
            }).catch(() => undefined);
            log(`r${round} t#${idx} BUY`, target.symbol, buySol.toFixed(4));
          }
        } catch (e) {
          stats.fails += 1;
          const msg = e instanceof Error ? e.message.slice(0, 140) : String(e);
          stats.errors.push(msg);
          log(`r${round} t#${idx} fail`, msg);
        }
      })
    );
    await sleep(400 + Math.floor(Math.random() * 500));
  }

  await syncApis(stats.mint, bootSig || undefined);
  stats.finishedAt = new Date().toISOString();
  stats.page = `http://localhost:3000/token/${stats.mint}`;

  const outPath = path.join(TMP, "TRACTION_SIM_PROOF.json");
  fs.writeFileSync(outPath, JSON.stringify(stats, null, 2));
  fs.writeFileSync(
    path.join(TMP, "traction-mint.json"),
    JSON.stringify(
      {
        mint: stats.mint,
        ticker,
        gammPool: stats.gammPool,
        imageUrl,
        page: stats.page,
      },
      null,
      2
    )
  );
  console.log(JSON.stringify(stats, null, 2));
  log("wrote", outPath);
  if (!stats.gammPool || stats.bondingBuys < 5) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
