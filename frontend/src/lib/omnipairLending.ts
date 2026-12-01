/**
 * Omnipair V1 lending + isolated-leverage emulation.
 * Leverage follows Dusk (beta.omnipair.fi): margin in the debt asset, swap into
 * the opposite collateral, close settles residual back in the debt token.
 */
import { Program, AnchorProvider, BN } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  ACCOUNT_SIZE,
  AccountLayout,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createInitializeAccount3Instruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { IDL as OmnipairIdl, SEEDS } from "@omnipair/program-interface";
import type { Omnipair } from "@omnipair/program-interface";
import {
  OMNIPAIR_PROGRAM_ID,
  deriveOmnipairCollateralVault,
  deriveOmnipairFutarchyAuthority,
  deriveOmnipairReserveVault,
  omnipairEventAuthorityPda,
} from "./omnipairProgram";
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import { buildOmnipairSwapIxs, quoteOmnipairSwapUi } from "./omnipairSwap";
import {
  clampLeverage,
  poolSafeCf,
} from "./poolMaxLeverage";
import {
  impactAwareBorrowCf,
  longBorrowHeadroomSol,
  maxLeverageFromBorrowHeadroom,
  shortBorrowHeadroomTokenUi,
} from "./leverageSizePreview";
import { buildPlatformFeeTransferIx, PLATFORM_FEE_BPS } from "./platformFee";

const CU = 900_000;

function getProgram(connection: Connection, wallet: AnchorWallet): Program<Omnipair> {
  const idl = { ...OmnipairIdl, address: OMNIPAIR_PROGRAM_ID.toBase58() };
  return new Program(
    idl as Omnipair,
    new AnchorProvider(connection, wallet, { commitment: "confirmed" })
  );
}

export function deriveOmnipairUserPosition(
  pair: PublicKey,
  user: PublicKey,
  programId: PublicKey = OMNIPAIR_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEEDS.USER_POSITION, pair.toBuffer(), user.toBuffer()],
    programId
  );
}

async function mintTokenProgram(
  connection: Connection,
  mint: PublicKey
): Promise<PublicKey> {
  const info = await connection.getAccountInfo(mint, "confirmed");
  if (!info) throw new Error(`Mint missing: ${mint.toBase58()}`);
  return info.owner.equals(TOKEN_2022_PROGRAM_ID)
    ? TOKEN_2022_PROGRAM_ID
    : TOKEN_PROGRAM_ID;
}

async function sendTx(
  connection: Connection,
  wallet: AnchorWallet,
  ixs: Parameters<Transaction["add"]>[0][],
  label: string,
  opts?: {
    extraSigners?: Keypair[];
    computeUnits?: number;
    /** Reuse a blockhash that already passed simulation (exact-fill opens). */
    blockhash?: string;
    lastValidBlockHeight?: number;
  }
): Promise<string> {
  const built = await buildSignedTx(connection, wallet, ixs, opts);
  const sig = await connection.sendRawTransaction(built.serialized, {
    skipPreflight: false,
    maxRetries: 3,
  });
  await connection.confirmTransaction(
    {
      signature: sig,
      blockhash: built.blockhash,
      lastValidBlockHeight: built.lastValidBlockHeight,
    },
    "confirmed"
  );
  console.info(`[omnipair:lending] ${label}`, sig);
  return sig;
}

async function buildSignedTx(
  connection: Connection,
  wallet: AnchorWallet,
  ixs: Parameters<Transaction["add"]>[0][],
  opts?: {
    extraSigners?: Keypair[];
    computeUnits?: number;
    blockhash?: string;
    lastValidBlockHeight?: number;
  }
): Promise<{
  serialized: Uint8Array;
  blockhash: string;
  lastValidBlockHeight: number;
}> {
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({
      units: opts?.computeUnits ?? CU,
    }),
    ...ixs
  );
  tx.feePayer = wallet.publicKey;
  let blockhash = opts?.blockhash;
  let lastValidBlockHeight = opts?.lastValidBlockHeight;
  if (!blockhash || lastValidBlockHeight == null) {
    const latest = await connection.getLatestBlockhash("confirmed");
    blockhash = latest.blockhash;
    lastValidBlockHeight = latest.lastValidBlockHeight;
  }
  tx.recentBlockhash = blockhash;
  if (opts?.extraSigners?.length) {
    tx.partialSign(...opts.extraSigners);
  }
  const signed = await wallet.signTransaction(tx);
  return {
    serialized: signed.serialize(),
    blockhash,
    lastValidBlockHeight,
  };
}

/**
 * One wallet approval for several txs (Phantom signAllTransactions), then send
 * sequentially. Used so recursive leverage feels like a single open.
 */
async function sendTxBundle(
  connection: Connection,
  wallet: AnchorWallet,
  parts: {
    ixs: Parameters<Transaction["add"]>[0][];
    extraSigners?: Keypair[];
    label: string;
    computeUnits?: number;
  }[]
): Promise<string[]> {
  if (parts.length === 0) return [];
  if (parts.length === 1) {
    const p = parts[0]!;
    return [
      await sendTx(connection, wallet, p.ixs, p.label, {
        extraSigners: p.extraSigners,
        computeUnits: p.computeUnits,
      }),
    ];
  }
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const txs: Transaction[] = [];
  for (const p of parts) {
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({
        units: p.computeUnits ?? CU,
      }),
      ...p.ixs
    );
    tx.feePayer = wallet.publicKey;
    tx.recentBlockhash = blockhash;
    if (p.extraSigners?.length) tx.partialSign(...p.extraSigners);
    txs.push(tx);
  }
  const signAll =
    wallet.signAllTransactions?.bind(wallet) ??
    (async (batch: Transaction[]) => {
      const out: Transaction[] = [];
      for (const t of batch) out.push(await wallet.signTransaction(t));
      return out;
    });
  const signed = await signAll(txs);
  const sigs: string[] = [];
  for (let i = 0; i < signed.length; i++) {
    const raw = signed[i]!.serialize();
    const sig = await connection.sendRawTransaction(raw, {
      skipPreflight: false,
      maxRetries: 3,
    });
    await connection.confirmTransaction(
      { signature: sig, blockhash, lastValidBlockHeight },
      "confirmed"
    );
    console.info(`[omnipair:lending] ${parts[i]!.label}`, sig);
    sigs.push(sig);
  }
  return sigs;
}

async function buildAddCollateralIxs(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  collateralMint: PublicKey;
  amountRaw: bigint;
  /**
   * When true (SOL collateral after a same-tx sell that left WSOL), skip
   * native→WSOL wrap — post the existing WSOL ATA balance as collateral.
   */
  wsolAlreadyFunded?: boolean;
  /**
   * Source token account (defaults to the user's ATA). Pass an ephemeral
   * account for leverage longs so Phantom never debits the bag ATA.
   */
  userCollateralTokenAccount?: PublicKey;
  /** Skip platform SOL skim (keeps leverage open under the 1232-byte tx cap). */
  skipPlatformFee?: boolean;
}): Promise<TransactionInstruction[]> {
  const { connection, wallet, snapshot, collateralMint, amountRaw } = params;
  const owner = wallet.publicKey;
  if (!owner) throw new Error("Wallet not connected");
  if (amountRaw <= BigInt(0)) throw new Error("Amount too small");

  const pairPk = snapshot.pair;
  const program = getProgram(connection, wallet);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pairAcct = await (program.account as any).pair.fetch(pairPk);
  const rateModel = pairAcct.rateModel as PublicKey;
  const [userPosition] = deriveOmnipairUserPosition(pairPk, owner);
  const [collateralVault] = deriveOmnipairCollateralVault(pairPk, collateralMint);
  const [futarchyAuthority] = deriveOmnipairFutarchyAuthority();
  const eventAuthority = omnipairEventAuthorityPda();
  const tokenProgram = await mintTokenProgram(connection, collateralMint);
  const userAta = getAssociatedTokenAddressSync(
    collateralMint,
    owner,
    false,
    tokenProgram
  );
  const userCollateralTokenAccount =
    params.userCollateralTokenAccount ?? userAta;
  const usingEphemeral = !userCollateralTokenAccount.equals(userAta);

  const ixs: TransactionInstruction[] = [];
  if (collateralMint.equals(NATIVE_MINT)) {
    const fee = params.skipPlatformFee
      ? null
      : buildPlatformFeeTransferIx({
          from: owner,
          solUi: Number(amountRaw) / 1e9,
        });
    if (!params.wsolAlreadyFunded) {
      const bal = await connection.getBalance(owner, "confirmed");
      const feeLamports = fee?.feeLamports ?? BigInt(0);
      const need =
        Number(amountRaw) + Number(feeLamports) + 10_000_000; /* rent buffer */
      if (bal < need) {
        throw new Error(
          `Insufficient SOL for collateral+fee+rent (have ${(bal / 1e9).toFixed(4)}, need ~${(need / 1e9).toFixed(4)})`
        );
      }
    }
    if (fee) {
      ixs.push(fee.ix);
      console.info("[platform-fee] add_collateral SOL skim", {
        bps: PLATFORM_FEE_BPS,
        feeLamports: fee.feeLamports.toString(),
      });
    }
    if (!usingEphemeral) {
      ixs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          owner,
          userAta,
          owner,
          NATIVE_MINT,
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID
        )
      );
    }
    if (!params.wsolAlreadyFunded) {
      ixs.push(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: userCollateralTokenAccount,
          lamports: Number(amountRaw),
        }),
        createSyncNativeInstruction(userCollateralTokenAccount)
      );
    }
  } else {
    // Idempotent ATA create — skip when posting from an ephemeral account.
    if (!usingEphemeral) {
      ixs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          owner,
          userAta,
          owner,
          collateralMint,
          tokenProgram,
          ASSOCIATED_TOKEN_PROGRAM_ID
        )
      );
    }
    if (!params.skipPlatformFee) {
      const tokenUi =
        Number(amountRaw) / 10 ** snapshot.projectTokenDecimals;
      const notionalSol =
        snapshot.spotPriceSol > 0 ? tokenUi * snapshot.spotPriceSol : 0;
      const fee = buildPlatformFeeTransferIx({
        from: owner,
        solUi: notionalSol,
      });
      if (fee) {
        ixs.push(fee.ix);
        console.info("[platform-fee] add_collateral token skim (SOL)", {
          bps: PLATFORM_FEE_BPS,
          feeLamports: fee.feeLamports.toString(),
          notionalSol,
        });
      }
    }
  }

  const ix = await program.methods
    .addCollateral({ amount: new BN(amountRaw.toString()) })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .accounts({
      pair: pairPk,
      rateModel,
      futarchyAuthority,
      userPosition,
      collateralVault,
      userCollateralTokenAccount,
      collateralTokenMint: collateralMint,
      user: owner,
      tokenProgram: TOKEN_PROGRAM_ID,
      token2022Program: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      eventAuthority,
      program: OMNIPAIR_PROGRAM_ID,
    } as any)
    .instruction();
  ixs.push(ix);
  return ixs;
}

/** Drop nested ComputeBudget ixs when bundling swap legs into one open tx. */
function withoutComputeBudget(
  ixs: TransactionInstruction[]
): TransactionInstruction[] {
  return ixs.filter(
    (ix) => !ix.programId.equals(ComputeBudgetProgram.programId)
  );
}

/**
 * Deposit project tokens (or SOL) as collateral into the Omnipair pair position.
 */
export async function sendOmnipairAddCollateralTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  /** Which side to post as collateral */
  collateralMint: PublicKey;
  /** Raw amount (lamports / token base units) */
  amountRaw: bigint;
}): Promise<string> {
  const ixs = await buildAddCollateralIxs(params);
  return sendTx(params.connection, params.wallet, ixs, "add_collateral");
}

async function buildBorrowIxs(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  borrowMint: PublicKey;
  amountRaw: bigint;
  /** Keep borrowed WSOL in ATA (needed when same-tx swap will spend it). */
  keepWsolAta?: boolean;
}): Promise<TransactionInstruction[]> {
  const { connection, wallet, snapshot, borrowMint, amountRaw } = params;
  const owner = wallet.publicKey;
  if (!owner) throw new Error("Wallet not connected");
  if (amountRaw <= BigInt(0)) throw new Error("Borrow amount too small");

  const pairPk = snapshot.pair;
  const program = getProgram(connection, wallet);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pairAcct = await (program.account as any).pair.fetch(pairPk);
  const rateModel = pairAcct.rateModel as PublicKey;
  const [userPosition] = deriveOmnipairUserPosition(pairPk, owner);
  const [reserveVault] = deriveOmnipairReserveVault(pairPk, borrowMint);
  const [futarchyAuthority] = deriveOmnipairFutarchyAuthority();
  const eventAuthority = omnipairEventAuthorityPda();
  const tokenProgram = await mintTokenProgram(connection, borrowMint);
  const userAta = getAssociatedTokenAddressSync(
    borrowMint,
    owner,
    false,
    tokenProgram
  );

  const ixs: TransactionInstruction[] = [
    createAssociatedTokenAccountIdempotentInstruction(
      owner,
      userAta,
      owner,
      borrowMint,
      tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ),
  ];

  if (borrowMint.equals(NATIVE_MINT)) {
    const fee = buildPlatformFeeTransferIx({
      from: owner,
      solUi: Number(amountRaw) / 1e9,
    });
    if (fee) {
      ixs.push(fee.ix);
      console.info("[platform-fee] borrow SOL skim", {
        bps: PLATFORM_FEE_BPS,
        feeLamports: fee.feeLamports.toString(),
      });
    }
  }

  const ix = await program.methods
    .borrow({ amount: new BN(amountRaw.toString()) })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .accounts({
      pair: pairPk,
      userPosition,
      rateModel,
      futarchyAuthority,
      reserveVault,
      userReserveTokenAccount: userAta,
      reserveTokenMint: borrowMint,
      user: owner,
      tokenProgram: TOKEN_PROGRAM_ID,
      token2022Program: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      eventAuthority,
      program: OMNIPAIR_PROGRAM_ID,
    } as any)
    .instruction();
  ixs.push(ix);

  // Unwrap WSOL unless a later same-tx swap will spend it as WSOL.
  if (borrowMint.equals(NATIVE_MINT) && !params.keepWsolAta) {
    ixs.push(
      createCloseAccountInstruction(userAta, owner, owner, [], TOKEN_PROGRAM_ID)
    );
  }
  return ixs;
}

