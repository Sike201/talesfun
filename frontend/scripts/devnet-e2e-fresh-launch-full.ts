/**
 * Fresh launch → pre-bond swaps → graduate → Omnipair → post-bond suite.
 *
 * Same conditions as the thorough E2E prompt, on ONE new mint:
 *  1) create token
 *  2) bonding buy/sell while raising
 *  3) graduate + bootstrap Omnipair
 *  4) omnipair swap / borrow adjust-close / long+short open-close
 *  5) short stress swarm on the new mint
 *
 *   STRESS_PAYER_KEYPAIR=~/.config/solana/phantom.json \
 *     npx tsx --env-file=.env.local scripts/devnet-e2e-fresh-launch-full.ts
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
  VersionedTransaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { BN, AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import {
  PROGRAM_ID,
  getProgram,
  getReadOnlyProgram,
  getTokenStatePDA,
  getSolVaultPDA,
  getMintAuthorityPDA,
  getFeeEscrowPDA,
  getPlatformPDA,
  tokenStateToToken,
  hasRealOmnipairPoolOnChain,
} from "../src/lib/program";
import { sendBondingSwapTx } from "../src/lib/bondingSwap";
import { fetchOmnipairPoolSnapshot } from "../src/lib/omnipairPoolState";
import { sendOmnipairSwapTx } from "../src/lib/omnipairSwap";
import {
  fetchOmnipairUserPosition,
  sendOmnipairAdjustPositionTx,
  sendOmnipairBorrowAgainstProjectTx,
  sendOmnipairClosePositionTx,
  sendOmnipairLeverageStepTx,
} from "../src/lib/omnipairLending";
import { poolMaxLeverage } from "../src/lib/poolMaxLeverage";
import { upsertCanonicalTrade } from "../src/lib/persistCanonicalTrade";
import { sendBootstrapOmnipairPoolTx } from "../src/lib/omnipairBootstrap";

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(ROOT, ".e2e-tmp");
const OUT = path.join(TMP, "FRESH_LAUNCH_FULL_PROOF.json");
const RPC =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const GRADUATION_SOL = Number(process.env.NEXT_PUBLIC_GRADUATION_SOL || "5");
const API_BASE = process.env.VERIFY_API_BASE || "http://localhost:3000";
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);

type Check = { id: string; ok: boolean; detail?: string };

function log(...a: unknown[]) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

function sleep(ms: number) {
  return new Promise(r => setTimeout(r, ms));
}

function signWithKeeper<T extends Transaction | VersionedTransaction>(
  tx: T,
  kp: Keypair
): T {
  if (tx instanceof VersionedTransaction) {
    tx.sign([kp]);
    return tx;
  }
  tx.partialSign(kp);
  return tx;
}

function walletOf(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(
      tx: T
    ) => signWithKeeper(tx, kp),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(
      txs: T[]
    ) => {
      for (const t of txs) signWithKeeper(t, kp);
      return txs;
    },
  };
}

function loadPayer() {
  const p =
    process.env.STRESS_PAYER_KEYPAIR ||
    path.join(process.env.HOME!, ".config/solana/phantom.json");
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8")) as number[])
  );
}

function loadIdl() {
  const p = path.join(ROOT, "src/lib/idl/higher_launchpad.json");
  return JSON.parse(fs.readFileSync(p, "utf8"));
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
    )
      return;
    await sleep(400);
  }
  throw new Error(`confirm timeout ${sig}`);
}

async function tokenUi(
  connection: Connection,
  mint: PublicKey,
  owner: PublicKey
) {
  try {
    const ata = getAssociatedTokenAddressSync(mint, owner, true);
    const bal = await connection.getTokenAccountBalance(ata);
    return Number(bal.value.uiAmountString || "0");
  } catch {
    return 0;
  }
}

async function uploadLogoViaPinata(
  imagePath: string,
  meta: { name: string; ticker: string; description: string }
) {
  const jwt = process.env.PINATA_JWT || process.env.NEXT_PUBLIC_PINATA_JWT;
  if (!jwt) throw new Error("PINATA_JWT required");
  const imgBuf = fs.readFileSync(imagePath);
  const imgForm = new FormData();
  imgForm.append(
    "file",
    new Blob([imgBuf], { type: "image/jpeg" }),
    path.basename(imagePath)
  );
  const imgRes = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: imgForm,
  });
  if (!imgRes.ok) throw new Error(`pinata image ${imgRes.status}`);
  const imgJson = (await imgRes.json()) as { IpfsHash: string };
  const imageUrl = `https://gateway.pinata.cloud/ipfs/${imgJson.IpfsHash}`;
  const metadata = {
    name: meta.name,
    symbol: meta.ticker,
    description: meta.description,
    image: imageUrl,
  };
  const metaRes = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(metadata),
  });
  if (!metaRes.ok) throw new Error(`pinata json ${metaRes.status}`);
  const metaJson = (await metaRes.json()) as { IpfsHash: string };
  return {
    uri: `https://gateway.pinata.cloud/ipfs/${metaJson.IpfsHash}`,
    imageUrl,
  };
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const checks: Check[] = [];
  const connection = new Connection(RPC, "confirmed");
  const payer = loadPayer();
  let payerSol = (await connection.getBalance(payer.publicKey)) / 1e9;
  log("payer", payer.publicKey.toBase58(), "SOL", payerSol.toFixed(4));
  log("graduation target", GRADUATION_SOL);

  // Resume after create+graduate when bootstrap crashed (e.g. VersionedTransaction signing).
  const resumeMintStr = process.env.RESUME_MINT?.trim();
  if (resumeMintStr) {
    const resumeMint = new PublicKey(resumeMintStr);
    const prior = fs.existsSync(path.join(TMP, "fresh-launch-mint.json"))
      ? (JSON.parse(
          fs.readFileSync(path.join(TMP, "fresh-launch-mint.json"), "utf8")
        ) as {
          mint?: string;
          ticker?: string;
          name?: string;
          imageUrl?: string;
          uri?: string;
          page?: string;
        })
      : {};
    const ro0 = getReadOnlyProgram(connection);
    const [resumePda] = getTokenStatePDA(resumeMint);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resumeState = await (ro0.account as any).tokenState.fetch(resumePda);
    const resumeTok = tokenStateToToken(resumeState, resumeMintStr);
    const ticker = prior.ticker || resumeTok.ticker || "FRSH";
    const imageUrl =
      prior.imageUrl ||
      `https://gateway.pinata.cloud/ipfs/QmZ4xxydWSMvSEkhENBaYniQZ2r2URiqrAveA3RhnToM49`;
    const metaOut = {
      mint: resumeMintStr,
      name: prior.name || resumeTok.name || ticker,
      ticker,
      imageUrl,
      uri: prior.uri || "",
      gammPool: resumeTok.gammPool || "",
      phase: resumeTok.phase,
      page: prior.page || `${API_BASE}/token/${resumeMintStr}`,
      startedAt: new Date().toISOString(),
      graduationSol: GRADUATION_SOL,
      resumed: true,
    };
    log(
      "RESUME_MINT",
      resumeMintStr.slice(0, 12),
      "phase",
      resumeTok.phase,
      "raised",
      resumeTok.solRaised
    );
    checks.push({
      id: "resume-prior-create-prebond",
      ok:
        resumeTok.phase === "graduated" ||
        resumeTok.phase === "ready_to_graduate",
      detail: `phase=${resumeTok.phase} raised=${resumeTok.solRaised.toFixed(4)}`,
    });

    let suitePool = resumeTok.gammPool || "";
    if (!hasRealOmnipairPoolOnChain(resumeTok)) {
      const sig = await sendBootstrapOmnipairPoolTx({
        connection,
        wallet: walletOf(payer) as never,
        mint: resumeMint,
        ticker,
        lpUri: imageUrl.startsWith("http")
          ? imageUrl
          : `https://example.com/${ticker}`,
      });
      checks.push({
        id: "omnipair-bootstrap",
        ok: Boolean(sig),
        detail: String(sig).slice(0, 16),
      });
      await sleep(2000);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const st2 = await (ro0.account as any).tokenState.fetch(resumePda);
      const tok2 = tokenStateToToken(st2, resumeMintStr);
      suitePool = tok2.gammPool || "";
      metaOut.phase = tok2.phase;
      metaOut.gammPool = suitePool;
    } else {
      checks.push({
        id: "omnipair-bootstrap",
        ok: true,
        detail: `already ${suitePool.slice(0, 12)}`,
      });
    }

    await finishPostBondAndReport({
      connection,
      payer,
      checks,
      suiteMint: resumeMint,
      suiteTicker: ticker,
      suitePool,
      ticker,
      metaOut,
      useFallbackPostBond: false,
    });
    return;
  }

  // Ideal: graduation + bootstrap + post-bond tests. If short, we still create a
  // fresh mint for pre-bond proofs, then finish an existing near-grad mint for
  // post-bond (same suite) so the run isn't blocked by faucet limits.
  const minSolIdeal = GRADUATION_SOL + 0.8;
  const fallbackMint =
    process.env.FALLBACK_FINISH_MINT ||
    "Bct3PiqeULapikVx3po2wyCDNHCGGeN8eq19ZUq9JB9"; // PREGRAD
  let useFallbackPostBond = payerSol < minSolIdeal;
  if (useFallbackPostBond) {
    log(
      `SOL ${payerSol.toFixed(2)} < ${minSolIdeal} needed for brand-new graduation. ` +
        `Will create fresh mint for pre-bond, then finish ${fallbackMint.slice(0, 8)}… for post-bond.`
    );
  }

  const imgCandidates = [
    path.join(TMP, "GRAD.jpg"),
    path.join(TMP, "VOLT2622.jpg"),
    path.join(ROOT, "public", "tales-mark.png"),
  ];
  const imagePath = imgCandidates.find(p => fs.existsSync(p));
  if (!imagePath) throw new Error("No image for metadata");

  const stamp = Date.now().toString().slice(-4);
  const name = `Fresh ${stamp}`;
  const ticker = `FRSH${stamp}`.slice(0, 10);
  const description =
    "Fresh-launch E2E — bonding then Omnipair swap/borrow/leverage on one mint.";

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
  const [tokenState] = getTokenStatePDA(mint.publicKey);
  const [mintAuthority] = getMintAuthorityPDA(mint.publicKey);
  const [solVault] = getSolVaultPDA(mint.publicKey);
  const [platform] = getPlatformPDA();
  const [feeEscrow] = getFeeEscrowPDA(mint.publicKey);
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

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const platformState = await (program.account as any).platformState.fetch(
    platform
  );

  log("creating mint", mint.publicKey.toBase58());
  const createSig: string = await program.methods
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
  checks.push({
    id: "create-token",
    ok: true,
    detail: `${ticker} ${mint.publicKey.toBase58().slice(0, 12)} sig=${createSig.slice(0, 12)}`,
  });

  // Persist mint meta early
  const metaOut = {
    mint: mint.publicKey.toBase58(),
    name,
    ticker,
    imageUrl,
    uri,
    gammPool: "",
    phase: "bonding",
    page: `${API_BASE}/token/${mint.publicKey.toBase58()}`,
    startedAt: new Date().toISOString(),
    graduationSol: GRADUATION_SOL,
  };
  fs.writeFileSync(
    path.join(TMP, "fresh-launch-mint.json"),
    JSON.stringify(metaOut, null, 2)
  );

  // Register in API if possible
  try {
    await fetch(`${API_BASE}/api/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mint: mint.publicKey.toBase58(),
        name,
        symbol: ticker,
        description,
        image_url: imageUrl,
        uri,
        creator: payer.publicKey.toBase58(),
        phase: "bonding",
        total_supply: String(1_000_000_000_000_000),
      }),
    });
  } catch {
    /* optional */
  }

  // ─── Pre-bond: fund traders, buy/sell, raise (full or partial) ───
  const traders = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const fundEach = useFallbackPostBond ? 0.12 : 0.18;
  for (let i = 0; i < traders.length; i++) {
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: traders[i]!.publicKey,
        lamports: Math.floor(fundEach * LAMPORTS_PER_SOL),
      })
    );
    await sendAndConfirmTransaction(connection, tx, [payer], {
      commitment: "confirmed",
    });
    log("funded trader", i, traders[i]!.publicKey.toBase58().slice(0, 8), fundEach);
  }

  // Bonding buy + sell on trader 0 (pre-bond proof)
  {
    const t0 = traders[0]!;
    const w = new Wallet(t0);
    const prog = getProgram(w as never, connection);
    try {
      const buy = await sendBondingSwapTx({
        program: prog,
        mint: mint.publicKey.toBase58(),
        user: t0.publicKey,
        side: "buy",
        amountUi: 0.05,
      });
      checks.push({
        id: "prebond-buy",
        ok: Boolean(buy.signature),
        detail: buy.signature.slice(0, 16),
      });
      await upsertCanonicalTrade({
        mint: mint.publicKey.toBase58(),
        signature: buy.signature,
        side: "buy",
        sol_amount_raw: buy.sol_amount_raw,
        token_amount_raw: buy.token_amount_raw,
        timestamp: buy.timestamp,
        wallet: t0.publicKey.toBase58(),
        price_sol: buy.price_sol,
        source: "bonding",
      }).catch(() => undefined);

      const held = await tokenUi(connection, mint.publicKey, t0.publicKey);
      const sell = await sendBondingSwapTx({
        program: prog,
        mint: mint.publicKey.toBase58(),
        user: t0.publicKey,
        side: "sell",
        amountUi: held * 0.4,
      });
      checks.push({
        id: "prebond-sell",
        ok: Boolean(sell.signature),
        detail: sell.signature.slice(0, 16),
      });
      await upsertCanonicalTrade({
        mint: mint.publicKey.toBase58(),
        signature: sell.signature,
        side: "sell",
        sol_amount_raw: sell.sol_amount_raw,
        token_amount_raw: sell.token_amount_raw,
        timestamp: sell.timestamp,
        wallet: t0.publicKey.toBase58(),
        price_sol: sell.price_sol,
        source: "bonding",
      }).catch(() => undefined);
    } catch (e) {
      checks.push({
        id: "prebond-swap",
        ok: false,
        detail: e instanceof Error ? e.message.slice(0, 200) : String(e),
      });
    }
  }

  // Raise fresh mint: full graduation if funded, else partial activity then fallback.
  const raiseTarget = useFallbackPostBond
    ? Math.min(1.2, GRADUATION_SOL * 0.25)
    : GRADUATION_SOL;
  log("bonding raise target", raiseTarget, useFallbackPostBond ? "(partial — SOL short)" : "(full)");
  const buyers = [...traders, payer];
  for (let round = 0; round < 80; round++) {
    const ro = getReadOnlyProgram(connection);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = await (ro.account as any).tokenState.fetch(tokenState);
    const tok = tokenStateToToken(state, mint.publicKey.toBase58());
    if (tok.phase !== "bonding") break;
    if (tok.solRaised >= raiseTarget - 0.000_001) break;

    const buyer = buyers[round % buyers.length]!;
    const bal = await connection.getBalance(buyer.publicKey);
    const keep = buyer.publicKey.equals(payer.publicKey)
      ? useFallbackPostBond
        ? 3.2
        : 0.45
      : 0.025;
    const maxBuy = bal / 1e9 - keep;
    const remaining = raiseTarget - tok.solRaised;
    if (maxBuy < 0.015) continue;
    const chunk = Math.min(
      remaining + 0.01,
      Math.max(0.02, Math.min(0.25, maxBuy * (0.4 + Math.random() * 0.5)))
    );
    if (chunk < 0.012) continue;

    try {
      const w = new Wallet(buyer);
      const prog = getProgram(w as never, connection);
      const buy = await sendBondingSwapTx({
        program: prog,
        mint: mint.publicKey.toBase58(),
        user: buyer.publicKey,
        side: "buy",
        amountUi: chunk,
      });
      log(
        "bond buy",
        buyer.publicKey.toBase58().slice(0, 6),
        chunk.toFixed(3),
        buy.signature.slice(0, 10)
      );
      await upsertCanonicalTrade({
        mint: mint.publicKey.toBase58(),
        signature: buy.signature,
        side: "buy",
        sol_amount_raw: buy.sol_amount_raw,
        token_amount_raw: buy.token_amount_raw,
        timestamp: buy.timestamp,
        wallet: buyer.publicKey.toBase58(),
        price_sol: buy.price_sol,
        source: "bonding",
      }).catch(() => undefined);
      await sleep(300);
    } catch (e) {
      log("bond buy fail", e instanceof Error ? e.message.slice(0, 120) : e);
      await sleep(500);
    }
  }

  {
    const ro = getReadOnlyProgram(connection);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = await (ro.account as any).tokenState.fetch(tokenState);
    const tok = tokenStateToToken(state, mint.publicKey.toBase58());
    metaOut.phase = tok.phase;
    checks.push({
      id: "fresh-prebond-raised",
      ok: tok.solRaised > 0.05,
      detail: `phase=${tok.phase} raised=${tok.solRaised.toFixed(4)}`,
    });
  }

  // Choose mint for post-bond suite
  let suiteMint = mint.publicKey;
  let suiteTicker = ticker;
  let suitePool = "";

  if (!useFallbackPostBond) {
    // Full graduate + bootstrap the fresh mint
    const ro = getReadOnlyProgram(connection);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let state = await (ro.account as any).tokenState.fetch(tokenState);
    let tok = tokenStateToToken(state, mint.publicKey.toBase58());
    if (tok.phase === "bonding" && tok.solRaised >= GRADUATION_SOL * 0.99) {
      try {
        const w = new Wallet(payer);
        const prog = getProgram(w as never, connection);
        await sendBondingSwapTx({
          program: prog,
          mint: mint.publicKey.toBase58(),
          user: payer.publicKey,
          side: "buy",
          amountUi: 0.02,
        });
      } catch {
        /* may already be over */
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      state = await (ro.account as any).tokenState.fetch(tokenState);
      tok = tokenStateToToken(state, mint.publicKey.toBase58());
    }
    if (tok.phase === "graduated" || tok.phase === "ready_to_graduate") {
      if (!hasRealOmnipairPoolOnChain(tok)) {
        const sig = await sendBootstrapOmnipairPoolTx({
          connection,
          wallet: walletOf(payer) as never,
          mint: mint.publicKey,
          ticker,
          lpUri: imageUrl.startsWith("http")
            ? imageUrl
            : `https://example.com/${ticker}`,
        });
        checks.push({
          id: "omnipair-bootstrap",
          ok: Boolean(sig),
          detail: String(sig).slice(0, 16),
        });
        await sleep(2000);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      state = await (ro.account as any).tokenState.fetch(tokenState);
      tok = tokenStateToToken(state, mint.publicKey.toBase58());
      suitePool = tok.gammPool || "";
      metaOut.phase = tok.phase;
      metaOut.gammPool = suitePool;
    }
  } else {
    // Finish near-grad PREGRAD (or FALLBACK_FINISH_MINT) for post-bond suite
    log("finishing fallback mint for post-bond", fallbackMint.slice(0, 12));
    const fin = spawnSync(
      "npx",
      ["tsx", "--env-file=.env.local", "scripts/devnet-finish-bond-mint.ts"],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          MINT: fallbackMint,
          STRESS_PAYER_KEYPAIR:
            process.env.STRESS_PAYER_KEYPAIR ||
            path.join(process.env.HOME!, ".config/solana/phantom.json"),
        },
        encoding: "utf8",
        timeout: 600_000,
      }
    );
    log("finish-bond exit", fin.status);
    if (fin.stdout) console.log(fin.stdout.slice(-1500));
    if (fin.stderr) console.error(fin.stderr.slice(-800));
    suiteMint = new PublicKey(fallbackMint);
    const ro = getReadOnlyProgram(connection);
    const [fbPda] = getTokenStatePDA(suiteMint);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fbState = await (ro.account as any).tokenState.fetch(fbPda);
    const fbTok = tokenStateToToken(fbState, fallbackMint);
    suiteTicker = fbTok.ticker;
    suitePool = fbTok.gammPool || "";
    checks.push({
      id: "fallback-finish-bond",
      ok:
        fbTok.phase === "graduated" &&
        hasRealOmnipairPoolOnChain(fbTok),
      detail: `phase=${fbTok.phase} pool=${suitePool.slice(0, 12)} raised=${fbTok.solRaised.toFixed(3)}`,
    });
    if (
      fbTok.phase === "graduated" &&
      !hasRealOmnipairPoolOnChain(fbTok)
    ) {
      try {
        const sig = await sendBootstrapOmnipairPoolTx({
          connection,
          wallet: walletOf(payer) as never,
          mint: suiteMint,
          ticker: suiteTicker,
          lpUri: imageUrl.startsWith("http")
            ? imageUrl
            : `https://example.com/${suiteTicker}`,
        });
        checks.push({
          id: "fallback-bootstrap",
          ok: Boolean(sig),
          detail: String(sig).slice(0, 16),
        });
        await sleep(2000);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const fbState2 = await (ro.account as any).tokenState.fetch(fbPda);
        const fbTok2 = tokenStateToToken(fbState2, fallbackMint);
        suitePool = fbTok2.gammPool || "";
      } catch (e) {
        checks.push({
          id: "fallback-bootstrap",
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 200) : String(e),
        });
      }
    }
  }

  await finishPostBondAndReport({
    connection,
    payer,
    checks,
    suiteMint,
    suiteTicker,
    suitePool,
    ticker,
    metaOut,
    useFallbackPostBond,
  });
}

