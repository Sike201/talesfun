/**
 * Hackathon readiness: launch $Pregrad (stays bonding) + $Grad (graduate + Omnipair),
 * then methodically verify each DeFi surface and write a proof JSON.
 *
 *   STRESS_PAYER_KEYPAIR=~/.config/solana/phantom.json \
 *     npx tsx --env-file=.env.local scripts/devnet-hackathon-pregrad-grad.ts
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
import {
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
} from "../src/lib/omnipairLending";
import { poolMaxLeverage } from "../src/lib/poolMaxLeverage";
import {
  graduatedLiquidityUsd,
  marketCapUsdFromSpot,
  bondingLiquidityUsd,
  mcapToLiquidityRatio,
} from "../src/lib/marketStats";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade";

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(ROOT, ".e2e-tmp");
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const GRADUATION_SOL = Number(process.env.NEXT_PUBLIC_GRADUATION_SOL || "5");
const GRADUATION_LAMPORTS = BigInt(Math.round(GRADUATION_SOL * 1e9));
const PREGRAD_TARGET_SOL = Number(process.env.PREGRAD_BOND_SOL || "1.25");
const API_BASE = process.env.VERIFY_API_BASE || "http://localhost:3000";

type Check = { id: string; ok: boolean; detail: string };

function log(...a: unknown[]) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

function sleep(ms: number) {
  return new Promise(r => setTimeout(r, ms));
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
    await sleep(400);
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
  const imgForm = new FormData();
  imgForm.append(
    "file",
    new Blob([buf], { type: "image/jpeg" }),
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

function walletOf(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends { partialSign: (k: Keypair) => void }>(
      tx: T
    ) => {
      tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async <
      T extends { partialSign: (k: Keypair) => void },
    >(
      txs: T[]
    ) => {
      txs.forEach(t => t.partialSign(kp));
      return txs;
    },
  };
}

async function createAndBond(params: {
  connection: Connection;
  payer: Keypair;
  name: string;
  ticker: string;
  imagePath: string;
  description: string;
  targetRaisedSol: number;
  graduate: boolean;
}) {
  const { connection, payer, name, ticker, imagePath, description } = params;
  const targetLamports = BigInt(Math.round(params.targetRaisedSol * 1e9));
  const { uri, imageUrl } = await uploadLogoViaPinata(imagePath, {
    name,
    ticker,
    description,
  });
  log("pinned", ticker, imageUrl);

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

  log("createToken", name, ticker);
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

  const buyerAta = getAssociatedTokenAddressSync(
    mint.publicKey,
    payer.publicKey
  );
  let state = await program.account.tokenState.fetch(tokenState);
  let raised = BigInt(state.solRaised.toString());
  let buys = 0;
  let sells = 0;

  while (raised < targetLamports) {
    const remaining = targetLamports - raised;
    const chunk =
      remaining > 200_000_000n
        ? BigInt(Math.floor((0.08 + Math.random() * 0.12) * 1e9))
        : remaining + 10_000_000n;
    const solAmount = chunk > remaining + 20_000_000n ? remaining + 8_000_000n : chunk;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const platformState = await (program.account as any).platformState.fetch(
        platform
      );
      const sig = await program.methods
        .buy(new BN(solAmount.toString()), new BN(1))
        .accountsPartial({
          tokenState,
          mint: mint.publicKey,
          mintAuthority,
          solVault,
          tokenVault,
          userTokenAccount: buyerAta,
          user: payer.publicKey,
          feeEscrow,
          platform,
          platformFeeRecipient: platformState.feeRecipient,
          gammPoolPlaceholder: PublicKey.default,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        })
        .rpc();
      await confirm(connection, sig);
      buys += 1;
      state = await program.account.tokenState.fetch(tokenState);
      raised = BigInt(state.solRaised.toString());
      log(
        ticker,
        "buy",
        Number(solAmount) / 1e9,
        "raised",
        Number(raised) / 1e9
      );
      await sleep(400);
    } catch (e) {
      log(ticker, "buy fail", e instanceof Error ? e.message.slice(0, 120) : e);
      await sleep(800);
    }
  }

  // One bonding sell for Pregrad activity (and Grad pre-bootstrap if still bonding).
  state = await program.account.tokenState.fetch(tokenState);
  const phase = Object.keys(state.phase as object)[0] ?? "";
  if (phase === "bonding") {
    try {
      const bal = await connection.getTokenAccountBalance(buyerAta);
      const raw = BigInt(bal.value.amount);
      const sellAmt = raw / 20n;
      if (sellAmt > 0n) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const platformState = await (program.account as any).platformState.fetch(
          platform
        );
        const sig = await program.methods
          .sell(new BN(sellAmt.toString()), new BN(1))
          .accountsPartial({
            tokenState,
            mint: mint.publicKey,
            mintAuthority,
            solVault,
            tokenVault,
            userTokenAccount: buyerAta,
            user: payer.publicKey,
            feeEscrow,
            platform,
            platformFeeRecipient: platformState.feeRecipient,
            gammPoolPlaceholder: PublicKey.default,
            systemProgram: SystemProgram.programId,
            tokenProgram: TOKEN_PROGRAM_ID,
            associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          })
          .rpc();
        await confirm(connection, sig);
        sells += 1;
        log(ticker, "sell ok");
      }
    } catch (e) {
      log(ticker, "sell fail", e instanceof Error ? e.message.slice(0, 120) : e);
    }
  }

  let gammPool = "";
  if (params.graduate) {
    state = await program.account.tokenState.fetch(tokenState);
    const p2 = Object.keys(state.phase as object)[0] ?? "";
    log(ticker, "phase after bond", p2, "raised", Number(state.solRaised) / 1e9);
    if (p2 !== "graduated" && p2 !== "readyToGraduate") {
      throw new Error(`${ticker} did not graduate (phase=${p2})`);
    }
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
      throw new Error(`bootstrap failed for ${ticker}`);
    }
    const refreshed = await program.account.tokenState.fetch(tokenState);
    gammPool = (refreshed.gammPool as PublicKey).toBase58();
    log(ticker, "bootstrapped", gammPool);
  }

  return {
    mint: mint.publicKey.toBase58(),
    name,
    ticker,
    imageUrl,
    buys,
    sells,
    gammPool,
    raisedSol: Number(
      (await program.account.tokenState.fetch(tokenState)).solRaised
    ) / 1e9,
  };
}

async function fetchSolUsd(): Promise<number> {
  try {
    const j = (await fetch(`${API_BASE}/api/sol-usd`).then(r => r.json())) as {
      solUsd?: number;
    };
    return typeof j.solUsd === "number" && j.solUsd > 0 ? j.solUsd : 70;
  } catch {
    return 70;
  }
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const payer = loadPayer();
  const connection = new Connection(RPC, "confirmed");
  const bal = await connection.getBalance(payer.publicKey);
  log("payer", payer.publicKey.toBase58(), "SOL", bal / 1e9);
  log("graduation target", GRADUATION_SOL, "pregrad bond", PREGRAD_TARGET_SOL);
  if (bal < (GRADUATION_SOL + PREGRAD_TARGET_SOL + 1.2) * 1e9) {
    throw new Error(
      `Need ~${GRADUATION_SOL + PREGRAD_TARGET_SOL + 1.2} SOL; have ${bal / 1e9}`
    );
  }

  const pregradImg = path.join(TMP, "PREGRAD.jpg");
  const gradImg = path.join(TMP, "GRAD.jpg");
  if (!fs.existsSync(pregradImg) || !fs.existsSync(gradImg)) {
    throw new Error("Missing .e2e-tmp/PREGRAD.jpg or GRAD.jpg");
  }

  const checks: Check[] = [];
  const solUsd = await fetchSolUsd();

  // ─── $Pregrad ─────────────────────────────────────────────────────────────
  const pre = await createAndBond({
    connection,
    payer,
    name: "Pregrad",
    ticker: "PREGRAD",
    imagePath: pregradImg,
    description:
      "Hackathon bonding-curve control token — stays pre-graduation for UI verification.",
    targetRaisedSol: PREGRAD_TARGET_SOL,
    graduate: false,
  });
  fs.writeFileSync(
    path.join(TMP, "hackathon-pregrad-mint.json"),
    JSON.stringify({ ...pre, phase: "bonding", page: `${API_BASE}/token/${pre.mint}` }, null, 2)
  );

  {
    const [pdaTs] = getTokenStatePDA(new PublicKey(pre.mint));
    const prog = getReadOnlyProgram(connection);
    const st = await (prog.account as any).tokenState.fetch(pdaTs);
    const tok = tokenStateToToken(st, pre.mint, { solUsd });
    const phase = Object.keys(st.phase as object)[0];
    checks.push({
      id: "pregrad-phase-bonding",
      ok: phase === "bonding",
      detail: `phase=${phase} raised=${tok.solRaised}`,
    });
    const mcap = marketCapUsdFromSpot({
      spotSol: tok.currentPrice,
      totalSupply: tok.totalSupply,
      solUsd,
    });
    const liq = bondingLiquidityUsd({ solRaised: tok.solRaised, solUsd });
    checks.push({
      id: "pregrad-mcap-liq",
      ok: mcap > 0 && liq > 0,
      detail: `mcap=$${mcap.toFixed(2)} liq=$${liq.toFixed(2)} ratio=${mcapToLiquidityRatio(mcap, liq)?.toFixed(2)}`,
    });
    checks.push({
      id: "pregrad-buys-sells",
      ok: pre.buys > 0 && pre.sells > 0,
      detail: `buys=${pre.buys} sells=${pre.sells}`,
    });
    try {
      const r = await fetch(
        `${API_BASE}/api/tokens/${pre.mint}/trades?limit=20&skipChain=1`,
        { signal: AbortSignal.timeout(15_000) }
      );
      const body = await r.json();
      checks.push({
        id: "pregrad-trades-api",
        ok: r.ok && Array.isArray(body),
        detail: r.ok
          ? `rows=${Array.isArray(body) ? body.length : "?"}`
          : `status=${r.status}`,
      });
    } catch (e) {
      checks.push({
        id: "pregrad-trades-api",
        ok: false,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // ─── $Grad ────────────────────────────────────────────────────────────────
  const grad = await createAndBond({
    connection,
    payer,
    name: "Grad",
    ticker: "GRAD",
    imagePath: gradImg,
    description:
      "Hackathon graduated Omnipair market — swap, borrow, and leverage verification.",
    targetRaisedSol: GRADUATION_SOL,
    graduate: true,
  });
  fs.writeFileSync(
    path.join(TMP, "hackathon-grad-mint.json"),
    JSON.stringify(
      {
        ...grad,
        phase: "graduated",
        page: `${API_BASE}/token/${grad.mint}`,
      },
      null,
      2
    )
  );

  const wallet = walletOf(payer);
  {
    const [pdaTs] = getTokenStatePDA(new PublicKey(grad.mint));
    const prog = getReadOnlyProgram(connection);
    const st = await (prog.account as any).tokenState.fetch(pdaTs);
    const phase = Object.keys(st.phase as object)[0];
    const gamm = (st.gammPool as PublicKey).toBase58();
    checks.push({
      id: "grad-phase-graduated",
      ok: phase.toLowerCase().includes("graduat"),
      detail: `phase=${phase}`,
    });
    checks.push({
      id: "grad-pool-linked",
      ok: gamm !== PublicKey.default.toBase58() && gamm === grad.gammPool,
      detail: `gamm=${gamm}`,
    });

    const supply = await connection.getTokenSupply(new PublicKey(grad.mint));
    const supplyUi =
      supply.value.uiAmount ?? Number(supply.value.amount) / 1e6;
    const snap = await fetchOmnipairPoolSnapshot(
      connection,
      gamm,
      grad.mint,
      null
    );
    checks.push({
      id: "grad-pool-snapshot",
      ok: snap.ok,
      detail: snap.ok
        ? `spot=${snap.data.spotPriceSol} reserveSol=${Number(snap.data.reserveSolRaw) / 1e9}`
        : (snap as { message?: string }).message || "fail",
    });

    if (snap.ok) {
      const spot = snap.data.spotPriceSol;
      const reserveSol = Number(snap.data.reserveSolRaw) / 1e9;
      // Headline mcap = spot × 1B launch supply (continuous across burn).
      // Mint supply still drops on burn; that must not drive the displayed mcap.
      const mcap = marketCapUsdFromSpot({
        spotSol: spot,
        totalSupply: 1_000_000_000,
        solUsd,
      });
      const liq = graduatedLiquidityUsd({ reserveSol, solUsd });
      const circulatingMcap = marketCapUsdFromSpot({
        spotSol: spot,
        totalSupply: supplyUi,
        solUsd,
      });
      checks.push({
        id: "grad-mcap-uses-launch-supply-fdv",
        ok: supplyUi < 900_000_000 && mcap > 0 && circulatingMcap < mcap,
        detail: `mintSupplyUi=${supplyUi.toFixed(0)} fdvMcap=$${mcap.toFixed(2)} circulatingMcap=$${circulatingMcap.toFixed(2)} liq=$${liq.toFixed(2)}`,
      });

      // Swap buy
      try {
        const buy = await sendOmnipairSwapTx({
          connection,
          wallet: wallet as never,
          snapshot: snap.data,
          side: "buy",
          amountUi: 0.02,
          slippagePercent: 12,
        });
        checks.push({
          id: "grad-swap-buy",
          ok: Boolean(buy.signature),
          detail: buy.signature.slice(0, 16),
        });
        await upsertCanonicalTrade({
          mint: grad.mint,
          signature: buy.signature,
          side: "buy",
          sol_amount_raw: String(Math.floor(0.02 * 1e9)),
          token_amount_raw: "0",
          timestamp: new Date().toISOString(),
          wallet: payer.publicKey.toBase58(),
          price_sol: spot,
          source: "omnipair",
        });
      } catch (e) {
        checks.push({
          id: "grad-swap-buy",
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 200) : String(e),
        });
      }

      // Refresh snapshot after buy
      const snap2 = await fetchOmnipairPoolSnapshot(
        connection,
        gamm,
        grad.mint,
        null
      );
      if (!snap2.ok) throw new Error("snapshot lost after buy");
      const maxLev = poolMaxLeverage(Number(snap2.data.reserveSolRaw) / 1e9);

      // Short open + close
      try {
        const opened = await sendOmnipairLeverageStepTx({
          connection,
          wallet: wallet as never,
          snapshot: snap2.data,
          direction: "short",
          marginUi: 0.045,
          leverage: Math.min(1.2, maxLev),
          slippagePercent: 25,
        });
        checks.push({
          id: "grad-short-open",
          ok: opened.sigs.length > 0,
          detail: `sigs=${opened.sigs.length}`,
        });
        const closed = await sendOmnipairClosePositionTx({
          connection,
          wallet: wallet as never,
          snapshot: snap2.data,
          direction: "short",
          slippagePercent: 25,
        });
        checks.push({
          id: "grad-short-close",
          ok: closed.sigs.length > 0 || Boolean(closed.alreadyClosed),
          detail: closed.alreadyClosed
            ? "alreadyClosed"
            : `sigs=${closed.sigs.length}`,
        });
      } catch (e) {
        checks.push({
          id: "grad-short-open-close",
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 240) : String(e),
        });
      }

      // Long (if tokens available)
      try {
        const ata = getAssociatedTokenAddressSync(
          new PublicKey(grad.mint),
          payer.publicKey
        );
        const balTok = await connection.getTokenAccountBalance(ata);
        const tokUi = Number(balTok.value.uiAmountString ?? "0");
        if (tokUi > 5000) {
          const opened = await sendOmnipairLeverageStepTx({
            connection,
            wallet: wallet as never,
            snapshot: snap2.data,
            direction: "long",
            marginUi: Math.min(tokUi * 0.05, 20000),
            leverage: Math.min(1.2, maxLev),
            slippagePercent: 20,
          });
          checks.push({
            id: "grad-long-open",
            ok: opened.sigs.length > 0,
            detail: `sigs=${opened.sigs.length}`,
          });
          const closed = await sendOmnipairClosePositionTx({
            connection,
            wallet: wallet as never,
            snapshot: snap2.data,
            direction: "long",
            slippagePercent: 25,
          });
          checks.push({
            id: "grad-long-close",
            ok: closed.sigs.length > 0 || Boolean(closed.alreadyClosed),
            detail: closed.alreadyClosed
              ? "alreadyClosed"
              : `sigs=${closed.sigs.length}`,
          });
        } else {
          checks.push({
            id: "grad-long-open",
            ok: true,
            detail: `skipped low token bal ${tokUi}`,
          });
        }
      } catch (e) {
        checks.push({
          id: "grad-long-open-close",
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 240) : String(e),
        });
      }

      // Borrow
      try {
        const ata = getAssociatedTokenAddressSync(
          new PublicKey(grad.mint),
          payer.publicKey
        );
        const balTok = await connection.getTokenAccountBalance(ata);
        const tokUi = Number(balTok.value.uiAmountString ?? "0");
        const coll = Math.min(tokUi * 0.08, 25000);
        if (coll > 1000) {
          const borrowed = await sendOmnipairBorrowAgainstProjectTx({
            connection,
            wallet: wallet as never,
            snapshot: snap2.data,
            collateralTokenUi: coll,
          });
          checks.push({
            id: "grad-borrow-open",
            ok: borrowed.sigs.length > 0,
            detail: `sigs=${borrowed.sigs.length}`,
          });
          const closed = await sendOmnipairClosePositionTx({
            connection,
            wallet: wallet as never,
            snapshot: snap2.data,
            direction: "borrow",
            slippagePercent: 25,
          });
          checks.push({
            id: "grad-borrow-close",
            ok: closed.sigs.length > 0 || Boolean(closed.alreadyClosed),
            detail: closed.alreadyClosed
              ? "alreadyClosed"
              : `sigs=${closed.sigs.length}`,
          });
        } else {
          checks.push({
            id: "grad-borrow-open",
            ok: true,
            detail: `skipped low coll ${coll}`,
          });
        }
      } catch (e) {
        checks.push({
          id: "grad-borrow-open-close",
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 240) : String(e),
        });
      }

      // Swap sell
      try {
        const ata = getAssociatedTokenAddressSync(
          new PublicKey(grad.mint),
          payer.publicKey
        );
        const balTok = await connection.getTokenAccountBalance(ata);
        const tokUi = Number(balTok.value.uiAmountString ?? "0");
        const sellUi = Math.min(tokUi * 0.1, 50_000);
        if (sellUi > 100) {
          const sell = await sendOmnipairSwapTx({
            connection,
            wallet: wallet as never,
            snapshot: snap2.data,
            side: "sell",
            amountUi: sellUi,
            slippagePercent: 20,
          });
          checks.push({
            id: "grad-swap-sell",
            ok: Boolean(sell.signature),
            detail: sell.signature.slice(0, 16),
          });
        } else {
          checks.push({
            id: "grad-swap-sell",
            ok: true,
            detail: "skipped low inventory",
          });
        }
      } catch (e) {
        checks.push({
          id: "grad-swap-sell",
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 200) : String(e),
        });
      }
    }
  }

  const failed = checks.filter(c => !c.ok);
  const out = {
    title: "Hackathon Pregrad + Grad component proof",
    at: new Date().toISOString(),
    solUsd,
    graduationSol: GRADUATION_SOL,
    pregrad: pre,
    grad,
    methodology: [
      "1. Market cap (headline FDV) = spot × 1B launch supply × SOL/USD (continuous across burn)",
      "2. Graduated liquidity ≈ 2 × SOL reserve × SOL/USD",
      "3. Bonding liquidity ≈ 2 × solRaised × SOL/USD",
      "4. Volume from trades table (buy/sell) last 24h",
      "5. Holders = SPL token accounts (pool vaults excluded in tab)",
      "6. Swaps / leverage / borrow = Omnipair pair instructions via Tales client",
    ],
    checks,
    summary: {
      pass: checks.filter(c => c.ok).length,
      fail: failed.length,
      failedIds: failed.map(c => c.id),
    },
    pages: {
      pregrad: `https://www.tales.fun/token/${pre.mint}`,
      grad: `https://www.tales.fun/token/${grad.mint}`,
    },
  };
  const outPath = path.join(TMP, "HACKATHON_PREGRAD_GRAD_PROOF.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  log("wrote", outPath);
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