/**
 * Borrow `borrowMint` against existing collateral (isolated pair market).
 */
export async function sendOmnipairBorrowTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  borrowMint: PublicKey;
  amountRaw: bigint;
}): Promise<string> {
  const ixs = await buildBorrowIxs(params);
  return sendTx(params.connection, params.wallet, ixs, "borrow");
}

/**
 * Borrow flow matching Omnipair docs:
 * post project-token collateral → borrow SOL (up to ~65% of collateral value for safety).
 */
export async function sendOmnipairBorrowAgainstProjectTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  /** Project token UI amount to post as collateral */
  collateralTokenUi: number;
  /** Optional override for SOL borrow UI; defaults to ~60% of collateral value */
  borrowSolUi?: number;
  /** Set true only when explicitly adding collateral/debt to an existing loan. */
  allowAddToExistingLoan?: boolean;
}): Promise<{
  /** Prefer 1 bundled signature (add collateral + borrow). */
  sigs: string[];
  collateralSig: string;
  borrowSig: string;
  /** Raw project tokens actually transferred this tx (0 if borrowing against existing coll). */
  addedCollateralRaw: bigint;
  borrowedSolUi: number;
}> {
  const { connection, wallet, snapshot, collateralTokenUi } = params;
  const dec = snapshot.projectTokenDecimals;
  const collRaw = BigInt(Math.floor(collateralTokenUi * 10 ** dec));
  if (collRaw <= BigInt(0)) throw new Error("Enter collateral amount");

  const spot = snapshot.spotPriceSol;
  if (!(spot > 0)) throw new Error("Pool spot unavailable");

  const collValueSol = collateralTokenUi * spot;
  // Thin-pool impact-aware CF is often ≪ 22%; start conservative and back off.
  const borrowSolUi =
    params.borrowSolUi != null && params.borrowSolUi > 0
      ? params.borrowSolUi
      : collValueSol * 0.12;
  let borrowRaw = BigInt(Math.floor(borrowSolUi * 1e9));
  if (borrowRaw <= BigInt(0)) throw new Error("Borrow amount too small");

  const isBorrowPowerErr = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    return (
      msg.includes("BorrowingPowerExceeded") ||
      msg.includes("0x177a") ||
      msg.includes("6010") ||
      msg.includes("DebtMathOverflow") ||
      msg.includes("0x179c") ||
      msg.includes("6044")
    );
  };

  const existing = await fetchOmnipairUserPosition({
    connection,
    wallet,
    snapshot,
  });
  const projectIs0 = existing
    ? existing.token0.equals(snapshot.projectMint)
    : false;
  const existingDebtProj = existing
    ? projectIs0
      ? existing.debt0Raw
      : existing.debt1Raw
    : BigInt(0);
  const existingCollSol = existing
    ? NATIVE_MINT.equals(existing.token0)
      ? existing.collateral0
      : existing.collateral1
    : BigInt(0);
  const existingDebtSol = existing
    ? NATIVE_MINT.equals(existing.token0)
      ? existing.debt0Raw
      : existing.debt1Raw
    : BigInt(0);
  const existingProjectColl = existing
    ? projectIs0
      ? existing.collateral0
      : existing.collateral1
    : BigInt(0);
  // Allow Borrow alongside active Leverage (Long or Short) — isolated by per-position
  // collateralRaw/debtRaw tracking on close. Always deposit fresh collateral from wallet.
  let needAdd = collRaw;

  let lastErr: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (borrowRaw <= BigInt(0)) break;
    try {
      const ixs: TransactionInstruction[] = [];
      ixs.push(
        ...(await buildAddCollateralIxs({
          connection,
          wallet,
          snapshot,
          collateralMint: snapshot.projectMint,
          amountRaw: needAdd,
        }))
      );
      ixs.push(
        ...(await buildBorrowIxs({
          connection,
          wallet,
          snapshot,
          borrowMint: NATIVE_MINT,
          amountRaw: borrowRaw,
        }))
      );
      // Pre-simulate before prompting wallet so BorrowingPowerExceeded backs off silently.
      const sim = await preSimulateCloseIxs({
        connection,
        payer: wallet.publicKey,
        ixs,
        computeUnits: CU,
      });
      if (!sim.ok) {
        if (isBorrowPowerErr(sim.errorText)) {
          lastErr = new Error(sim.errorText);
          borrowRaw = (borrowRaw * BigInt(65)) / BigInt(100);
          continue;
        }
        throw new Error(`Borrow simulation failed: ${sim.errorText.slice(0, 180)}`);
      }
      const sig = await sendTx(
        connection,
        wallet,
        ixs,
        "borrow_open_1sig"
      );
      return {
        sigs: [sig],
        collateralSig: sig,
        borrowSig: sig,
        addedCollateralRaw: needAdd,
        borrowedSolUi: Number(borrowRaw) / 1e9,
      };
    } catch (e) {
      lastErr = e;
      if (!isBorrowPowerErr(e)) throw e;
      borrowRaw = (borrowRaw * BigInt(50)) / BigInt(100);
      console.warn(
        `[omnipair:borrow] borrow backoff — retry @ attempt ${attempt + 1}`
      );
      // After a failed bundle, collateral may already be posted — don't double-add.
      const mid = await fetchOmnipairUserPosition({
        connection,
        wallet,
        snapshot,
      });
      const have = mid
        ? mid.token0.equals(snapshot.projectMint)
          ? mid.collateral0
          : mid.collateral1
        : BigInt(0);
      needAdd = have >= collRaw ? BigInt(0) : collRaw - have;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("BorrowingPowerExceeded after backoff");
}

/**
 * Leverage open (1 signature) — Omnipair Dusk model on V1 primitives:
 *
 * Long (debt=quote/SOL): wallet SOL margin → swap margin(+borrow SOL) → TOKEN collateral.
 * Short (debt=base/TOKEN): wallet TOKEN margin → swap margin(+borrow TOKEN) → SOL collateral.
 *
 * Matches dusk-sdk: "Opening leverage funded in the debt asset; margin plus borrowing
 * buys collateral." Close settles residual back in the debt token.
 */
async function readAtaRaw(connection: Connection, ata: PublicKey): Promise<bigint> {
  try {
    const bal = await connection.getTokenAccountBalance(ata, "confirmed");
    return BigInt(bal.value.amount);
  } catch {
    return BigInt(0);
  }
}

/**
 * Simulate ixs and return how much this ATA *increased* (post − pre).
 * Absolute post-balance is wrong: it includes tokens the wallet already held,
 * and AddCollateral(that) makes Phantom debit the user's existing bag.
 */
/** Slight under-post so AddCollateral never debits more than the ATA holds (fee dust). */
function postCollateralHaircut(amount: bigint): bigint {
  if (amount <= BigInt(0)) return amount;
  const cut = amount / BigInt(5000); // 2 bps
  const min = BigInt(1024);
  const h = cut > min ? cut : min;
  return amount > h ? amount - h : amount;
}

async function simulateAtaEndBalance(params: {
  connection: Connection;
  payer: PublicKey;
  ixs: TransactionInstruction[];
  ata: PublicKey;
  extraSigners?: Keypair[];
  blockhash?: string;
  replaceRecentBlockhash?: boolean;
}): Promise<bigint | null> {
  const { connection, payer, ixs, ata, extraSigners = [] } = params;
  try {
    const blockhash =
      params.blockhash ??
      (await connection.getLatestBlockhash("confirmed")).blockhash;
    const msg = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        ...ixs,
      ],
    }).compileToV0Message();
    const vtx = new VersionedTransaction(msg);
    if (extraSigners.length) vtx.sign(extraSigners);
    const sim = await connection.simulateTransaction(vtx, {
      sigVerify: false,
      replaceRecentBlockhash: params.replaceRecentBlockhash ?? !params.blockhash,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [ata.toBase58()] },
    });
    if (sim.value.err) return null;
    const acct = sim.value.accounts?.[0];
    if (!acct?.data) return null;
    const b64 = Array.isArray(acct.data) ? acct.data[0] : acct.data;
    if (typeof b64 !== "string") return null;
    const buf = Buffer.from(b64, "base64");
    if (buf.length < AccountLayout.span) return null;
    return AccountLayout.decode(buf).amount;
  } catch {
    return null;
  }
}

async function simulateAtaDelta(params: {
  connection: Connection;
  payer: PublicKey;
  ixs: TransactionInstruction[];
  ata: PublicKey;
  extraSigners?: Keypair[];
  /** Pin blockhash so sizing matches the eventual send. */
  blockhash?: string;
  /** When false, keep the provided blockhash (exact-fill leverage opens). */
  replaceRecentBlockhash?: boolean;
}): Promise<bigint | null> {
  const { connection, payer, ixs, ata, extraSigners = [] } = params;
  try {
    const pre = await readAtaRaw(connection, ata);
    const blockhash =
      params.blockhash ??
      (await connection.getLatestBlockhash("confirmed")).blockhash;
    const msg = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        ...ixs,
      ],
    }).compileToV0Message();
    const vtx = new VersionedTransaction(msg);
    if (extraSigners.length) vtx.sign(extraSigners);
    const sim = await connection.simulateTransaction(vtx, {
      sigVerify: false,
      replaceRecentBlockhash: params.replaceRecentBlockhash ?? !params.blockhash,
      commitment: "confirmed",
      accounts: {
        encoding: "base64",
        addresses: [ata.toBase58()],
      },
    });
    if (sim.value.err) {
      console.warn(
        "[omnipair:sim] err",
        sim.value.err,
        sim.value.logs?.slice(-6)
      );
      return null;
    }
    const acct = sim.value.accounts?.[0];
    if (!acct || acct.data === null || acct.data === undefined) {
      return pre === BigInt(0) ? BigInt(0) : null;
    }
    const raw = acct.data;
    const b64 = Array.isArray(raw) ? raw[0] : raw;
    if (typeof b64 !== "string") return null;
    const buf = Buffer.from(b64, "base64");
    if (buf.length < AccountLayout.span) return pre === BigInt(0) ? BigInt(0) : null;
    const post = AccountLayout.decode(buf).amount;
    return post > pre ? post - pre : BigInt(0);
  } catch (e) {
    console.warn(
      "[omnipair:sim] failed",
      e instanceof Error ? e.message.slice(0, 160) : e
    );
    return null;
  }
}

/**
 * Collateral to post = new fill only.
 * Never raise a simulated delta up to minOut — that pulls tokens the user
 * already held. If sim failed, under-post minOut (small leftover, no sweep).
 */
function collateralRawFromSimOrQuote(params: {
  simulated: bigint | null;
  expected: bigint;
  minOut: bigint;
  attempt: number;
}): bigint {
  const { simulated, minOut } = params;
  if (simulated != null && simulated > BigInt(0)) return simulated;
  return minOut > BigInt(0) ? minOut : BigInt(1);
}

export type LeverageWalletPreview = {
  /** Project-token raw delta (post − pre). Long open must be ~0. */
  tokenDelta: bigint;
  /** Native lamport delta. Long open must be negative (SOL deposit). */
  solDelta: bigint;
  err: string | null;
};