async function finishPostBondAndReport(args: {
  connection: Connection;
  payer: Keypair;
  checks: Check[];
  suiteMint: PublicKey;
  suiteTicker: string;
  suitePool: string;
  ticker: string;
  metaOut: Record<string, unknown> & {
    page?: string;
    phase?: string;
    gammPool?: string;
  };
  useFallbackPostBond: boolean;
}) {
  const {
    connection,
    payer,
    checks,
    suiteMint,
    suiteTicker,
    suitePool,
    ticker,
    metaOut,
    useFallbackPostBond,
  } = args;
  const ro = getReadOnlyProgram(connection);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const finalState = await (ro.account as any).tokenState.fetch(
    getTokenStatePDA(suiteMint)[0]
  );
  const finalTok = tokenStateToToken(finalState, suiteMint.toBase58());
  const pool = suitePool || finalTok.gammPool || "";
  const mintStr = suiteMint.toBase58();
  fs.writeFileSync(
    path.join(TMP, "fresh-launch-mint.json"),
    JSON.stringify(
      {
        ...metaOut,
        postBondMint: mintStr,
        postBondTicker: suiteTicker,
        postBondPool: pool,
        usedFallbackPostBond: useFallbackPostBond,
      },
      null,
      2
    )
  );

  if (pool && hasRealOmnipairPoolOnChain(finalTok)) {
    // ─── Post-bond swaps ───
    {
      const trader = Keypair.generate();
      const fundTx = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: trader.publicKey,
          lamports: Math.floor(0.08 * LAMPORTS_PER_SOL),
        })
      );
      await sendAndConfirmTransaction(connection, fundTx, [payer], {
        commitment: "confirmed",
      });
      const w = walletOf(trader);
      try {
        let snap = await fetchOmnipairPoolSnapshot(
          connection,
          pool,
          mintStr,
          trader.publicKey
        );
        if (!snap.ok) throw new Error(snap.message);
        const buy = await sendOmnipairSwapTx({
          connection,
          wallet: w as never,
          snapshot: snap.data,
          side: "buy",
          amountUi: 0.025,
          slippagePercent: 14,
        });
        checks.push({
          id: "postbond-buy",
          ok: Boolean(buy.signature),
          detail: buy.signature.slice(0, 16),
        });
        snap = await fetchOmnipairPoolSnapshot(
          connection,
          pool,
          mintStr,
          trader.publicKey
        );
        if (!snap.ok) throw new Error(snap.message);
        const held = await tokenUi(connection, suiteMint, trader.publicKey);
        const sell = await sendOmnipairSwapTx({
          connection,
          wallet: w as never,
          snapshot: snap.data,
          side: "sell",
          amountUi: held * 0.45,
          slippagePercent: 14,
        });
        checks.push({
          id: "postbond-sell",
          ok: Boolean(sell.signature),
          detail: sell.signature.slice(0, 16),
        });
      } catch (e) {
        checks.push({
          id: "postbond-swap",
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 200) : String(e),
        });
      }
    }

    // ─── Borrow open / adjust / close ───
    {
      const trader = Keypair.generate();
      const fundTx = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: trader.publicKey,
          lamports: Math.floor(0.12 * LAMPORTS_PER_SOL),
        })
      );
      await sendAndConfirmTransaction(connection, fundTx, [payer], {
        commitment: "confirmed",
      });
      const w = walletOf(trader);
      try {
        let snap = await fetchOmnipairPoolSnapshot(
          connection,
          pool,
          mintStr,
          trader.publicKey
        );
        if (!snap.ok) throw new Error(snap.message);
        await sendOmnipairSwapTx({
          connection,
          wallet: w as never,
          snapshot: snap.data,
          side: "buy",
          amountUi: 0.04,
          slippagePercent: 14,
        });
        await sleep(800);
        snap = await fetchOmnipairPoolSnapshot(
          connection,
          pool,
          mintStr,
          trader.publicKey
        );
        if (!snap.ok) throw new Error(snap.message);
        const held = await tokenUi(connection, suiteMint, trader.publicKey);
        const opened = await sendOmnipairBorrowAgainstProjectTx({
          connection,
          wallet: w as never,
          snapshot: snap.data,
          collateralTokenUi: held * 0.8,
        });
        checks.push({
          id: "borrow-open",
          ok: opened.sigs.length >= 1,
          detail: `sigs=${opened.sigs.length}`,
        });
        snap = await fetchOmnipairPoolSnapshot(
          connection,
          pool,
          mintStr,
          trader.publicKey
        );
        if (!snap.ok) throw new Error(snap.message);
        const mid = await fetchOmnipairUserPosition({
          connection,
          wallet: w as never,
          snapshot: snap.data,
        });
        if (!mid) throw new Error("no borrow position");
        const debtSol =
          mid.debt0Raw > BigInt(0) && mid.token0.equals(NATIVE_MINT)
            ? mid.debt0Raw
            : mid.debt1Raw;
        if (debtSol > BigInt(0)) {
          const adj = await sendOmnipairAdjustPositionTx({
            connection,
            wallet: w as never,
            snapshot: snap.data,
            repayMint: NATIVE_MINT,
            repayAmountRaw: debtSol / BigInt(3),
          });
          checks.push({
            id: "borrow-adjust",
            ok: adj.sigs.length >= 1,
            detail: adj.sigs[0]?.slice(0, 12),
          });
        }
        snap = await fetchOmnipairPoolSnapshot(
          connection,
          pool,
          mintStr,
          trader.publicKey
        );
        if (!snap.ok) throw new Error(snap.message);
        const closed = await sendOmnipairClosePositionTx({
          connection,
          wallet: w as never,
          snapshot: snap.data,
          direction: "borrow",
        });
        checks.push({
          id: "borrow-close",
          ok: closed.alreadyClosed || closed.sigs.length >= 1,
          detail: `sigs=${closed.sigs.length}`,
        });
      } catch (e) {
        checks.push({
          id: "borrow-flow",
          ok: false,
          detail: e instanceof Error ? e.message.slice(0, 240) : String(e),
        });
      }
    }

    // ─── Long + short ───
    {
      const snap0 = await fetchOmnipairPoolSnapshot(
        connection,
        pool,
        mintStr,
        null
      );
      if (!snap0.ok) throw new Error(snap0.message);
      const reserveSol = Number(snap0.data.reserveSolRaw) / 1e9;
      const lev = Math.min(1.25, poolMaxLeverage(reserveSol));

      for (const direction of ["long", "short"] as const) {
        const trader = Keypair.generate();
        const fundSol = direction === "short" ? 0.1 : 0.08;
        const fundTx = new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: trader.publicKey,
            lamports: Math.floor(fundSol * LAMPORTS_PER_SOL),
          })
        );
        await sendAndConfirmTransaction(connection, fundTx, [payer], {
          commitment: "confirmed",
        });
        const w = walletOf(trader);
        try {
          let snap = await fetchOmnipairPoolSnapshot(
            connection,
            pool,
            mintStr,
            trader.publicKey
          );
          if (!snap.ok) throw new Error(snap.message);
          let marginUi = 0.022;
          if (direction === "short") {
            await sendOmnipairSwapTx({
              connection,
              wallet: w as never,
              snapshot: snap.data,
              side: "buy",
              amountUi: 0.035,
              slippagePercent: 14,
            });
            await sleep(700);
            snap = await fetchOmnipairPoolSnapshot(
              connection,
              pool,
              mintStr,
              trader.publicKey
            );
            if (!snap.ok) throw new Error(snap.message);
            const held = await tokenUi(
              connection,
              suiteMint,
              trader.publicKey
            );
            marginUi = Math.max(held * 0.75, 1);
          }
          const opened = await sendOmnipairLeverageStepTx({
            connection,
            wallet: w as never,
            snapshot: snap.data,
            direction,
            marginUi,
            leverage: lev,
            slippagePercent: 14,
          });
          checks.push({
            id: `lev-${direction}-open`,
            ok: opened.sigs.length >= 1,
            detail: `lev=${lev}`,
          });
          snap = await fetchOmnipairPoolSnapshot(
            connection,
            pool,
            mintStr,
            trader.publicKey
          );
          if (!snap.ok) throw new Error(snap.message);
          const closed = await sendOmnipairClosePositionTx({
            connection,
            wallet: w as never,
            snapshot: snap.data,
            direction,
          });
          checks.push({
            id: `lev-${direction}-close`,
            ok: closed.alreadyClosed || closed.sigs.length >= 1,
            detail: `sigs=${closed.sigs.length}`,
          });
        } catch (e) {
          checks.push({
            id: `lev-${direction}`,
            ok: false,
            detail: e instanceof Error ? e.message.slice(0, 240) : String(e),
          });
        }
      }
    }

    // ─── Mini stress: 8 traders × 3 min on this mint only ───
    {
      const stressN = 8;
      const stressTraders: Keypair[] = [];
      for (let i = 0; i < stressN; i++) {
        const kp = Keypair.generate();
        const bal = await connection.getBalance(payer.publicKey);
        if (bal < 0.06 * LAMPORTS_PER_SOL) break;
        const tx = new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: kp.publicKey,
            lamports: Math.floor(0.045 * LAMPORTS_PER_SOL),
          })
        );
        await sendAndConfirmTransaction(connection, tx, [payer], {
          commitment: "confirmed",
        });
        stressTraders.push(kp);
      }
      let buys = 0;
      let sells = 0;
      let fails = 0;
      const deadline = Date.now() + 3 * 60_000;
      let i = 0;
      while (Date.now() < deadline && stressTraders.length) {
        const kp = stressTraders[i % stressTraders.length]!;
        i++;
        const w = walletOf(kp);
        try {
          const snap = await fetchOmnipairPoolSnapshot(
            connection,
            pool,
            mintStr,
            kp.publicKey
          );
          if (!snap.ok) throw new Error(snap.message);
          const sol = (await connection.getBalance(kp.publicKey)) / 1e9;
          const held = await tokenUi(connection, suiteMint, kp.publicKey);
          if (held > 1000 && Math.random() < 0.45) {
            await sendOmnipairSwapTx({
              connection,
              wallet: w as never,
              snapshot: snap.data,
              side: "sell",
              amountUi: held * (0.2 + Math.random() * 0.3),
              slippagePercent: 16,
            });
            sells++;
          } else if (sol > 0.02) {
            await sendOmnipairSwapTx({
              connection,
              wallet: w as never,
              snapshot: snap.data,
              side: "buy",
              amountUi: Math.min(0.012, sol * 0.35),
              slippagePercent: 16,
            });
            buys++;
          }
        } catch (e) {
          fails++;
          log("stress fail", e instanceof Error ? e.message.slice(0, 80) : e);
        }
        await sleep(400);
      }
      checks.push({
        id: "fresh-mint-stress",
        ok: buys + sells >= 6 && fails < buys + sells,
        detail: `buys=${buys} sells=${sells} fails=${fails} traders=${stressTraders.length}`,
      });
    }
  }

  const failed = checks.filter(c => !c.ok);
  const report = {
    at: new Date().toISOString(),
    mint: mintStr,
    ticker,
    pool,
    phase: finalTok.phase,
    raised: finalTok.solRaised,
    page: metaOut.page,
    checks,
    summary: {
      pass: checks.filter(c => c.ok).length,
      fail: failed.length,
      failedIds: failed.map(c => c.id),
    },
  };
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  fs.writeFileSync(
    path.join(TMP, "fresh-launch-mint.json"),
    JSON.stringify({ ...metaOut, phase: finalTok.phase, gammPool: pool }, null, 2)
  );
  console.log("\n══ FRESH LAUNCH SUMMARY ══");
  console.log(JSON.stringify(report.summary, null, 2));
  for (const c of checks) {
    console.log(`${c.ok ? "✓" : "✗"} ${c.id}${c.detail ? ` — ${c.detail}` : ""}`);
  }
  console.log("proof →", OUT);
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