/** Full-tx simulation of the signature Phantom would show. Does not send. */
export async function previewLeverageWalletEffect(params: {
  connection: Connection;
  owner: PublicKey;
  ixs: TransactionInstruction[];
  extraSigners?: Keypair[];
  tokenAta: PublicKey;
  blockhash?: string;
  replaceRecentBlockhash?: boolean;
}): Promise<LeverageWalletPreview> {
  const { connection, owner, ixs, extraSigners = [], tokenAta } = params;
  const preSol = BigInt(await connection.getBalance(owner, "confirmed"));
  const preTok = await readAtaRaw(connection, tokenAta);
  try {
    const blockhash =
      params.blockhash ??
      (await connection.getLatestBlockhash("confirmed")).blockhash;
    const msg = new TransactionMessage({
      payerKey: owner,
      recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        ...ixs,
      ],
    }).compileToV0Message();
    const vtx = new VersionedTransaction(msg);
    if (extraSigners.length) vtx.sign(extraSigners);
    const sim = await connection.simulateTransaction(vtx, {
      sigVerify: false,
      replaceRecentBlockhash: params.replaceRecentBlockhash ?? !params.blockhash,
      commitment: "confirmed",
      accounts: {
        encoding: "base64",
        addresses: [owner.toBase58(), tokenAta.toBase58()],
      },
    });
    if (sim.value.err) {
      return {
        tokenDelta: BigInt(0),
        solDelta: BigInt(0),
        err: JSON.stringify(sim.value.err),
      };
    }
    const [solAcct, tokAcct] = sim.value.accounts ?? [];
    const postSol =
      solAcct && typeof solAcct.lamports === "number"
        ? BigInt(solAcct.lamports)
        : preSol;
    let postTok = preTok;
    const data = tokAcct?.data;
    const b64 = Array.isArray(data) ? data[0] : data;
    if (typeof b64 === "string") {
      const buf = Buffer.from(b64, "base64");
      if (buf.length >= AccountLayout.span) {
        postTok = AccountLayout.decode(buf).amount;
      }
    } else if (data === null || data === undefined) {
      postTok = BigInt(0);
    }
    return {
      tokenDelta: postTok - preTok,
      solDelta: postSol - preSol,
      err: null,
    };
  } catch (e) {
    return {
      tokenDelta: BigInt(0),
      solDelta: BigInt(0),
      err: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function sendOmnipairLeverageStepTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  direction: "long" | "short";
  /** Long: SOL UI margin. Short: project-token UI margin. */
  marginUi: number;
  leverage: number;
  slippagePercent?: number;
  /** Build + simulate only. Never prompts a wallet or broadcasts. */
  dryRun?: boolean;
}): Promise<{
  sigs: string[];
  preview?: LeverageWalletPreview;
  collateralRaw?: bigint;
  debtRaw?: bigint;
}> {
  const {
    connection,
    wallet,
    snapshot,
    direction,
    marginUi,
    leverage,
    slippagePercent = 3,
  } = params;
  if (!(marginUi > 0)) throw new Error("Enter margin");
  const reserveSol =
    Number(snapshot.virtualReserveSolRaw ?? snapshot.reserveSolRaw) / 1e9;
  const spot = snapshot.spotPriceSol;
  if (!(spot > 0)) throw new Error("Pool spot unavailable");
  const borrowedUtil =
    direction === "long"
      ? snapshot.utilizationSol
      : snapshot.utilizationProject;
  const maxLev = maxLeverageFromBorrowHeadroom({
    direction,
    marginUi,
    snapshot,
    protocol: snapshot.protocol ?? "v1",
  });
  const lev = clampLeverage(leverage, maxLev);
  const dec = snapshot.projectTokenDecimals;
  const longHeadroomSol = longBorrowHeadroomSol(snapshot);
  const shortHeadroomTok = shortBorrowHeadroomTokenUi(snapshot);

  const isBorrowPowerErr = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    return (
      msg.includes("BorrowingPowerExceeded") ||
      msg.includes("0x177a") ||
      msg.includes("6010") ||
      msg.includes("DebtMathOverflow") ||
      msg.includes("0x179c") ||
      msg.includes("6044")
    );
  };

  const isRetryableOpenErr = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    return (
      isBorrowPowerErr(e) ||
      /0x1781|6017|6023|0xb|NonNativeHasBalance|InsufficientBalanceForCollateral|SlippageExceeded|Insufficient|custom program error|InstructionError|Simulation failed/i.test(
        msg
      )
    );
  };

  if (direction === "long") {
    /**
     * Single signature — Phantom must show −SOL only (deposit asset).
     * Buy + AddCollateral go through an ephemeral project-token account so the
     * user's TESTRUN ATA is never in the tx (no Estimated Changes −TESTRUN).
     */
    const owner = wallet.publicKey;
    if (!owner) throw new Error("Wallet not connected");
    const projectTokProg = await mintTokenProgram(
      connection,
      snapshot.projectMint
    );
    const projectAta = getAssociatedTokenAddressSync(
      snapshot.projectMint,
      owner,
      false,
      projectTokProg
    );
    const ephRent = await connection.getMinimumBalanceForRentExemption(
      ACCOUNT_SIZE
    );

    let lastErr: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      // One Phantom tx = margin + at most one borrow loop (no bump signAll).
      const wantBorrow = lev <= 1.05 ? 0 : marginUi * (lev - 1);
      const cf = impactAwareBorrowCf({
        reserveSol,
        collateralSol: marginUi,
        utilization: borrowedUtil,
        fixedCfBps: snapshot.fixedCfBps,
      });
      const recursiveBorrowCap = marginUi * (cf / Math.max(1e-6, 1 - cf));
      const totalBorrowBudget =
        Math.min(wantBorrow, longHeadroomSol, recursiveBorrowCap) *
        Math.pow(0.55, attempt);
      // Tighter slip → higher minOut → less ephemeral leftover (and smaller txs).
      const longSlip = Math.max(slippagePercent, 3) + attempt * 3;

      try {
        // One blockhash for size-sim → preview → send so AddCollateral matches fill.
        const { blockhash, lastValidBlockHeight } =
          await connection.getLatestBlockhash("confirmed");
        const ephKp = Keypair.generate();
        const eph = ephKp.publicKey;
        const setupIxs: TransactionInstruction[] = [
          SystemProgram.createAccount({
            fromPubkey: owner,
            newAccountPubkey: eph,
            lamports: ephRent,
            space: ACCOUNT_SIZE,
            programId: projectTokProg,
          }),
          createInitializeAccount3Instruction(
            eph,
            snapshot.projectMint,
            owner,
            projectTokProg
          ),
        ];

        const marginSwap = await buildOmnipairSwapIxs({
          connection,
          wallet,
          snapshot,
          side: "buy",
          amountUi: marginUi,
          slippagePercent: longSlip,
          userTokenOutAccount: eph,
          skipEnsureProjectAta: true,
          // Reuse WSOL ATA for the borrow leg (saves close+recreate ixs / bytes).
          keepWsolAta: true,
        });
        if (marginSwap.minAmountOut <= BigInt(0)) {
          throw new Error("Margin swap floor is zero — try a larger deposit");
        }

        // Order matters: margin buy → post collateral → THEN borrow.
        // (Borrowing before AddCollateral is why >~1.5x Phantom-sim failed.)
        const marginBody: TransactionInstruction[] = [
          ...setupIxs,
          ...withoutComputeBudget(marginSwap.ixs),
        ];
        const ixs: TransactionInstruction[] = [...marginBody];
        const extraSigners: Keypair[] = [ephKp, ...marginSwap.signers];
        const borrowBody: TransactionInstruction[] = [];
        const borrowSigners: Keypair[] = [];

        // Post the simulated fill, not the slippage floor. A floor leaves TESTRUN
        // in this user-owned account, which Phantom shows as "+TESTRUN received".
        const marginBal = await simulateAtaDelta({
          connection,
          payer: owner,
          ixs,
          ata: eph,
          extraSigners,
          blockhash,
          replaceRecentBlockhash: false,
        });
        const marginCollRaw =
          marginBal != null && marginBal > BigInt(0)
            ? marginBal
            : marginSwap.minAmountOut;
        const marginColl = postCollateralHaircut(marginCollRaw);
        console.info("[omnipair:leverage] long margin fill (ephemeral)", {
          expected: marginSwap.expectedAmountOut.toString(),
          sim: marginBal?.toString() ?? null,
          posting: marginColl.toString(),
          eph: eph.toBase58(),
        });
        ixs.push(
          ...(await buildAddCollateralIxs({
            connection,
            wallet,
            snapshot,
            collateralMint: snapshot.projectMint,
            amountRaw: marginColl,
            userCollateralTokenAccount: eph,
            skipPlatformFee: true,
          }))
        );

        let totalLongCollRaw = marginColl;
        let totalLongDebtRaw = BigInt(0);
        let rSolCursor =
          BigInt(snapshot.reserveSolRaw) + marginSwap.amountIn;
        let rProjCursor =
          BigInt(snapshot.reserveProjectRaw) > marginSwap.expectedAmountOut
            ? BigInt(snapshot.reserveProjectRaw) - marginSwap.expectedAmountOut
            : BigInt(1);
        // Climb CF inside this one signature (V1 has no open_leverage).
        // Each loop: borrow → buy into ephemeral → post minOut. Stop when the
        // next loop would exceed the tx size cap or no longer simulates.
        const postedUi = Number(marginColl) / 10 ** snapshot.projectTokenDecimals;
        const spotAfter =
          rProjCursor > BigInt(0)
            ? Number(rSolCursor) /
              1e9 /
              (Number(rProjCursor) / 10 ** snapshot.projectTokenDecimals)
            : spot;
        let collMarkSol = Math.max(0, postedUi * spotAfter);
        let debtSol = 0;
        const txBytes = (list: TransactionInstruction[]) => {
          try {
            const tx = new Transaction().add(
              ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
              ...list
            );
            tx.feePayer = owner;
            tx.recentBlockhash = blockhash;
            return tx.serialize({
              requireAllSignatures: false,
              verifySignatures: false,
            }).length;
          } catch {
            return 10_000;
          }
        };
        const maxBorrowLoops =
          marginUi > 0.15 ? 1 : marginUi > 0.04 ? 2 : 4;
        for (
          let loop = 0;
          loop < maxBorrowLoops && debtSol + 1e-6 < totalBorrowBudget;
          loop++
        ) {
          const power = Math.max(0, collMarkSol * cf - debtSol) * 0.9;
          let thisBorrow = Math.min(totalBorrowBudget - debtSol, power);
          let added = false;
          for (let shrink = 0; shrink < 4 && thisBorrow > 0.000_5; shrink++) {
            const borrowRaw = BigInt(Math.floor(thisBorrow * 1e9));
            if (borrowRaw <= BigInt(0)) break;
            const borrowIxs = await buildBorrowIxs({
              connection,
              wallet,
              snapshot,
              borrowMint: NATIVE_MINT,
              amountRaw: borrowRaw,
              keepWsolAta: true,
            });
            const borrowSwap = await buildOmnipairSwapIxs({
              connection,
              wallet,
              snapshot,
              side: "buy",
              amountUi: Number(borrowRaw) / 1e9,
              slippagePercent: longSlip,
              skipNativeWrap: true,
              keepWsolAta: true,
              userTokenOutAccount: eph,
              skipEnsureProjectAta: true,
              overrideReserves: {
                reserveSolRaw: rSolCursor,
                reserveProjectRaw: rProjCursor,
              },
            });
            const borrowEnd = await simulateAtaEndBalance({
              connection,
              payer: owner,
              ixs: [
                ...ixs,
                ...borrowIxs,
                ...withoutComputeBudget(borrowSwap.ixs),
              ],
              ata: eph,
              extraSigners: [...extraSigners, ...borrowSwap.signers],
              blockhash,
              replaceRecentBlockhash: false,
            });
            const borrowColl =
              borrowEnd != null && borrowEnd > BigInt(0)
                ? postCollateralHaircut(borrowEnd)
                : postCollateralHaircut(borrowSwap.minAmountOut);
            if (borrowColl <= BigInt(0)) break;
            const addIxs = await buildAddCollateralIxs({
              connection,
              wallet,
              snapshot,
              collateralMint: snapshot.projectMint,
              amountRaw: borrowColl,
              userCollateralTokenAccount: eph,
              skipPlatformFee: true,
            });
            const nextIxs = [
              ...ixs,
              ...borrowIxs,
              ...withoutComputeBudget(borrowSwap.ixs),
              ...addIxs,
            ];
            const bytes = txBytes(nextIxs);
            if (bytes > 1200) {
              console.warn("[omnipair:leverage] borrow leg exceeds tx size", bytes);
              thisBorrow = 0;
              break;
            }
            const trialOk = await previewLeverageWalletEffect({
              connection,
              owner,
              ixs: nextIxs,
              extraSigners: [...extraSigners, ...borrowSwap.signers],
              tokenAta: projectAta,
              blockhash,
              replaceRecentBlockhash: true,
            });
            if (trialOk.err) {
              console.warn(
                "[omnipair:leverage] borrow leg sim",
                trialOk.err.slice(0, 180)
              );
              thisBorrow *= 0.6;
              continue;
            }
            const borrowOnly = [
              ...borrowIxs,
              ...withoutComputeBudget(borrowSwap.ixs),
            ];
            ixs.push(...borrowOnly, ...addIxs);
            borrowBody.push(...borrowOnly);
            borrowSigners.push(...borrowSwap.signers);
            extraSigners.push(...borrowSwap.signers);
            totalLongDebtRaw += borrowRaw;
            totalLongCollRaw += borrowColl;
            debtSol += Number(borrowRaw) / 1e9;
            const addedUi =
              Number(borrowColl) / 10 ** snapshot.projectTokenDecimals;
            const spotLeg =
              rProjCursor > borrowSwap.expectedAmountOut
                ? Number(rSolCursor + borrowRaw) /
                  1e9 /
                  (Number(rProjCursor - borrowSwap.expectedAmountOut) /
                    10 ** snapshot.projectTokenDecimals)
                : spotAfter;
            collMarkSol += addedUi * spotLeg;
            rSolCursor += borrowRaw;
            rProjCursor =
              rProjCursor > borrowSwap.expectedAmountOut
                ? rProjCursor - borrowSwap.expectedAmountOut
                : BigInt(1);
            console.info("[omnipair:leverage] long open borrow (ephemeral)", {
              loop,
              thisBorrow,
              debtSol,
              effective: marginUi > 0 ? 1 + debtSol / marginUi : 1,
            });
            added = true;
            break;
          }
          if (!added) break;
        }
        // Rebuild collateral amounts from a fresh sim immediately before the
        // signature check. Phantom attributes every TESTRUN account this wallet
        // owns, so the ephemeral account is closed at zero — no "+TESTRUN".
        const postExact = async (amount: bigint) =>
          buildAddCollateralIxs({
            connection,
            wallet,
            snapshot,
            collateralMint: snapshot.projectMint,
            amountRaw: amount,
            userCollateralTokenAccount: eph,
            skipPlatformFee: true,
          });
        let sealed: TransactionInstruction[] | null = null;
        let sealedPreview: LeverageWalletPreview | null = null;
        let sealedBlockhash = "";
        let sealedLastValid = 0;
        for (let seal = 0; seal < 4 && !sealed; seal++) {
          const { blockhash: bh, lastValidBlockHeight: lvbh } =
            await connection.getLatestBlockhash("confirmed");
          const marginNow = await simulateAtaDelta({
            connection,
            payer: owner,
            ixs: marginBody,
            ata: eph,
            extraSigners: [ephKp, ...marginSwap.signers],
            blockhash: bh,
            replaceRecentBlockhash: false,
          });
          if (marginNow == null || marginNow <= BigInt(0)) continue;
          const addMargin = await postExact(
            postCollateralHaircut(marginNow)
          );
          let built = [...marginBody, ...addMargin];
          let coll = postCollateralHaircut(marginNow);
          if (borrowBody.length) {
            const borrowEnd = await simulateAtaEndBalance({
              connection,
              payer: owner,
              ixs: [...built, ...borrowBody],
              ata: eph,
              extraSigners: [ephKp, ...marginSwap.signers, ...borrowSigners],
              blockhash: bh,
              replaceRecentBlockhash: false,
            });
            if (borrowEnd == null || borrowEnd <= BigInt(0)) continue;
            const borrowPost = postCollateralHaircut(borrowEnd);
            built = [...built, ...borrowBody, ...(await postExact(borrowPost))];
            coll += borrowPost;
          }
          const sealedBytes = txBytes(built);
          // Borrow leg fills the legacy tx cap — skip ephemeral close (saves an ix).
          if (sealedBytes < 1100) {
            const ephLeft = await simulateAtaEndBalance({
              connection,
              payer: owner,
              ixs: built,
              ata: eph,
              extraSigners: [ephKp, ...marginSwap.signers, ...borrowSigners],
              blockhash: bh,
              replaceRecentBlockhash: false,
            });
            if (ephLeft == null || ephLeft <= BigInt(512)) {
              built = [
                ...built,
                createCloseAccountInstruction(
                  eph,
                  owner,
                  owner,
                  [],
                  projectTokProg
                ),
              ];
            }
          }
          const sealedTry = await previewLeverageWalletEffect({
            connection,
            owner,
            ixs: built,
            extraSigners: [ephKp, ...marginSwap.signers, ...borrowSigners],
            tokenAta: projectAta,
            blockhash: bh,
            replaceRecentBlockhash: false,
          });
          if (sealedTry.err) {
            console.warn(
              "[omnipair:leverage] seal",
              seal,
              sealedTry.err.slice(0, 160)
            );
            continue;
          }
          sealed = built;
          sealedPreview = sealedTry;
          sealedBlockhash = bh;
          sealedLastValid = lvbh;
          totalLongCollRaw = coll;
          ixs.length = 0;
          ixs.push(...built);
        }
        if (!sealed || !sealedPreview) {
          throw new Error("Simulation failed: could not close collateral account");
        }
        const preview = sealedPreview;
        if (preview.err) {
          throw new Error(`Simulation failed: ${preview.err}`);
        }
        // User's TESTRUN ATA must not move at all.
        const stealTol = BigInt(100_000);
        if (
          preview.tokenDelta < -stealTol ||
          preview.tokenDelta > stealTol
        ) {
          throw new Error(
            `Refusing long open: project ATA moved (delta=${preview.tokenDelta})`
          );
        }
        if (!(preview.solDelta < BigInt(-1_000_000))) {
          throw new Error(
            `Refusing long open: expected SOL debit (delta=${preview.solDelta})`
          );
        }

        if (params.dryRun) {
          return {
            sigs: [],
            preview,
            collateralRaw: totalLongCollRaw,
            debtRaw: totalLongDebtRaw,
          };
        }

        const sig = await sendTx(
          connection,
          wallet,
          ixs,
          totalLongDebtRaw > BigInt(0)
            ? "leverage_long_open"
            : "leverage_long_open_1x",
          {
            extraSigners,
            computeUnits: 1_400_000,
            blockhash: sealedBlockhash || undefined,
            lastValidBlockHeight:
              sealedLastValid > 0 ? sealedLastValid : undefined,
          }
        );
        return {
          sigs: [sig],
          preview,
          collateralRaw: totalLongCollRaw,
          debtRaw: totalLongDebtRaw,
        };
      } catch (e) {
        lastErr = e;
        // Never retry a full open if a prior bundle already posted collateral/debt.
        try {
          const mid = await fetchOmnipairUserPosition({
            connection,
            wallet,
            snapshot,
          });
          if (
            mid &&
            (mid.debt0Raw > BigInt(0) ||
              mid.debt1Raw > BigInt(0) ||
              mid.collateral0 > BigInt(0) ||
              mid.collateral1 > BigInt(0))
          ) {
            throw e instanceof Error
              ? e
              : new Error("Leverage open partially filled — not retrying");
          }
        } catch (inner) {
          if (inner === e || (inner instanceof Error && inner === lastErr)) {
            throw inner;
          }
          /* position fetch failed — fall through to retry rules */
        }
        if (!isRetryableOpenErr(e)) throw e;
        if (lev <= 1.05 && attempt >= 2) throw e;
        console.warn(
          `[omnipair:leverage] long recursive backoff @ attempt ${attempt + 1}`
        );
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error("Long leverage failed after backoff");
  }

  // Short: single signature — Phantom shows −TOKEN only (sell leaves WSOL → post as coll).
  // Borrow project tokens from cash headroom (not CF × margin).
  const shortOwner = wallet.publicKey;
  if (!shortOwner) throw new Error("Wallet not connected");
  const wsolAta = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    shortOwner,
    false,
    TOKEN_PROGRAM_ID
  );
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    const wantBorrow = lev <= 1.05 ? 0 : marginUi * (lev - 1);
    const shortCf = impactAwareBorrowCf({
      reserveSol,
      collateralSol: marginUi * Math.max(spot, 0),
      utilization: borrowedUtil,
      fixedCfBps: snapshot.fixedCfBps,
    });
    const recursiveBorrowCap =
      marginUi * (shortCf / Math.max(1e-6, 1 - shortCf));
    const totalBorrowBudget =
      Math.min(wantBorrow, shortHeadroomTok, recursiveBorrowCap) *
      Math.pow(0.55, attempt);
    const shortSlip = Math.max(slippagePercent, 12) + attempt * 5;

    try {
      const marginSwap = await buildOmnipairSwapIxs({
        connection,
        wallet,
        snapshot,
        side: "sell",
        amountUi: marginUi,
        slippagePercent: shortSlip,
        keepWsolAta: true,
      });
      if (marginSwap.minAmountOut <= BigInt(0)) {
        throw new Error("Margin sell floor is zero — try a larger deposit");
      }

      // Post WSOL collateral at slippage floor (guaranteed ≤ sell fill).
      const marginSolRaw = marginSwap.minAmountOut;
      if (marginSolRaw <= BigInt(0)) {
        throw new Error("Margin sell produced no SOL");
      }
      console.info("[omnipair:leverage] short margin SOL fill", {
        expected: marginSwap.expectedAmountOut.toString(),
        posting: marginSolRaw.toString(),
      });

      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash("confirmed");
      const shortOwner2 = wallet.publicKey!;
      const wsolEnd = await simulateAtaEndBalance({
        connection,
        payer: shortOwner2,
        ixs: withoutComputeBudget(marginSwap.ixs),
        ata: wsolAta,
        extraSigners: marginSwap.signers,
        blockhash,
        replaceRecentBlockhash: false,
      });
      const marginSolPost = postCollateralHaircut(
        wsolEnd != null && wsolEnd > BigInt(0)
          ? wsolEnd
          : marginSolRaw
      );
      const ixs: TransactionInstruction[] = [
        ...withoutComputeBudget(marginSwap.ixs),
        ...(await buildAddCollateralIxs({
          connection,
          wallet,
          snapshot,
          collateralMint: NATIVE_MINT,
          amountRaw: marginSolPost,
          wsolAlreadyFunded: true,
        })),
      ];
      const extraSigners: Keypair[] = [...marginSwap.signers];
      let totalShortDebtRaw = BigInt(0);

      // Margin collateral first, then one borrow loop (same order as long).
      let rProjCursor =
        BigInt(snapshot.reserveProjectRaw) + marginSwap.amountIn;
      let rSolCursor =
        BigInt(snapshot.reserveSolRaw) > marginSwap.expectedAmountOut
          ? BigInt(snapshot.reserveSolRaw) - marginSwap.expectedAmountOut
          : BigInt(1);
      const collMarkTok = marginUi * 0.97;
      const power = Math.max(0, collMarkTok * shortCf) * 0.92;
      let thisBorrow = Math.min(totalBorrowBudget, power);
      for (let shrink = 0; shrink < 4 && thisBorrow > 1e-9; shrink++) {
        const borrowRaw = BigInt(Math.floor(thisBorrow * 10 ** dec));
        if (borrowRaw <= BigInt(0)) break;
        const borrowIxs = await buildBorrowIxs({
          connection,
          wallet,
          snapshot,
          borrowMint: snapshot.projectMint,
          amountRaw: borrowRaw,
        });
        const sellUi = (Number(borrowRaw) / 10 ** dec) * 0.98;
        const borrowSwap = await buildOmnipairSwapIxs({
          connection,
          wallet,
          snapshot,
          side: "sell",
          amountUi: sellUi,
          slippagePercent: shortSlip,
          keepWsolAta: true,
          overrideReserves: {
            reserveSolRaw: rSolCursor,
            reserveProjectRaw: rProjCursor,
          },
        });
        const borrowWsolEnd = await simulateAtaEndBalance({
          connection,
          payer: shortOwner,
          ixs: [
            ...ixs,
            ...borrowIxs,
            ...withoutComputeBudget(borrowSwap.ixs),
          ],
          ata: wsolAta,
          extraSigners: [...extraSigners, ...borrowSwap.signers],
          blockhash,
          replaceRecentBlockhash: false,
        });
        const borrowColl = postCollateralHaircut(
          borrowWsolEnd != null && borrowWsolEnd > BigInt(0)
            ? borrowWsolEnd
            : borrowSwap.minAmountOut
        );
        const trial = [
          ...ixs,
          ...borrowIxs,
          ...withoutComputeBudget(borrowSwap.ixs),
          ...(await buildAddCollateralIxs({
            connection,
            wallet,
            snapshot,
            collateralMint: NATIVE_MINT,
            amountRaw: borrowColl,
            wsolAlreadyFunded: true,
          })),
        ];
        const trialOk = await previewLeverageWalletEffect({
          connection,
          owner: shortOwner,
          ixs: trial,
          extraSigners: [...extraSigners, ...borrowSwap.signers],
          tokenAta: getAssociatedTokenAddressSync(
            snapshot.projectMint,
            shortOwner,
            false,
            await mintTokenProgram(connection, snapshot.projectMint)
          ),
          blockhash,
          replaceRecentBlockhash: false,
        });
        if (trialOk.err) {
          thisBorrow *= 0.55;
          continue;
        }
        console.info("[omnipair:leverage] short open borrow", {
          thisBorrow,
          posting: borrowColl.toString(),
        });
        ixs.push(
          ...borrowIxs,
          ...withoutComputeBudget(borrowSwap.ixs),
          ...(await buildAddCollateralIxs({
            connection,
            wallet,
            snapshot,
            collateralMint: NATIVE_MINT,
            amountRaw: borrowColl,
            wsolAlreadyFunded: true,
          }))
        );
        extraSigners.push(...borrowSwap.signers);
        totalShortDebtRaw += borrowRaw;
        break;
      }
      const projectTokProg = await mintTokenProgram(
        connection,
        snapshot.projectMint
      );
      const projectAta = getAssociatedTokenAddressSync(
        snapshot.projectMint,
        shortOwner,
        false,
        projectTokProg
      );
      const preview = await previewLeverageWalletEffect({
        connection,
        owner: shortOwner,
        ixs,
        extraSigners,
        tokenAta: projectAta,
        blockhash,
        replaceRecentBlockhash: false,
      });
      if (preview.err) {
        throw new Error(`Simulation failed: ${preview.err}`);
      }
      // Short margin is project tokens — expect a token debit, but not more than
      // margin × (1 + small fee headroom). Extra would mean a bag over-sweep.
      const marginRaw = BigInt(Math.floor(marginUi * 10 ** dec));
      const maxTokenDebit = (marginRaw * BigInt(110)) / BigInt(100) + BigInt(1);
      if (preview.tokenDelta < -maxTokenDebit) {
        throw new Error(
          `Refusing short open: token debit exceeds margin (delta=${preview.tokenDelta})`
        );
      }

      if (params.dryRun) {
        return {
          sigs: [],
          preview,
          debtRaw: totalShortDebtRaw,
        };
      }

      const sig = await sendTx(
        connection,
        wallet,
        ixs,
        totalShortDebtRaw > BigInt(0)
          ? "leverage_short_open"
          : "leverage_short_open_1x",
        {
          extraSigners,
          computeUnits: 1_400_000,
          blockhash,
          lastValidBlockHeight,
        }
      );
      return { sigs: [sig], preview, debtRaw: totalShortDebtRaw };
    } catch (e) {
      lastErr = e;
      if (!isRetryableOpenErr(e)) throw e;
      if (lev <= 1.05 && attempt >= 2) throw e;
      console.warn(
        `[omnipair:leverage] short recursive backoff @ attempt ${attempt + 1}`
      );
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("Short leverage failed after backoff");
}

const U64_MAX = new BN("18446744073709551615");

export type OmnipairUserPositionView = {
  position: PublicKey;
  collateral0: bigint;
  collateral1: bigint;
  debt0Shares: bigint;
  debt1Shares: bigint;
  debt0Raw: bigint;
  debt1Raw: bigint;
  /** Locked liquidation CF for collateral0 (bps). */
  collateral0LiquidationCfBps: number;
  /** Locked liquidation CF for collateral1 (bps). */
  collateral1LiquidationCfBps: number;
  token0: PublicKey;
  token1: PublicKey;
};

function sharesToDebt(shares: BN, totalDebt: BN, totalShares: BN): bigint {
  if (shares.isZero() || totalShares.isZero()) return BigInt(0);
  return BigInt(shares.mul(totalDebt).div(totalShares).toString());
}

/** Read on-chain user position + debt amounts (from pair share math). */
export async function fetchOmnipairUserPosition(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  owner?: PublicKey;
}): Promise<OmnipairUserPositionView | null> {
  const { connection, wallet, snapshot } = params;
  const owner = params.owner ?? wallet.publicKey;
  if (!owner) return null;
  const pairPk = snapshot.pair;
  const [position] = deriveOmnipairUserPosition(pairPk, owner);
  const info = await connection.getAccountInfo(position, "confirmed");
  if (!info) return null;

  const program = getProgram(connection, wallet);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pos = await (program.account as any).userPosition.fetch(position);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pair = await (program.account as any).pair.fetch(pairPk);

  const debt0Shares = BigInt((pos.debt0Shares as BN).toString());
  const debt1Shares = BigInt((pos.debt1Shares as BN).toString());
  return {
    position,
    collateral0: BigInt((pos.collateral0 as BN).toString()),
    collateral1: BigInt((pos.collateral1 as BN).toString()),
    debt0Shares,
    debt1Shares,
    debt0Raw: sharesToDebt(
      pos.debt0Shares as BN,
      pair.totalDebt0 as BN,
      pair.totalDebt0Shares as BN
    ),
    debt1Raw: sharesToDebt(
      pos.debt1Shares as BN,
      pair.totalDebt1 as BN,
      pair.totalDebt1Shares as BN
    ),
    collateral0LiquidationCfBps: Number(
      pos.collateral0LiquidationCfBps ?? pos.collateral0_liquidation_cf_bps ?? 0
    ),
    collateral1LiquidationCfBps: Number(
      pos.collateral1LiquidationCfBps ?? pos.collateral1_liquidation_cf_bps ?? 0
    ),
    token0: pair.token0 as PublicKey,
    token1: pair.token1 as PublicKey,
  };
}

async function buildRepayIxs(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  repayMint: PublicKey;
  amountRaw?: bigint;
  repayAll?: boolean;
  /** Optional pre-fetched position (avoids extra RPC when bundling). */
  pos?: OmnipairUserPositionView | null;
}): Promise<TransactionInstruction[]> {
  const { connection, wallet, snapshot, repayMint } = params;
  const owner = wallet.publicKey;
  if (!owner) throw new Error("Wallet not connected");
  const amountBn = params.repayAll
    ? U64_MAX
    : new BN((params.amountRaw ?? BigInt(0)).toString());
  if (!params.repayAll && amountBn.lten(0)) throw new Error("Repay amount too small");

  const pairPk = snapshot.pair;
  const program = getProgram(connection, wallet);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pairAcct = await (program.account as any).pair.fetch(pairPk);
  const rateModel = pairAcct.rateModel as PublicKey;
  const [userPosition] = deriveOmnipairUserPosition(pairPk, owner);
  const [reserveVault] = deriveOmnipairReserveVault(pairPk, repayMint);
  const [futarchyAuthority] = deriveOmnipairFutarchyAuthority();
  const eventAuthority = omnipairEventAuthorityPda();
  const tokenProgram = await mintTokenProgram(connection, repayMint);
  const userAta = getAssociatedTokenAddressSync(
    repayMint,
    owner,
    false,
    tokenProgram
  );

  const ixs: TransactionInstruction[] = [
    createAssociatedTokenAccountIdempotentInstruction(
      owner,
      userAta,
      owner,
      repayMint,
      tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ),
  ];

  // Ensure WSOL ATA has enough for repay-all (program checks ATA balance).
  if (repayMint.equals(NATIVE_MINT)) {
    const pos =
      params.pos !== undefined
        ? params.pos
        : await fetchOmnipairUserPosition({ connection, wallet, snapshot });
    let need = params.repayAll
      ? pos
        ? repayMint.equals(pos.token0)
          ? pos.debt0Raw
          : pos.debt1Raw
        : BigInt(0)
      : (params.amountRaw ?? BigInt(0));
    // Small buffer for interest between fetch and execution.
    need = (need * BigInt(1005)) / BigInt(1000) + BigInt(1000);
    const bal = await connection.getTokenAccountBalance(userAta).catch(() => null);
    const have = BigInt(bal?.value.amount ?? "0");
    if (have < need) {
      const topUp = need - have;
      ixs.push(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: userAta,
          lamports: Number(topUp),
        }),
        createSyncNativeInstruction(userAta)
      );
    }
  }

  const ix = await program.methods
    .repay({ amount: amountBn })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .accounts({
      pair: pairPk,
      userPosition,
      rateModel,
      futarchyAuthority,
      reserveVault,
      userReserveTokenAccount: userAta,
      reserveTokenMint: repayMint,
      user: owner,
      tokenProgram: TOKEN_PROGRAM_ID,
      token2022Program: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      eventAuthority,
      program: OMNIPAIR_PROGRAM_ID,
    } as any)
    .instruction();
  ixs.push(ix);

  if (repayMint.equals(NATIVE_MINT)) {
    ixs.push(
      createCloseAccountInstruction(userAta, owner, owner, [], TOKEN_PROGRAM_ID)
    );
  }
  return ixs;
}

async function buildRemoveCollateralIxs(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  collateralMint: PublicKey;
  amountRaw?: bigint;
  removeAll?: boolean;
  /**
   * When removing WSOL collateral and a later same-tx ix still needs WSOL
   * (e.g. short close → buy), leave the ATA open instead of unwrapping.
   */
  keepWsolAta?: boolean;
}): Promise<TransactionInstruction[]> {
  const { connection, wallet, snapshot, collateralMint } = params;
  const owner = wallet.publicKey;
  if (!owner) throw new Error("Wallet not connected");
  const amountBn = params.removeAll
    ? U64_MAX
    : new BN((params.amountRaw ?? BigInt(0)).toString());
  if (!params.removeAll && amountBn.lten(0)) {
    throw new Error("Withdraw amount too small");
  }

  const pairPk = snapshot.pair;
  const program = getProgram(connection, wallet);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pairAcct = await (program.account as any).pair.fetch(pairPk);
  const rateModel = pairAcct.rateModel as PublicKey;
  const [userPosition] = deriveOmnipairUserPosition(pairPk, owner);
  const [collateralVault] = deriveOmnipairCollateralVault(pairPk, collateralMint);
  const [futarchyAuthority] = deriveOmnipairFutarchyAuthority();
  const eventAuthority = omnipairEventAuthorityPda();
  const tokenProgram = await mintTokenProgram(connection, collateralMint);
  const userAta = getAssociatedTokenAddressSync(
    collateralMint,
    owner,
    false,
    tokenProgram
  );

  const ixs: TransactionInstruction[] = [
    createAssociatedTokenAccountIdempotentInstruction(
      owner,
      userAta,
      owner,
      collateralMint,
      tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ),
  ];

  const ix = await program.methods
    .removeCollateral({ amount: amountBn })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .accounts({
      pair: pairPk,
      userPosition,
      rateModel,
      futarchyAuthority,
      collateralVault,
      userCollateralTokenAccount: userAta,
      collateralTokenMint: collateralMint,
      user: owner,
      tokenProgram: TOKEN_PROGRAM_ID,
      token2022Program: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      eventAuthority,
      program: OMNIPAIR_PROGRAM_ID,
    } as any)
    .instruction();
  ixs.push(ix);

  if (collateralMint.equals(NATIVE_MINT) && !params.keepWsolAta) {
    ixs.push(
      createCloseAccountInstruction(userAta, owner, owner, [], TOKEN_PROGRAM_ID)
    );
  }
  return ixs;
}

/**
 * Repay borrowed tokens. Pass `amountRaw = u64::MAX` (via repayAll) to clear the side.
 */
export async function sendOmnipairRepayTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  repayMint: PublicKey;
  /** Raw token amount; omit / use repayAll for full repay */
  amountRaw?: bigint;
  repayAll?: boolean;
}): Promise<string> {
  const ixs = await buildRepayIxs(params);
  return sendTx(params.connection, params.wallet, ixs, "repay");
}

/** Withdraw collateral. `u64::MAX` only when debt is fully repaid. */
export async function sendOmnipairRemoveCollateralTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  collateralMint: PublicKey;
  amountRaw?: bigint;
  removeAll?: boolean;
}): Promise<string> {
  const ixs = await buildRemoveCollateralIxs(params);
  return sendTx(params.connection, params.wallet, ixs, "remove_collateral");
}

export type ClosePositionQuote = {
  direction: "long" | "short" | "borrow";
  collateralUi: number;
  collateralSymbol: "SOL" | "TOKEN";
  debtUi: number;
  debtSymbol: "SOL" | "TOKEN";
  /** Estimated net output back to user wallet in settlement asset. */
  receiveUi: number;
  /** Minimum net output at given slippagePercent. */
  minReceiveUi: number;
  receiveSymbol: "SOL" | "TOKEN";
  /** Estimated gross swap output before deducting repaid debt. */
  grossSwapOutUi: number;
  swapFeeBps: number;
  swapFeeUi: number;
  priceImpactPct: number;
  markSpotSol: number;
  markPriceUsd: number;
  markMcapUsd: number;
  /** True when user wallet SOL can cover debt for a single-signature atomic close. */
  singleSignatureLikely: boolean;
};

/**
 * Pure preview quote for closing an Omnipair position, using live GAMM virtual reserves.
 */
export function quoteOmnipairClosePosition(params: {
  pos: OmnipairUserPositionView;
  snapshot: OmnipairPoolSnapshot;
  direction?: "long" | "short" | "borrow";
  slippagePercent?: number;
  solUsd: number;
  totalSupply?: number;
  walletSolUi?: number;
  /** Optional isolated slice when both Borrow & Long are open on the same PDA */
  targetCollateralRaw?: bigint;
  targetDebtRaw?: bigint;
}): ClosePositionQuote {
  const {
    pos,
    snapshot,
    slippagePercent = 8,
    solUsd,
    totalSupply = 1_000_000_000,
    walletSolUi = 0,
    targetCollateralRaw,
    targetDebtRaw,
  } = params;
  const projectIs0 = pos.token0.equals(snapshot.projectMint);
  const dec = snapshot.projectTokenDecimals || 6;
  const scale = 10 ** dec;
  const rawDebtSol = NATIVE_MINT.equals(pos.token0) ? pos.debt0Raw : pos.debt1Raw;
  const rawCollProj = projectIs0 ? pos.collateral0 : pos.collateral1;
  const effDebtSolRaw =
    targetDebtRaw != null && targetDebtRaw > BigInt(0) && targetDebtRaw < rawDebtSol
      ? targetDebtRaw
      : rawDebtSol;
  const effCollProjRaw =
    targetCollateralRaw != null &&
    targetCollateralRaw > BigInt(0) &&
    targetCollateralRaw < rawCollProj
      ? targetCollateralRaw
      : rawCollProj;
  const debtSolUi = Number(effDebtSolRaw) / 1e9;
  const debtProjUi = Number(projectIs0 ? pos.debt0Raw : pos.debt1Raw) / scale;
  const collSolUi = Number(NATIVE_MINT.equals(pos.token0) ? pos.collateral0 : pos.collateral1) / 1e9;
  const collProjUi = Number(effCollProjRaw) / scale;

  const direction: "long" | "short" | "borrow" =
    params.direction ??
    (debtProjUi > 0
      ? "short"
      : debtSolUi > 0
        ? "long"
        : collSolUi > 0 && collProjUi === 0
          ? "short"
          : "long");

  const markSpotSol = snapshot.spotPriceSol;
  const markPriceUsd = markSpotSol * solUsd;
  const markMcapUsd = markPriceUsd * totalSupply;
  const swapFeeBps = (snapshot.swapFeeBps ?? 30) + PLATFORM_FEE_BPS;

  if (direction === "short") {
    // Omnipair V2 / dusk-sdk: close sells quote collateral → debt token, repays
    // debt, residual returned in the **debt token** (project mint), never SOL.
    // Isolated from any sibling Borrow (token coll / SOL debt) on the same PDA.
    const xSol =
      Number(snapshot.virtualReserveSolRaw ?? snapshot.reserveSolRaw) / 1e9;
    const yTok =
      Number(snapshot.virtualReserveProjectRaw ?? snapshot.reserveProjectRaw) /
      scale;
    const feeRate = (snapshot.swapFeeBps ?? 30) / 10_000;
    const platRate = PLATFORM_FEE_BPS / 10_000;
    let tokensFromColl = 0;
    let impactPct = 0;
    if (collSolUi > 0 && xSol > 0 && yTok > 0) {
      const dxGross = collSolUi * (1 - platRate);
      const dxNet = dxGross * (1 - feeRate);
      tokensFromColl = (dxNet * yTok) / (xSol + dxNet);
      const midTok = markSpotSol > 0 ? collSolUi / markSpotSol : 0;
      impactPct =
        midTok > 0
          ? Math.max(0, ((midTok - tokensFromColl) / midTok) * 100)
          : 0;
    }
    const residualTok = Math.max(0, tokensFromColl - debtProjUi);
    const slipFactor = 1 + Math.max(0.5, slippagePercent) / 100;
    const minResidualTok = Math.max(0, tokensFromColl / slipFactor - debtProjUi);
    const swapFeeUi = collSolUi * (swapFeeBps / 10_000);
    // Extra wallet SOL only needed when collateral sale cannot cover debt.
    const solNeededBeyondColl =
      tokensFromColl + 1e-12 < debtProjUi && markSpotSol > 0
        ? ((debtProjUi - tokensFromColl) * markSpotSol) / (1 - feeRate) / (1 - platRate)
        : 0;
    return {
      direction,
      collateralUi: collSolUi,
      collateralSymbol: "SOL",
      debtUi: debtProjUi,
      debtSymbol: "TOKEN",
      receiveUi: residualTok,
      minReceiveUi: minResidualTok,
      receiveSymbol: "TOKEN",
      grossSwapOutUi: tokensFromColl,
      swapFeeBps,
      swapFeeUi,
      priceImpactPct: impactPct,
      markSpotSol,
      markPriceUsd,
      markMcapUsd,
      singleSignatureLikely:
        walletSolUi + collSolUi >= solNeededBeyondColl * 1.06 + 0.01,
    };
  }

  if (direction === "borrow") {
    // Closing a Borrow loan repays SOL debt and returns the user's deposited tokens directly (NO swap!).
    return {
      direction,
      collateralUi: collProjUi,
      collateralSymbol: "TOKEN",
      debtUi: debtSolUi,
      debtSymbol: "SOL",
      receiveUi: collProjUi,
      minReceiveUi: collProjUi,
      receiveSymbol: "TOKEN",
      grossSwapOutUi: collProjUi,
      swapFeeBps: 0,
      swapFeeUi: 0,
      priceImpactPct: 0,
      markSpotSol,
      markPriceUsd,
      markMcapUsd,
      singleSignatureLikely: walletSolUi >= debtSolUi * 1.03 + 0.005,
    };
  }

  // Long: repay SOL debt, withdraw collProjUi tokens, swap collProjUi → SOL.
  const q = quoteOmnipairSwapUi({
    snapshot,
    side: "sell",
    amountUi: collProjUi,
    slippagePercent: Math.max(0.5, slippagePercent),
  });
  const grossSol = q.expectedOutUi;
  const minGrossSol = q.minOutUi;
  const netSol = Math.max(0, grossSol - debtSolUi);
  const minNetSol = Math.max(0, minGrossSol - debtSolUi);
  const swapFeeUi = grossSol * (swapFeeBps / 10_000);
  return {
    direction,
    collateralUi: collProjUi,
    collateralSymbol: "TOKEN",
    debtUi: debtSolUi,
    debtSymbol: "SOL",
    receiveUi: netSol,
    minReceiveUi: minNetSol,
    receiveSymbol: "SOL",
    grossSwapOutUi: grossSol,
    swapFeeBps,
    swapFeeUi,
    priceImpactPct: q.priceImpactPct,
    markSpotSol,
    markPriceUsd,
    markMcapUsd,
    singleSignatureLikely: walletSolUi >= debtSolUi * 1.03 + 0.01,
  };
}

async function preSimulateCloseIxs(params: {
  connection: Connection;
  payer: PublicKey;
  ixs: TransactionInstruction[];
  computeUnits?: number;
}): Promise<{ ok: true } | { ok: false; errorText: string }> {
  try {
    const { blockhash } = await params.connection.getLatestBlockhash("confirmed");
    const fullIxs = [
      ComputeBudgetProgram.setComputeUnitLimit({
        units: params.computeUnits ?? 1_400_000,
      }),
      ...params.ixs,
    ];
    const msg = new TransactionMessage({
      payerKey: params.payer,
      recentBlockhash: blockhash,
      instructions: fullIxs,
    }).compileToV0Message();
    const vtx = new VersionedTransaction(msg);
    const sim = await params.connection.simulateTransaction(vtx, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    });
    if (sim.value.err) {
      const logs = (sim.value.logs ?? []).join(" | ");
      return {
        ok: false,
        errorText: `${JSON.stringify(sim.value.err)} ${logs}`,
      };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, errorText: e instanceof Error ? e.message : String(e) };
  }
}

export type ClosePositionResult = {
  /** On-chain signatures that required a wallet signature (ideally 1). */
  sigs: string[];
  /** True when the position PDA exists but has zero debt+collateral (stale UI). */
  alreadyClosed?: boolean;
};

/**
 * Close leverage / borrow position in **one** signature.
 *
 * Dusk settlement: residual returns in the debt (funding) token.
 * - Long (TOKEN coll, SOL debt): withdraw TOKEN → sell → repay SOL → leftover SOL.
 * - Short (SOL coll, TOKEN debt): withdraw SOL → buy TOKEN → repay TOKEN → leftover TOKEN.
 * - Plain borrow (TOKEN coll, SOL debt, no swap size): same as long unwind.
 *
 * Returns `alreadyClosed: true` (0 sigs) when there is nothing on-chain to unwind —
 * callers must NOT treat that as a successful signed close.
 */
export async function sendOmnipairClosePositionTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  /** Hint for which unwind path; inferred from on-chain debt if omitted */
  direction?: "long" | "short" | "borrow";
  slippagePercent?: number;
  /** Optional isolated slice when both Borrow & Long are open on the same PDA */
  targetCollateralRaw?: bigint;
  targetDebtRaw?: bigint;
}): Promise<ClosePositionResult & {
  /** Estimated residual returned to wallet (UI units). */
  receivedUi?: number;
  receivedSymbol?: "SOL" | "TOKEN";
}> {
  const {
    connection,
    wallet,
    snapshot,
    slippagePercent = 8,
    targetCollateralRaw,
    targetDebtRaw,
  } = params;
  const owner = wallet.publicKey;
  if (!owner) throw new Error("Wallet not connected");

  const pos = await fetchOmnipairUserPosition({ connection, wallet, snapshot });
  if (!pos) {
    return { sigs: [], alreadyClosed: true };
  }

  const projectIs0 = pos.token0.equals(snapshot.projectMint);
  const debtSol = NATIVE_MINT.equals(pos.token0) ? pos.debt0Raw : pos.debt1Raw;
  const debtProject = projectIs0 ? pos.debt0Raw : pos.debt1Raw;
  const collSol = NATIVE_MINT.equals(pos.token0)
    ? pos.collateral0
    : pos.collateral1;
  const collProject = projectIs0 ? pos.collateral0 : pos.collateral1;
  const hasDebt = debtSol > BigInt(0) || debtProject > BigInt(0);
  const hasColl = collSol > BigInt(0) || collProject > BigInt(0);

  if (!hasDebt && !hasColl) {
    return { sigs: [], alreadyClosed: true };
  }

  // Infer direction from debt / collateral shape when not provided.
  const direction =
    params.direction ??
    (debtProject > BigInt(0)
      ? "short"
      : debtSol > BigInt(0)
        ? "long"
        : collSol > BigInt(0) && collProject === BigInt(0)
          ? "short"
          : "long");

  /**
   * Omnipair only releases *excess* collateral while debt is open. Closing in
   * one mega-tx then double-repay hits ZeroDebtAmount, and selling full coll
   * hits InsufficientBalance on fresh wallets. Two-tx unwind:
   *   Tx1 — withdraw free coll → swap → repayAll
   *   Tx2 — removeAll leftover → swap → repayAll (if anything remains)
   */
  const slip = Math.max(slippagePercent, 12);
  const dec = snapshot.projectTokenDecimals;
  const scale = 10 ** dec;
  const spot = snapshot.spotPriceSol;
  const reserveSol = Number(snapshot.reserveSolRaw) / 1e9;
  const sigs: string[] = [];
  const solBeforeClose = await connection.getBalance(owner, "confirmed");

  const projectTokProg = await mintTokenProgram(connection, snapshot.projectMint);
  const projectAta = getAssociatedTokenAddressSync(
    snapshot.projectMint,
    owner,
    false,
    projectTokProg
  );
  const readWalletTok = async () => {
    try {
      const bal = await connection.getTokenAccountBalance(projectAta);
      return BigInt(bal.value.amount);
    } catch {
      return BigInt(0);
    }
  };
  const tokBeforeClose = await readWalletTok();
  const readWalletWsol = async () => {
    const ata = getAssociatedTokenAddressSync(
      NATIVE_MINT,
      owner,
      false,
      TOKEN_PROGRAM_ID
    );
    try {
      const bal = await connection.getTokenAccountBalance(ata);
      return BigInt(bal.value.amount);
    } catch {
      return BigInt(0);
    }
  };

  const cfBps = projectIs0
    ? pos.collateral0LiquidationCfBps
    : pos.collateral1LiquidationCfBps;
  const cf =
    cfBps > 0 ? Math.min(0.84, cfBps / 10_000) : poolSafeCf(reserveSol);
  const safeCf = Math.max(0.08, cf * 0.8);

  const isBpErr = (msg: string) =>
    msg.includes("BorrowingPowerExceeded") ||
    msg.includes("0x177a") ||
    msg.includes("6010");

  // ── Dedicated Borrow Close: Repay SOL debt + Return deposited tokens directly (NO swap!) ──
  // Supports isolated partial close when a Leverage Long is ALSO open on the same PDA.
  if (direction === "borrow") {
    const isPartialDebt =
      targetDebtRaw != null && targetDebtRaw > BigInt(0) && targetDebtRaw < debtSol;
    const isPartialColl =
      targetCollateralRaw != null &&
      targetCollateralRaw > BigInt(0) &&
      targetCollateralRaw < collProject;
    // Add tiny +0.5% interest cushion on partial repay so accrued interest doesn't leave dust or break LTV.
    const repayRaw = isPartialDebt
      ? (targetDebtRaw! * BigInt(1005)) / BigInt(1000) > debtSol
        ? debtSol
        : (targetDebtRaw! * BigInt(1005)) / BigInt(1000)
      : debtSol;
    const repayAllFlag = !isPartialDebt || repayRaw >= debtSol;
    const withdrawRaw = isPartialColl ? targetCollateralRaw! : collProject;
    const removeAllFlag = !isPartialColl || withdrawRaw >= collProject;

    if (repayRaw <= BigInt(0) && withdrawRaw <= BigInt(0)) {
      return { sigs: [], alreadyClosed: true };
    }

    const repayNeedLamports =
      repayRaw > BigInt(0)
        ? (repayRaw * BigInt(103)) / BigInt(100) + BigInt(5_000_000)
        : BigInt(2_000_000);
    if (BigInt(solBeforeClose) < repayNeedLamports) {
      throw new Error(
        `You need at least ${(Number(repayNeedLamports) / 1e9).toFixed(4)} SOL in your wallet to repay this loan and get your ${(Number(withdrawRaw) / scale).toFixed(0)} tokens back.`
      );
    }

    const borrowCloseIxs: TransactionInstruction[] = [];
    if (repayRaw > BigInt(0)) {
      borrowCloseIxs.push(
        ...(await buildRepayIxs({
          connection,
          wallet,
          snapshot,
          repayMint: NATIVE_MINT,
          repayAll: repayAllFlag,
          amountRaw: repayAllFlag ? undefined : repayRaw,
          pos,
        }))
      );
    }
    if (withdrawRaw > BigInt(0)) {
      borrowCloseIxs.push(
        ...(await buildRemoveCollateralIxs({
          connection,
          wallet,
          snapshot,
          collateralMint: snapshot.projectMint,
          removeAll: removeAllFlag,
          amountRaw: removeAllFlag ? undefined : withdrawRaw,
        }))
      );
    }
    const sig = await sendTx(
      connection,
      wallet,
      borrowCloseIxs,
      "close_borrow_return_tokens",
      { computeUnits: 1_200_000 }
    );
    sigs.push(sig);
    const tokAfter = await readWalletTok();
    const returnedTokRaw =
      tokAfter > tokBeforeClose ? tokAfter - tokBeforeClose : withdrawRaw;
    return {
      sigs,
      receivedUi: Number(returnedTokRaw) / scale,
      receivedSymbol: "TOKEN",
    };
  }

  // ── Fast path: Atomic 1-signature close (zero BorrowingPowerExceeded!) ──
  // Repay debt first (clears EMA borrowing-power check), then withdraw collateral
  // and swap in the exact same atomic transaction.
  // Supports isolated partial close when a Borrow loan is ALSO open on the same PDA.
  let atomicClosed = false;
  if (direction === "long") {
    const isPartialDebt =
      targetDebtRaw != null && targetDebtRaw > BigInt(0) && targetDebtRaw < debtSol;
    const isPartialColl =
      targetCollateralRaw != null &&
      targetCollateralRaw > BigInt(0) &&
      targetCollateralRaw < collProject;
    const longRepayRaw = isPartialDebt
      ? (targetDebtRaw! * BigInt(1005)) / BigInt(1000) > debtSol
        ? debtSol
        : (targetDebtRaw! * BigInt(1005)) / BigInt(1000)
      : debtSol;
    const longRepayAll = !isPartialDebt || longRepayRaw >= debtSol;
    const longWithdrawRaw = isPartialColl ? targetCollateralRaw! : collProject;
    const longRemoveAll = !isPartialColl || longWithdrawRaw >= collProject;

    const repayNeedLamports =
      longRepayRaw > BigInt(0)
        ? (longRepayRaw * BigInt(103)) / BigInt(100) + BigInt(10_000_000)
        : BigInt(5_000_000);
    if (BigInt(solBeforeClose) >= repayNeedLamports) {
      const atomicIxs: TransactionInstruction[] = [];
      const atomicSigners: Keypair[] = [];
      if (longRepayRaw > BigInt(0)) {
        atomicIxs.push(
          ...(await buildRepayIxs({
            connection,
            wallet,
            snapshot,
            repayMint: NATIVE_MINT,
            repayAll: longRepayAll,
            amountRaw: longRepayAll ? undefined : longRepayRaw,
            pos,
          }))
        );
      }
      if (longWithdrawRaw > BigInt(0)) {
        atomicIxs.push(
          ...(await buildRemoveCollateralIxs({
            connection,
            wallet,
            snapshot,
            collateralMint: snapshot.projectMint,
            removeAll: longRemoveAll,
            amountRaw: longRemoveAll ? undefined : longWithdrawRaw,
          }))
        );
        const sellUi = Number(longWithdrawRaw) / scale;
        if (sellUi > 0) {
          const swap = await buildOmnipairSwapIxs({
            connection,
            wallet,
            snapshot,
            side: "sell",
            amountUi: sellUi,
            slippagePercent: Math.max(slip, 12),
          });
          atomicIxs.push(...swap.ixs);
          atomicSigners.push(...swap.signers);
        }
      }
      // Never touch SOL collateral if a Short debt is open on the other leg.
      if (collSol > BigInt(0) && debtProject === BigInt(0) && !isPartialColl) {
        atomicIxs.push(
          ...(await buildRemoveCollateralIxs({
            connection,
            wallet,
            snapshot,
            collateralMint: NATIVE_MINT,
            removeAll: true,
          }))
        );
      }
      if (atomicIxs.length > 0) {
        const sim = await preSimulateCloseIxs({
          connection,
          payer: owner,
          ixs: atomicIxs,
          computeUnits: 1_400_000,
        });
        if (sim.ok) {
          sigs.push(
            await sendTx(connection, wallet, atomicIxs, "close_position_atomic", {
              extraSigners: atomicSigners,
              computeUnits: 1_400_000,
            })
          );
          atomicClosed = true;
        } else {
          console.warn(
            "[omnipair:close] atomic 1-tx long pre-sim failed, falling back to 2-tx:",
            sim.errorText.slice(0, 220)
          );
        }
      }
    }
  } else {
    // Atomic short close (Omnipair V2 residual = debt token):
    //   1) withdraw SOL collateral → WSOL
    //   2) swap that WSOL (+ wallet top-up if underwater) → TOKEN
    //   3) repay TOKEN debt only
    // Never touch project-token collateral / SOL debt (sibling Borrow/Long).
    const collSolUi = Number(collSol) / 1e9;
    const debtTokUi = Number(debtProject) / scale;
    const xSol =
      Number(snapshot.virtualReserveSolRaw ?? snapshot.reserveSolRaw) / 1e9;
    const yTok =
      Number(snapshot.virtualReserveProjectRaw ?? snapshot.reserveProjectRaw) /
      scale;
    const feeRate = (snapshot.swapFeeBps ?? 30) / 10_000;
    const platRate = PLATFORM_FEE_BPS / 10_000;
    const tokensFromColl =
      collSolUi > 0 && xSol > 0 && yTok > 0
        ? (() => {
            const dxNet = collSolUi * (1 - platRate) * (1 - feeRate);
            return (dxNet * yTok) / (xSol + dxNet);
          })()
        : 0;
    const shortfallTok = Math.max(0, debtTokUi * 1.02 - tokensFromColl);
    const topUpSolUi =
      shortfallTok > 0 && yTok > shortfallTok && xSol > 0
        ? (xSol * shortfallTok) /
          ((yTok - shortfallTok) * (1 - feeRate) * (1 - platRate))
        : 0;
    const needWalletSol = topUpSolUi * 1.05 + 0.012;
    if (BigInt(solBeforeClose) >= BigInt(Math.ceil(needWalletSol * 1e9))) {
      const atomicIxs: TransactionInstruction[] = [];
      const atomicSigners: Keypair[] = [];
      if (collSol > BigInt(0)) {
        atomicIxs.push(
          ...(await buildRemoveCollateralIxs({
            connection,
            wallet,
            snapshot,
            collateralMint: NATIVE_MINT,
            removeAll: true,
            keepWsolAta: true,
          }))
        );
      }
      const spendSolUi = collSolUi + topUpSolUi;
      if (spendSolUi > 0.000_001) {
        const swap = await buildOmnipairSwapIxs({
          connection,
          wallet,
          snapshot,
          side: "buy",
          amountUi: spendSolUi * (topUpSolUi > 0 ? 1.0 : 0.995),
          slippagePercent: Math.max(slip, 14),
          // Coll lands in WSOL; only wrap native when topping up from wallet.
          skipNativeWrap: topUpSolUi <= 0.000_001 && collSol > BigInt(0),
        });
        atomicIxs.push(...swap.ixs);
        atomicSigners.push(...swap.signers);
      }
      if (debtProject > BigInt(0)) {
        atomicIxs.push(
          ...(await buildRepayIxs({
            connection,
            wallet,
            snapshot,
            repayMint: snapshot.projectMint,
            repayAll: true,
            pos,
          }))
        );
      }
      // Deliberately omit removeCollateral(project) — that belongs to Borrow/Long.
      if (atomicIxs.length > 0) {
        const sim = await preSimulateCloseIxs({
          connection,
          payer: owner,
          ixs: atomicIxs,
          computeUnits: 1_400_000,
        });
        if (sim.ok) {
          sigs.push(
            await sendTx(connection, wallet, atomicIxs, "close_short_atomic", {
              extraSigners: atomicSigners,
              computeUnits: 1_400_000,
            })
          );
          atomicClosed = true;
        } else {
          console.warn(
            "[omnipair:close] atomic short pre-sim failed, falling back:",
            sim.errorText.slice(0, 220)
          );
        }
      }
    }
  }

  // ── Fallback Tx1: pre-simulated free collateral → swap → repay ────────
  if (!atomicClosed) {
    const ixs: TransactionInstruction[] = [];
    const extraSigners: Keypair[] = [];

    if (direction === "short") {
      // Fallback short: withdraw free SOL coll → buy TOKEN → repay TOKEN debt.
      // Residual stays as TOKEN. Never touch project-token collateral (Borrow).
      const debtTokUi = Number(debtProject) / scale;
      const collSolUi = Number(collSol) / 1e9;
      const lockSpot = spot * 1.25;
      const lockedSolUi =
        lockSpot > 0 && debtTokUi > 0 ? (debtTokUi * lockSpot) / safeCf : 0;
      let freeSolUi = Math.max(0, collSolUi - lockedSolUi * 1.35);
      freeSolUi = Math.min(freeSolUi, collSolUi * 0.45);
      // If little free coll, prefer wallet SOL top-up to buy the debt tokens.
      let freeSolRaw = BigInt(Math.floor(freeSolUi * 1e9));

      let tx1Done = false;
      let lastTx1Err: unknown;
      for (let attempt = 0; attempt < 5 && !tx1Done; attempt++) {
        const attemptIxs: TransactionInstruction[] = [];
        const attemptSigners: Keypair[] = [];
        if (freeSolRaw > BigInt(50_000)) {
          attemptIxs.push(
            ...(await buildRemoveCollateralIxs({
              connection,
              wallet,
              snapshot,
              collateralMint: NATIVE_MINT,
              amountRaw: freeSolRaw,
              keepWsolAta: true,
            }))
          );
        }
        const existingWsol = await readWalletWsol();
        const buyFromWsol = existingWsol + freeSolRaw;
        let buyUi = (Number(buyFromWsol) / 1e9) * 0.92;
        let skipWrap =
          freeSolRaw > BigInt(50_000) || existingWsol > BigInt(50_000);
        if (buyUi < 0.000_001) {
          const nativeLamports = BigInt(
            await connection.getBalance(owner, "confirmed")
          );
          const feeBuffer = BigInt(5_000_000);
          const wrapLamports =
            nativeLamports > feeBuffer ? nativeLamports - feeBuffer : BigInt(0);
          buyUi = (Number(wrapLamports) / 1e9) * 0.9;
          skipWrap = false;
        }
        if (buyUi > 0.000_001) {
          const swap = await buildOmnipairSwapIxs({
            connection,
            wallet,
            snapshot,
            side: "buy",
            amountUi: buyUi,
            slippagePercent: Math.max(slip, 16),
            skipNativeWrap: skipWrap,
          });
          attemptIxs.push(...swap.ixs);
          attemptSigners.push(...swap.signers);
        }
        if (debtProject > BigInt(0)) {
          attemptIxs.push(
            ...(await buildRepayIxs({
              connection,
              wallet,
              snapshot,
              repayMint: snapshot.projectMint,
              repayAll: true,
              pos,
            }))
          );
        }
        if (attemptIxs.length === 0) break;
        const sim = await preSimulateCloseIxs({
          connection,
          payer: owner,
          ixs: attemptIxs,
          computeUnits: 1_400_000,
        });
        if (!sim.ok) {
          lastTx1Err = new Error(sim.errorText);
          if (!isBpErr(sim.errorText) || freeSolRaw <= BigInt(50_000)) {
            throw new Error(
              `Close simulation failed: ${sim.errorText.slice(0, 180)}`
            );
          }
          freeSolRaw = (freeSolRaw * BigInt(45)) / BigInt(100);
          console.warn(
            `[omnipair:close] short free-coll pre-sim backoff attempt ${attempt + 1}`
          );
          continue;
        }
        sigs.push(
          await sendTx(connection, wallet, attemptIxs, "close_short_tx1", {
            extraSigners: attemptSigners,
            computeUnits: 1_400_000,
          })
        );
        tx1Done = true;
      }
      if (!tx1Done && lastTx1Err) throw lastTx1Err;
      ixs.length = 0;
      extraSigners.length = 0;
    } else {
      // Long / borrow fallback: pre-simulate & back off freeTokRaw on BorrowingPowerExceeded
      // (Omnipair EMA lags spot after pumps, so spot-based freeTok can exceed EMA borrowing power).
      const debtSolUi = Number(debtSol) / 1e9;
      const collTokUi = Number(collProject) / scale;
      const lockedTokUi =
        spot > 0 && debtSolUi > 0 ? debtSolUi / safeCf / spot : 0;
      let freeTokUi = Math.min(
        Math.max(0, collTokUi - lockedTokUi * 1.25),
        collTokUi * 0.4
      );
      let freeTokRaw = BigInt(Math.floor(freeTokUi * scale));

      let tx1Done = false;
      let lastErrText = "";
      for (let attempt = 0; attempt < 6 && !tx1Done; attempt++) {
        const attemptIxs: TransactionInstruction[] = [];
        const attemptSigners: Keypair[] = [];
        if (freeTokRaw > BigInt(1000)) {
          attemptIxs.push(
            ...(await buildRemoveCollateralIxs({
              connection,
              wallet,
              snapshot,
              collateralMint: snapshot.projectMint,
              amountRaw: freeTokRaw,
            }))
          );
          const sellUi = (Number(freeTokRaw) / scale) * 0.98;
          if (sellUi > 0) {
            const swap = await buildOmnipairSwapIxs({
              connection,
              wallet,
              snapshot,
              side: "sell",
              amountUi: sellUi,
              slippagePercent: Math.max(slip, 20),
            });
            attemptIxs.push(...swap.ixs);
            attemptSigners.push(...swap.signers);
          }
        }
        if (debtSol > BigInt(0)) {
          attemptIxs.push(
            ...(await buildRepayIxs({
              connection,
              wallet,
              snapshot,
              repayMint: NATIVE_MINT,
              repayAll: true,
              pos,
            }))
          );
        }
        if (attemptIxs.length === 0) break;
        const sim = await preSimulateCloseIxs({
          connection,
          payer: owner,
          ixs: attemptIxs,
          computeUnits: 1_400_000,
        });
        if (!sim.ok) {
          lastErrText = sim.errorText;
          if (isBpErr(sim.errorText) && freeTokRaw > BigInt(1000)) {
            freeTokRaw = (freeTokRaw * BigInt(45)) / BigInt(100);
            console.warn(
              `[omnipair:close] long free-coll pre-sim backoff attempt ${attempt + 1}`
            );
            continue;
          }
          // Try repay-only if wallet has SOL, otherwise surface clear error.
          if (freeTokRaw > BigInt(0)) {
            freeTokRaw = BigInt(0);
            continue;
          }
          throw new Error(
            `Close simulation failed (need ~${(debtSolUi * 1.03 + 0.01).toFixed(4)} SOL in wallet to repay debt): ${lastErrText.slice(0, 140)}`
          );
        }
        sigs.push(
          await sendTx(connection, wallet, attemptIxs, "close_position_tx1", {
            extraSigners: attemptSigners,
            computeUnits: 1_400_000,
          })
        );
        tx1Done = true;
      }
      if (!tx1Done && lastErrText) {
        throw new Error(`Close simulation failed: ${lastErrText.slice(0, 180)}`);
      }
    }

    if (ixs.length > 0) {
      sigs.push(
        await sendTx(connection, wallet, ixs, "close_position_tx1", {
          extraSigners,
          computeUnits: 1_400_000,
        })
      );
    }
  }

  // ── Tx2: drain whatever is left now that debt is reduced/cleared ──────
  const mid = atomicClosed
    ? null
    : await fetchOmnipairUserPosition({ connection, wallet, snapshot });
  if (mid) {
    const midDebtSol = NATIVE_MINT.equals(mid.token0)
      ? mid.debt0Raw
      : mid.debt1Raw;
    const midDebtProj = projectIs0 ? mid.debt0Raw : mid.debt1Raw;
    const midCollSol = NATIVE_MINT.equals(mid.token0)
      ? mid.collateral0
      : mid.collateral1;
    const midCollProj = projectIs0 ? mid.collateral0 : mid.collateral1;
    const stillLive =
      midDebtSol > BigInt(0) ||
      midDebtProj > BigInt(0) ||
      midCollSol > BigInt(0) ||
      midCollProj > BigInt(0);

    if (stillLive) {
      const ixs: TransactionInstruction[] = [];
      const extraSigners: Keypair[] = [];

      if (direction === "short") {
        // Drain remaining SOL coll → TOKEN, repay TOKEN debt. Never withdraw
        // project-token collateral (that is the sibling Borrow/Long leg).
        let removedSolRaw = BigInt(0);
        if (midCollSol > BigInt(0) && midDebtProj === BigInt(0)) {
          ixs.push(
            ...(await buildRemoveCollateralIxs({
              connection,
              wallet,
              snapshot,
              collateralMint: NATIVE_MINT,
              removeAll: true,
              keepWsolAta: true,
            }))
          );
          removedSolRaw = midCollSol;
        } else if (midCollSol > BigInt(0) && midDebtProj > BigInt(0)) {
          const midDebtTokUi = Number(midDebtProj) / scale;
          const midCollSolUi = Number(midCollSol) / 1e9;
          const midLocked =
            spot > 0 && midDebtTokUi > 0
              ? (midDebtTokUi * spot * 1.25) / safeCf
              : 0;
          const midFreeUi = Math.min(
            Math.max(0, midCollSolUi - midLocked * 1.35),
            midCollSolUi * 0.45
          );
          const midFreeRaw = BigInt(Math.floor(midFreeUi * 1e9));
          if (midFreeRaw > BigInt(50_000)) {
            ixs.push(
              ...(await buildRemoveCollateralIxs({
                connection,
                wallet,
                snapshot,
                collateralMint: NATIVE_MINT,
                amountRaw: midFreeRaw,
                keepWsolAta: true,
              }))
            );
            removedSolRaw = midFreeRaw;
          }
        }
        const wsolHave = await readWalletWsol();
        const buyUi = (Number(wsolHave + removedSolRaw) / 1e9) * 0.95;
        // Always convert withdrawn SOL coll to TOKEN (debt asset residual),
        // even after debt is cleared — matches dusk-sdk close residual.
        if (buyUi > 0.000_001) {
          const swap = await buildOmnipairSwapIxs({
            connection,
            wallet,
            snapshot,
            side: "buy",
            amountUi: buyUi,
            slippagePercent: Math.max(slip, 18),
            skipNativeWrap: true,
          });
          ixs.push(...swap.ixs);
          extraSigners.push(...swap.signers);
        }
        if (midDebtProj > BigInt(0)) {
          ixs.push(
            ...(await buildRepayIxs({
              connection,
              wallet,
              snapshot,
              repayMint: snapshot.projectMint,
              repayAll: true,
              pos: mid,
            }))
          );
        }
        // Do NOT remove midCollProj / close WSOL→native here — that mixed Borrow
        // tokens into the short close receipt and paid residual as SOL.
      } else {
        // Long drain: removeAll only when debt is cleared; otherwise free slice only.
        // Never sell unrelated wallet inventory.
        if (midCollProj > BigInt(0) && midDebtSol === BigInt(0)) {
          ixs.push(
            ...(await buildRemoveCollateralIxs({
              connection,
              wallet,
              snapshot,
              collateralMint: snapshot.projectMint,
              removeAll: true,
            }))
          );
          const sellUi = (Number(midCollProj) / scale) * 0.98;
          if (sellUi > 0) {
            const swap = await buildOmnipairSwapIxs({
              connection,
              wallet,
              snapshot,
              side: "sell",
              amountUi: sellUi,
              slippagePercent: Math.max(slip, 22),
            });
            ixs.push(...swap.ixs);
            extraSigners.push(...swap.signers);
          }
        } else if (midCollProj > BigInt(0) && midDebtSol > BigInt(0)) {
          const midDebtSolUi = Number(midDebtSol) / 1e9;
          const midCollTokUi = Number(midCollProj) / scale;
          const midLockedTok =
            spot > 0 && midDebtSolUi > 0
              ? midDebtSolUi / safeCf / spot
              : 0;
          const midFreeTokUi = Math.min(
            Math.max(0, midCollTokUi - midLockedTok * 1.25),
            midCollTokUi * 0.4
          );
          const midFreeRaw = BigInt(Math.floor(midFreeTokUi * scale));
          if (midFreeRaw > BigInt(1000)) {
            ixs.push(
              ...(await buildRemoveCollateralIxs({
                connection,
                wallet,
                snapshot,
                collateralMint: snapshot.projectMint,
                amountRaw: midFreeRaw,
              }))
            );
            const sellUi = (Number(midFreeRaw) / scale) * 0.98;
            if (sellUi > 0) {
              const swap = await buildOmnipairSwapIxs({
                connection,
                wallet,
                snapshot,
                side: "sell",
                amountUi: sellUi,
                slippagePercent: Math.max(slip, 22),
              });
              ixs.push(...swap.ixs);
              extraSigners.push(...swap.signers);
            }
          }
        }
        if (midDebtSol > BigInt(0)) {
          ixs.push(
            ...(await buildRepayIxs({
              connection,
              wallet,
              snapshot,
              repayMint: NATIVE_MINT,
              repayAll: true,
              pos: mid,
            }))
          );
        }
        if (midCollSol > BigInt(0) && midDebtSol === BigInt(0)) {
          ixs.push(
            ...(await buildRemoveCollateralIxs({
              connection,
              wallet,
              snapshot,
              collateralMint: NATIVE_MINT,
              removeAll: true,
            }))
          );
        }
      }

      if (ixs.length > 0) {
        sigs.push(
          await sendTx(connection, wallet, ixs, "close_position_tx2", {
            extraSigners,
            computeUnits: 1_400_000,
          })
        );
      }
    }
  }

  if (sigs.length === 0) {
    return { sigs: [], alreadyClosed: true };
  }

  const after = await fetchOmnipairUserPosition({ connection, wallet, snapshot });
  if (after) {
    const afterDebtSol = NATIVE_MINT.equals(after.token0)
      ? after.debt0Raw
      : after.debt1Raw;
    const afterDebtProj = projectIs0 ? after.debt0Raw : after.debt1Raw;
    const wasPartialLong =
      direction === "long" &&
      targetDebtRaw != null &&
      targetDebtRaw > BigInt(0) &&
      targetDebtRaw < debtSol;
    // Only assert debt=0 on the leg we actually closed (never fail because of an isolated sibling Borrow or Short!).
    if (direction === "short" && afterDebtProj > BigInt(0)) {
      throw new Error("Short token debt remains after close — repay may have failed");
    }
    if (direction === "long" && !wasPartialLong && afterDebtSol > BigInt(0)) {
      throw new Error("Long SOL debt remains after close — repay may have failed");
    }
  }

  // Prefer live wallet deltas over stale equity estimates (esp. after a pump).
  const solAfterClose = await connection.getBalance(owner, "confirmed");
  const tokAfterClose = await readWalletTok();
  const solDelta = (solAfterClose - solBeforeClose) / 1e9;
  const tokDelta = Number(tokAfterClose - tokBeforeClose) / scale;
  const collValueSol =
    (Number(collProject) / scale) * snapshot.spotPriceSol +
    Number(collSol) / 1e9;
  const debtValueSol =
    Number(debtSol) / 1e9 +
    (Number(debtProject) / scale) * snapshot.spotPriceSol;
  const equitySol = Math.max(0, collValueSol - debtValueSol);
  // Borrow returns earlier with TOKEN. Here direction is narrowed to long|short.
  // Short residual = debt token (Omnipair V2); long residual = SOL.
  const receivedSymbol: "SOL" | "TOKEN" =
    direction === "short" ? "TOKEN" : "SOL";
  const receivedUi =
    receivedSymbol === "TOKEN"
      ? tokDelta > 0
        ? tokDelta
        : snapshot.spotPriceSol > 0
          ? equitySol / snapshot.spotPriceSol
          : 0
      : solDelta > 0
        ? solDelta
        : equitySol;

  return {
    sigs,
    receivedUi,
    receivedSymbol,
  };
}

/**
 * Liquidate an undercollateralized UserPosition (Omnipair `liquidate`).
 * Anyone can call; payer receives seized collateral (minus protocol penalty share).
 * Pass the collateral mint that backs the unhealthy debt.
 */
export async function sendOmnipairLiquidateTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  /** Owner of the underwater position */
  positionOwner: PublicKey;
  /** Collateral side to seize (project mint for borrows/longs; SOL for shorts) */
  collateralMint: PublicKey;
}): Promise<{ signature: string }> {
  const { connection, wallet, snapshot, positionOwner, collateralMint } =
    params;
  const payer = wallet.publicKey;
  if (!payer) throw new Error("Wallet not connected");

  const pairPk = snapshot.pair;
  const program = getProgram(connection, wallet);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pairAcct = await (program.account as any).pair.fetch(pairPk);
  const rateModel = pairAcct.rateModel as PublicKey;
  const [userPosition] = deriveOmnipairUserPosition(pairPk, positionOwner);
  const [collateralVault] = deriveOmnipairCollateralVault(
    pairPk,
    collateralMint
  );
  const [reserveVault] = deriveOmnipairReserveVault(pairPk, collateralMint);
  const [futarchyAuthority] = deriveOmnipairFutarchyAuthority();
  const eventAuthority = omnipairEventAuthorityPda();
  const tokenProgram = await mintTokenProgram(connection, collateralMint);
  const callerAta = getAssociatedTokenAddressSync(
    collateralMint,
    payer,
    false,
    tokenProgram
  );

  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(
      payer,
      callerAta,
      payer,
      collateralMint,
      tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ),
  ];

  const ix = await program.methods
    .liquidate()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .accounts({
      pair: pairPk,
      userPosition,
      rateModel,
      futarchyAuthority,
      collateralVault,
      callerTokenAccount: callerAta,
      collateralTokenMint: collateralMint,
      reserveVault,
      positionOwner,
      payer,
      tokenProgram: TOKEN_PROGRAM_ID,
      token2022Program: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      eventAuthority,
      program: OMNIPAIR_PROGRAM_ID,
    } as any)
    .instruction();

  ixs.push(ix);

  // Unwrap seized WSOL so liquidator receives native SOL.
  if (collateralMint.equals(NATIVE_MINT)) {
    ixs.push(
      createCloseAccountInstruction(callerAta, payer, payer, [], TOKEN_PROGRAM_ID)
    );
  }

  const signature = await sendTx(
    connection,
    wallet,
    ixs,
    `liquidate ${positionOwner.toBase58().slice(0, 8)}`
  );
  return { signature };
}

/**
 * Partial adjust: repay some debt and/or withdraw some collateral (explicit amounts).
 */
export async function sendOmnipairAdjustPositionTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  repayMint?: PublicKey;
  repayAmountRaw?: bigint;
  repayAll?: boolean;
  removeCollateralMint?: PublicKey;
  removeAmountRaw?: bigint;
  removeAll?: boolean;
}): Promise<{ sigs: string[] }> {
  const { connection, wallet, snapshot } = params;
  const sigs: string[] = [];
  if (params.repayMint && (params.repayAll || (params.repayAmountRaw ?? BigInt(0)) > BigInt(0))) {
    sigs.push(
      await sendOmnipairRepayTx({
        connection,
        wallet,
        snapshot,
        repayMint: params.repayMint,
        amountRaw: params.repayAmountRaw,
        repayAll: params.repayAll,
      })
    );
  }
  if (
    params.removeCollateralMint &&
    (params.removeAll || (params.removeAmountRaw ?? BigInt(0)) > BigInt(0))
  ) {
    sigs.push(
      await sendOmnipairRemoveCollateralTx({
        connection,
        wallet,
        snapshot,
        collateralMint: params.removeCollateralMint,
        amountRaw: params.removeAmountRaw,
        removeAll: params.removeAll,
      })
    );
  }
  if (!sigs.length) throw new Error("Nothing to adjust");
  return { sigs };
}

