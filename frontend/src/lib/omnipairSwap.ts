import { Program, AnchorProvider, BN } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  ACCOUNT_SIZE,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createAssociatedTokenAccountInstruction,
  createCloseAccountInstruction,
  createInitializeAccount3Instruction,
  createSyncNativeInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { IDL as OmnipairIdl } from "@omnipair/program-interface";
import type { Omnipair } from "@omnipair/program-interface";
import {
  OMNIPAIR_PROGRAM_ID,
  deriveOmnipairFutarchyAuthority,
  deriveOmnipairReserveVault,
  omnipairEventAuthorityPda,
} from "./omnipairProgram";
import {
  fetchOmnipairPoolSnapshot,
  type FetchOmnipairPoolSnapshotResult,
  type OmnipairPoolSnapshot,
} from "./omnipairPoolState";
import {
  buildPlatformFeeTransferIx,
  platformFeeRecipient,
  PLATFORM_FEE_BPS,
} from "./platformFee";
import { priceSolFromRawDecimals } from "./utils";
import { maxDuskSellRaw } from "./duskSellLimit";

const CU_SWAP = 600_000;
const WSOL_MINT_B58 = NATIVE_MINT.toBase58();

/** Keep native SOL for fees, wrap, and rent when using "100%" on buy. */
const BUY_SOL_BUFFER_LAMPORTS = 20_000_000;

function signatureFromSignedTransaction(signed: Transaction): string | null {
  const buf = signed.signature;
  if (!buf || buf.length === 0) return null;
  return bs58.encode(buf);
}

function errorTextDeep(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Parse `Transaction <sig> resulted` from SendTransactionError.message when present. */
function signatureFromSendErrorMessage(e: unknown): string | null {
  const msg = errorTextDeep(e);
  const m = msg.match(
    /Transaction\s+([1-9A-HJ-NP-Za-km-z]{64,128})\s+resulted/i
  );
  return m?.[1] ?? null;
}

function isDuplicateOrAlreadyProcessedError(e: unknown): boolean {
  const t = errorTextDeep(e);
  return (
    /already been processed/i.test(t) ||
    /AlreadyProcessed/i.test(t) ||
    /duplicate signature/i.test(t)
  );
}

async function pollSignatureLanded(
  connection: Connection,
  signature: string,
  timeoutMs = 90_000
): Promise<{ ok: true } | { ok: false; err?: unknown }> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { value } = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const st = value[0];
    if (st == null) {
      await new Promise(r => setTimeout(r, 400));
      continue;
    }
    if (st.err) {
      return { ok: false, err: st.err };
    }
    const c = st.confirmationStatus;
    if (c === "confirmed" || c === "finalized") {
      return { ok: true };
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return { ok: false };
}

/**
 * Confirm without `connection.confirmTransaction` (WebSocket subscription).
 * Sells were freezing ~20s when RPC logged `ws error: undefined` while the tx
 * had already landed — polling via HTTP avoids that stall.
 */
async function confirmTransactionPollingOnly(
  connection: Connection,
  signature: string,
  timeoutMs = 60_000
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { value } = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const st = value[0];
    if (st == null) {
      await new Promise(r => setTimeout(r, 350));
      continue;
    }
    if (st.err) {
      const errJson = JSON.stringify(st.err);
      if (/"Custom":\s*6017\b/.test(errJson)) {
        throw new Error(
          "Price moved beyond your slippage tolerance while confirming. Retry or increase slippage."
        );
      }
      if (/"Custom":\s*6023\b/.test(errJson)) {
        throw new Error(
          "Insufficient token balance for collateral — refresh balances and retry."
        );
      }
      throw new Error(`Transaction failed on-chain: ${errJson}`);
    }
    const c = st.confirmationStatus;
    if (c === "confirmed" || c === "finalized") {
      return;
    }
    await new Promise(r => setTimeout(r, 350));
  }
  throw new Error("Omnipair swap: confirmation timed out (RPC polling)");
}

function slipBpsFromPercent(slippagePercent: number): number {
  const n = Number(slippagePercent);
  if (!Number.isFinite(n) || n < 0) return 100;
  return Math.min(10_000, Math.max(0, Math.round(n * 100)));
}

function applySlippageFloor(raw: bigint, slipBps: number): bigint {
  if (raw <= BigInt(0)) return BigInt(0);
  return (raw * BigInt(10_000 - slipBps)) / BigInt(10_000);
}

export type OmnipairSwapQuoteUi = {
  /** Expected output in UI units (tokens on buy, SOL on sell) after GAMM + platform fees. */
  expectedOutUi: number;
  /** Guaranteed minimum output in UI units after slippage tolerance. */
  minOutUi: number;
  /** Expected output in raw smallest units (before slippage). */
  expectedOutRaw: bigint;
  /** Guaranteed minimum output in raw smallest units (after slippage). */
  minOutRaw: bigint;
  /** Price impact % vs mid spot (0–100). */
  priceImpactPct: number;
  /** True when expectedOut exceeds available GAMM cash reserve on the output side. */
  exceedsCashReserve: boolean;
  /** Sell larger than Dusk allows before end_price_nad hits zero. */
  exceedsSettlementLimit?: boolean;
  /** Token UI amount used after settlement capping (sells only). */
  effectiveAmountUi?: number;
};

/**
 * Exact Omnipair V1 GAMM swap quote using virtual reserves (`R_virtual = R_cash + R_debt`),
 * on-chain `swapFeeBps` (default 30 bps), platform fee (30 bps), and user slippage.
 * Works for both buy (SOL → token) and sell (token → SOL).
 */
export function quoteOmnipairSwapUi(params: {
  snapshot: OmnipairPoolSnapshot;
  side: OmnipairSwapSide;
  amountUi: number;
  slippagePercent: number;
}): OmnipairSwapQuoteUi {
  const empty: OmnipairSwapQuoteUi = {
    expectedOutUi: 0,
    minOutUi: 0,
    expectedOutRaw: BigInt(0),
    minOutRaw: BigInt(0),
    priceImpactPct: 0,
    exceedsCashReserve: false,
  };
  const { snapshot, side, amountUi, slippagePercent } = params;
  if (!(amountUi > 0) || !Number.isFinite(amountUi)) return empty;

  const dec = snapshot.projectTokenDecimals || 6;
  const rSol = BigInt(snapshot.virtualReserveSolRaw ?? snapshot.reserveSolRaw);
  const rProj = BigInt(
    snapshot.virtualReserveProjectRaw ?? snapshot.reserveProjectRaw
  );
  const cashSol = BigInt(snapshot.cashReserveSolRaw ?? snapshot.reserveSolRaw);
  const cashProj = BigInt(
    snapshot.cashReserveProjectRaw ?? snapshot.reserveProjectRaw
  );
  if (rSol <= BigInt(0) || rProj <= BigInt(0)) return empty;

  const swapFeeBps = BigInt(
    Math.min(5000, Math.max(0, Math.round(snapshot.swapFeeBps ?? 30)))
  );
  const platBps = BigInt(PLATFORM_FEE_BPS);
  const slipBps = slipBpsFromPercent(slippagePercent);

  if (side === "buy") {
    const grossIn = BigInt(Math.floor(amountUi * 1e9));
    if (grossIn <= BigInt(0)) return empty;
    const afterPlat = (grossIn * (BigInt(10_000) - platBps)) / BigInt(10_000);
    const dxAfterFee =
      (afterPlat * (BigInt(10_000) - swapFeeBps)) / BigInt(10_000);
    const expectedOutRaw = quoteBuyTokenOutCpmm(rSol, rProj, dxAfterFee);
    if (expectedOutRaw <= BigInt(0)) return empty;
    const minOutRaw = applySlippageFloor(expectedOutRaw, slipBps);
    const expectedOutUi = Number(expectedOutRaw) / 10 ** dec;
    const minOutUi = Number(minOutRaw) / 10 ** dec;
    const midOut =
      snapshot.spotPriceSol > 0 ? amountUi / snapshot.spotPriceSol : expectedOutUi;
    const priceImpactPct =
      midOut > 0 ? Math.max(0, ((midOut - expectedOutUi) / midOut) * 100) : 0;
    return {
      expectedOutUi,
      minOutUi,
      expectedOutRaw,
      minOutRaw,
      priceImpactPct,
      exceedsCashReserve: expectedOutRaw >= cashProj,
    };
  }

  // Sell: token → SOL. Cap to the size Dusk can settle before end_price_nad
  // hits zero (InvalidSettlementPrice / 6096 on thin SOL books).
  let amountIn = BigInt(Math.floor(amountUi * 10 ** dec));
  if (amountIn <= BigInt(0)) return empty;
  const poolMax = maxDuskSellRaw(snapshot);
  const exceedsSettlementLimit = poolMax > BigInt(0) && amountIn > poolMax;
  if (exceedsSettlementLimit) amountIn = poolMax;
  const effectiveAmountUi = Number(amountIn) / 10 ** dec;
  const dxAfterFee =
    (amountIn * (BigInt(10_000) - swapFeeBps)) / BigInt(10_000);
  const grossSolOut = quoteSellSolOutCpmm(rProj, rSol, dxAfterFee);
  if (grossSolOut <= BigInt(0)) return empty;
  const expectedOutRaw =
    (grossSolOut * (BigInt(10_000) - platBps)) / BigInt(10_000);
  const minOutRaw = applySlippageFloor(expectedOutRaw, slipBps);
  const expectedOutUi = Number(expectedOutRaw) / 1e9;
  const minOutUi = Number(minOutRaw) / 1e9;
  const midOut = effectiveAmountUi * snapshot.spotPriceSol;
  const priceImpactPct =
    midOut > 0 ? Math.max(0, ((midOut - expectedOutUi) / midOut) * 100) : 0;
  return {
    expectedOutUi,
    minOutUi,
    expectedOutRaw,
    minOutRaw,
    priceImpactPct,
    exceedsCashReserve: grossSolOut >= cashSol || exceedsSettlementLimit,
    exceedsSettlementLimit,
    effectiveAmountUi,
  };
}

/** UI helper: minimum SOL a sell receives after GAMM swap fee + platform fee + slippage. */
export function quoteOmnipairSellMinSolUi(params: {
  snapshot: OmnipairPoolSnapshot;
  amountUi: number;
  slippagePercent: number;
}): number {
  return quoteOmnipairSwapUi({ ...params, side: "sell" }).minOutUi;
}

/**
 * Constant-product SOL out for **sell** (project token → WSOL), same invariant as xy=k vaults:
 * Δy = y * Δx / (x + Δx) with x = project reserve (raw), y = WSOL reserve (raw), Δx = token in (raw).
 *
 * Using **mid price** `spot * amountUi` (reserve ratio × size) **overstates** Δy vs this curve, so
 * `minAmountOut` derived from spot was often **above** what the program pays → SlippageExceeded.
 */
function quoteSellSolOutCpmm(
  reserveProjectRaw: bigint,
  reserveSolRaw: bigint,
  amountInProjectRaw: bigint
): bigint {
  if (amountInProjectRaw <= BigInt(0)) return BigInt(0);
  const denom = reserveProjectRaw + amountInProjectRaw;
  if (denom <= BigInt(0)) return BigInt(0);
  return (reserveSolRaw * amountInProjectRaw) / denom;
}

/** Buy (WSOL → project): Δx = x * Δy / (y + Δy). Mid-price overstates tokens out → SlippageExceeded. */
function quoteBuyTokenOutCpmm(
  reserveSolRaw: bigint,
  reserveProjectRaw: bigint,
  amountInSolRaw: bigint
): bigint {
  if (amountInSolRaw <= BigInt(0)) return BigInt(0);
  const denom = reserveSolRaw + amountInSolRaw;
  if (denom <= BigInt(0)) return BigInt(0);
  return (reserveProjectRaw * amountInSolRaw) / denom;
}

async function mintOwnerProgram(
  connection: Connection,
  mint: PublicKey
): Promise<PublicKey> {
  const info = await connection.getAccountInfo(mint, "confirmed");
  if (!info) throw new Error(`Mint account not found: ${mint.toBase58()}`);
  if (info.owner.equals(TOKEN_2022_PROGRAM_ID)) return TOKEN_2022_PROGRAM_ID;
  return TOKEN_PROGRAM_ID;
}

function getOmnipairProgram(connection: Connection, wallet: AnchorWallet): Program<Omnipair> {
  const omnipairIdlForCluster = {
    ...OmnipairIdl,
    address: OMNIPAIR_PROGRAM_ID.toBase58(),
  };
  return new Program(
    omnipairIdlForCluster as Omnipair,
    new AnchorProvider(connection, wallet, { commitment: "confirmed" })
  );
}

export type OmnipairSwapSide = "buy" | "sell";

/** Quantities for `trades` / chart (raw lamports + raw token base units). */
export type OmnipairSwapFill = {
  timestamp: string;
  sol_amount_raw: string;
  token_amount_raw: string;
  price_sol: number;
};

export type OmnipairSwapTxResult = {
  signature: string;
  fill: OmnipairSwapFill;
  /** Sell was cut down so Dusk's end settlement price stays above zero. */
  capped?: boolean;
};

function bigintAbs(n: bigint): bigint {
  return n < BigInt(0) ? -n : n;
}

function buildFallbackOmnipairFill(
  side: OmnipairSwapSide,
  amountUi: number,
  snapshot: OmnipairPoolSnapshot,
  amountIn: bigint
): OmnipairSwapFill {
  const ts = new Date().toISOString();
  const dec = snapshot.projectTokenDecimals;
  const spot = snapshot.spotPriceSol;
  if (side === "buy") {
    const sol_amount_raw = amountIn.toString();
    const tokEst = BigInt(
      Math.floor((amountUi / spot) * 10 ** dec)
    );
    const token_amount_raw = tokEst.toString();
    const price_sol = priceSolFromRawDecimals(sol_amount_raw, token_amount_raw, dec);
    return { timestamp: ts, sol_amount_raw, token_amount_raw, price_sol };
  }
  const token_amount_raw = amountIn.toString();
  const solEst = BigInt(Math.floor(amountUi * spot * 1e9));
  const sol_amount_raw = solEst.toString();
  const price_sol = priceSolFromRawDecimals(sol_amount_raw, token_amount_raw, dec);
  return { timestamp: ts, sol_amount_raw, token_amount_raw, price_sol };
}

/**
 * Derive fill amounts from an already-fetched parsed swap tx (no extra RPC).
 */
export function omnipairSwapFillFromParsedTx(
  tx: {
    meta: {
      err: unknown;
      preTokenBalances?: ReadonlyArray<{
        mint?: string;
        owner?: string;
        uiTokenAmount?: { amount?: string; decimals?: number };
      }> | null;
      postTokenBalances?: ReadonlyArray<{
        mint?: string;
        owner?: string;
        uiTokenAmount?: { amount?: string; decimals?: number };
      }> | null;
    } | null;
    blockTime?: number | null;
  },
  owner: PublicKey,
  projectMint: PublicKey
): OmnipairSwapFill | null {
  if (!tx.meta || tx.meta.err) return null;
  const ownerB58 = owner.toBase58();
  const projB58 = projectMint.toBase58();
  const pre = tx.meta.preTokenBalances ?? [];
  const post = tx.meta.postTokenBalances ?? [];

  const bal = (rows: typeof pre) => {
    const m = new Map<string, string>();
    for (const b of rows) {
      if (!b?.mint || b.owner !== ownerB58) continue;
      m.set(b.mint, b.uiTokenAmount?.amount ?? "0");
    }
    return m;
  };
  const preM = bal(pre);
  const postM = bal(post);
  const mints = new Set([...preM.keys(), ...postM.keys()]);
  const projDec = readProjectDecimalsFromPostBalances(post, projB58);

  let solDelta = BigInt(0);
  let tokDelta = BigInt(0);
  for (const mint of mints) {
    const a0 = BigInt(preM.get(mint) ?? "0");
    const a1 = BigInt(postM.get(mint) ?? "0");
    const d = a1 - a0;
    if (mint === WSOL_MINT_B58) solDelta += d;
    else if (mint === projB58) tokDelta += d;
  }

  const solAbs = bigintAbs(solDelta);
  const tokAbs = bigintAbs(tokDelta);
  if (!(solAbs > BigInt(0) && tokAbs > BigInt(0))) return null;

  const blockTime = tx.blockTime;
  const timestamp =
    typeof blockTime === "number"
      ? new Date(blockTime * 1000).toISOString()
      : new Date().toISOString();
  const sol_amount_raw = solAbs.toString();
  const token_amount_raw = tokAbs.toString();
  return {
    timestamp,
    sol_amount_raw,
    token_amount_raw,
    price_sol: priceSolFromRawDecimals(
      sol_amount_raw,
      token_amount_raw,
      projDec
    ),
  };
}

/**
 * Read user's WSOL + project token ATA balance deltas from a confirmed swap tx.
 */
export async function fetchOmnipairSwapFillFromTx(
  connection: Connection,
  signature: string,
  owner: PublicKey,
  projectMint: PublicKey
): Promise<OmnipairSwapFill | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const tx = await connection.getParsedTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (tx) {
      const fill = omnipairSwapFillFromParsedTx(tx, owner, projectMint);
      if (fill) return fill;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

function readProjectDecimalsFromPostBalances(
  post: ReadonlyArray<{
    mint?: string;
    uiTokenAmount?: { decimals?: number };
  }>,
  projB58: string
): number {
  for (const b of post) {
    if (b?.mint === projB58 && typeof b.uiTokenAmount?.decimals === "number") {
      return b.uiTokenAmount.decimals;
    }
  }
  return 6;
}

async function buildOmnipairSwapFill(
  connection: Connection,
  signature: string,
  owner: PublicKey,
  projectMint: PublicKey,
  side: OmnipairSwapSide,
  amountUi: number,
  snapshot: OmnipairPoolSnapshot,
  amountIn: bigint
): Promise<OmnipairSwapFill> {
  // Prefer CPMM/spot fallback immediately so activity + charts update without
  // waiting on flaky getParsedTransaction (was hanging market-make / buy UI).
  const fallback = buildFallbackOmnipairFill(
    side,
    amountUi,
    snapshot,
    amountIn
  );
  // Best-effort chain parse with a hard timeout — never block the caller.
  const fromChain = await Promise.race([
    fetchOmnipairSwapFillFromTx(connection, signature, owner, projectMint),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 1200)),
  ]);
  const fill = fromChain ?? fallback;
  console.info("[omnipair:swap] fill for persist/chart", {
    signature,
    side,
    parsedFromTx: fromChain != null,
    price_sol: fill.price_sol,
  });
  return fill;
}

async function finalizeOmnipairSwapTx(
  connection: Connection,
  signature: string,
  owner: PublicKey,
  projectMint: PublicKey,
  side: OmnipairSwapSide,
  amountUi: number,
  snapshot: OmnipairPoolSnapshot,
  amountIn: bigint
): Promise<OmnipairSwapTxResult> {
  const fill = await buildOmnipairSwapFill(
    connection,
    signature,
    owner,
    projectMint,
    side,
    amountUi,
    snapshot,
    amountIn
  );
  return { signature, fill };
}

export type SendOmnipairSwapTxParams = {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  side: OmnipairSwapSide;
  /** Buy: SOL UI amount. Sell: project token UI amount. */
  amountUi: number;
  /** Sell: exact token atoms. Avoids float truncation on 9-decimal balances. */
  amountRaw?: string;
  slippagePercent: number;
  /**
   * Buy only: WSOL is already credited in this same tx (e.g. Omnipair borrow).
   * Skip wrapping more native SOL so Phantom does not show a second WSOL leg.
   */
  skipNativeWrap?: boolean;
  /**
   * Leave WSOL in the ATA (skip CloseAccount). Needed when a same-tx
   * AddCollateral will spend that WSOL as SOL collateral.
   */
  keepWsolAta?: boolean;
  /**
   * Reserve overrides for leg-2 of a same-tx bundled swap (after leg-1 already
   * moved pool reserves), so leg-2 minAmountOut doesn't hit SlippageExceeded.
   */
  overrideReserves?: { reserveSolRaw: bigint; reserveProjectRaw: bigint };
  /**
   * Override the token-out account (e.g. ephemeral project account for leverage
   * long so Phantom never touches the user's existing TESTRUN ATA).
   */
  userTokenOutAccount?: PublicKey;
  /** When true, do not idempotent-create the user's project ATA. */
  skipEnsureProjectAta?: boolean;
};

export type BuildOmnipairSwapIxsResult = {
  ixs: TransactionInstruction[];
  signers: Keypair[];
  amountIn: bigint;
  /** Slippage-floor minimum out (raw). Useful for bundling AddCollateral after buy. */
  minAmountOut: bigint;
  /**
   * Expected out after protocol fee (before slippage floor). Use for same-tx
   * AddCollateral sizing so Phantom nets to deposit-only instead of +token/−token.
   */
  expectedAmountOut: bigint;
  side: OmnipairSwapSide;
  projectMint: PublicKey;
  owner: PublicKey;
};

/**
 * Build swap instructions (no submit). Used to bundle leverage open/close into 1 signature.
 * Does not include compute-budget ix — caller should prepend one.
 */
export async function buildOmnipairSwapIxs(
  params: SendOmnipairSwapTxParams
): Promise<BuildOmnipairSwapIxsResult> {
  const {
    connection,
    wallet,
    snapshot,
    side,
    amountUi,
    slippagePercent,
    skipNativeWrap = false,
    keepWsolAta = false,
    overrideReserves,
    userTokenOutAccount: userTokenOutOverride,
    skipEnsureProjectAta = false,
  } = params;
  const owner = wallet.publicKey;
  if (!owner) throw new Error("Wallet not connected");

  if (!(amountUi > 0) || !Number.isFinite(amountUi)) {
    throw new Error("Enter a valid amount");
  }

  const slipBps = slipBpsFromPercent(slippagePercent);
  const spot = snapshot.spotPriceSol;
  if (!(spot > 0) || !Number.isFinite(spot)) {
    throw new Error("Pool spot price unavailable; refresh and try again");
  }

  const pairPk = snapshot.pair;
  const projectMint = snapshot.projectMint;
  const tokenInMint =
    side === "buy" ? NATIVE_MINT : projectMint;
  const tokenOutMint =
    side === "buy" ? projectMint : NATIVE_MINT;

  const projectTokenProgram = await mintOwnerProgram(connection, projectMint);

  const userWsolAta = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const userProjectAta = getAssociatedTokenAddressSync(
    projectMint,
    owner,
    false,
    projectTokenProgram
  );

  // Canonical WSOL ATA may be polluted with native SOL (system-owned, 0 data) —
  // createAssociatedTokenAccount cannot reclaim that address. Fall back to an
  // ephemeral Token account we can initialize + close in this same swap tx.
  const wsolAtaInfo = await connection.getAccountInfo(userWsolAta, "confirmed");
  const wsolAtaIsToken =
    !!wsolAtaInfo && wsolAtaInfo.owner.equals(TOKEN_PROGRAM_ID);
  const wsolAtaPolluted =
    !!wsolAtaInfo && !wsolAtaInfo.owner.equals(TOKEN_PROGRAM_ID);
  const tempWsolKp = wsolAtaPolluted ? Keypair.generate() : null;
  const userWsolAccount = tempWsolKp ? tempWsolKp.publicKey : userWsolAta;

  const userTokenIn = side === "buy" ? userWsolAccount : userProjectAta;
  const userTokenOut =
    userTokenOutOverride ??
    (side === "buy" ? userProjectAta : userWsolAccount);

  const program = getOmnipairProgram(connection, wallet);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pairAcct = await (program.account as any).pair.fetch(pairPk);
  const rateModel = pairAcct.rateModel as PublicKey;

  const [tokenInVault] = deriveOmnipairReserveVault(pairPk, tokenInMint);
  const [tokenOutVault] = deriveOmnipairReserveVault(pairPk, tokenOutMint);
  const [futarchyAuthority] = deriveOmnipairFutarchyAuthority();
  const eventAuthority = omnipairEventAuthorityPda();

  let amountIn: bigint;
  let minAmountOut: bigint;
  let expectedAmountOut = BigInt(0);

  // Platform overlay (30 bps) — buy: skim SOL before wrap; sell: skim WSOL after swap.
  // Skip native SOL fee skim when WSOL is pre-funded in-tx (borrow→buy); fee already taken on borrow.
  const platformFeeBuy =
    side === "buy" && !skipNativeWrap
      ? buildPlatformFeeTransferIx({ from: owner, solUi: amountUi })
      : null;
  const buyFeeLamports = platformFeeBuy?.feeLamports ?? BigInt(0);

  if (side === "buy") {
    const grossIn = BigInt(Math.floor(amountUi * 1e9));
    amountIn = grossIn > buyFeeLamports ? grossIn - buyFeeLamports : BigInt(0);
    if (amountIn <= BigInt(0)) throw new Error("SOL amount too small after platform fee");

    const freshBuy = await fetchOmnipairPoolSnapshot(
      connection,
      pairPk.toBase58(),
      projectMint.toBase58(),
      null
    );
    if (!freshBuy.ok) {
      const fail = freshBuy as Extract<FetchOmnipairPoolSnapshotResult, { ok: false }>;
      throw new Error(`Buy quote: could not refresh pool. ${fail.message}`);
    }
    const qBuy: OmnipairPoolSnapshot = (
      freshBuy as Extract<FetchOmnipairPoolSnapshotResult, { ok: true }>
    ).data;
    const rSolBuy =
      overrideReserves && overrideReserves.reserveSolRaw > BigInt(0)
        ? overrideReserves.reserveSolRaw
        : BigInt(qBuy.virtualReserveSolRaw ?? qBuy.reserveSolRaw);
    const rProjBuy =
      overrideReserves && overrideReserves.reserveProjectRaw > BigInt(0)
        ? overrideReserves.reserveProjectRaw
        : BigInt(qBuy.virtualReserveProjectRaw ?? qBuy.reserveProjectRaw);
    const swapFeeBps = BigInt(Math.min(5000, Math.max(0, qBuy.swapFeeBps ?? 30)));
    const dxAfterFee =
      (amountIn * (BigInt(10_000) - swapFeeBps)) / BigInt(10_000);
    const expectedOut = quoteBuyTokenOutCpmm(rSolBuy, rProjBuy, dxAfterFee);
    if (expectedOut <= BigInt(0)) {
      throw new Error("Expected token output too small (pool quote)");
    }
    expectedAmountOut = expectedOut;
    minAmountOut = applySlippageFloor(expectedOut, slipBps);
    if (minAmountOut <= BigInt(0)) throw new Error("Min output after slippage is zero");
    const linearTokens = BigInt(
      Math.floor((amountUi / Math.max(spot, 1e-18)) * 10 ** snapshot.projectTokenDecimals)
    );
    console.info("[omnipair:swap] BUY quote", {
      rawSolIn: amountIn.toString(),
      reserveSolRaw: qBuy.reserveSolRaw,
      reserveProjectRaw: qBuy.reserveProjectRaw,
      cpmmQuotedTokenOut: expectedOut.toString(),
      linearSpotEstimateTokens: linearTokens.toString(),
      slippagePercent,
      slippageBps: slipBps,
      minAmountOut: minAmountOut.toString(),
    });
  } else {
    amountIn =
      params.amountRaw && /^\d+$/.test(params.amountRaw)
        ? BigInt(params.amountRaw)
        : BigInt(Math.floor(amountUi * 10 ** snapshot.projectTokenDecimals));
    if (amountIn <= BigInt(0)) throw new Error("Token amount too small");

    const fresh = await fetchOmnipairPoolSnapshot(
      connection,
      pairPk.toBase58(),
      projectMint.toBase58(),
      null
    );
    if (!fresh.ok) {
      const fail = fresh as Extract<FetchOmnipairPoolSnapshotResult, { ok: false }>;
      throw new Error(`Sell quote: could not refresh pool. ${fail.message}`);
    }
    const q: OmnipairPoolSnapshot = (
      fresh as Extract<FetchOmnipairPoolSnapshotResult, { ok: true }>
    ).data;
    const rProj =
      overrideReserves && overrideReserves.reserveProjectRaw > BigInt(0)
        ? overrideReserves.reserveProjectRaw
        : BigInt(q.virtualReserveProjectRaw ?? q.reserveProjectRaw);
    const rSol =
      overrideReserves && overrideReserves.reserveSolRaw > BigInt(0)
        ? overrideReserves.reserveSolRaw
        : BigInt(q.virtualReserveSolRaw ?? q.reserveSolRaw);
    const swapFeeBps = BigInt(Math.min(5000, Math.max(0, q.swapFeeBps ?? 30)));
    const dxAfterFee =
      (amountIn * (BigInt(10_000) - swapFeeBps)) / BigInt(10_000);
    const expectedOut = quoteSellSolOutCpmm(rProj, rSol, dxAfterFee);
    if (expectedOut <= BigInt(0)) {
      throw new Error("Expected SOL output too small (pool quote)");
    }
    expectedAmountOut = expectedOut;
    minAmountOut = applySlippageFloor(expectedOut, slipBps);
    if (minAmountOut <= BigInt(0)) minAmountOut = BigInt(1);

    const linearLamports = BigInt(Math.floor(amountUi * spot * 1e9));
    console.info("[omnipair:swap] SELL quote", {
      rawTokenIn: amountIn.toString(),
      reserveProjectRaw: q.reserveProjectRaw,
      reserveSolRaw: q.reserveSolRaw,
      cpmmQuotedSolOutLamports: expectedOut.toString(),
      linearSpotEstimateLamports: linearLamports.toString(),
      slippagePercent: slippagePercent,
      slippageBps: slipBps,
      minAmountOutLamports: minAmountOut.toString(),
      staleSpotPriceSol: spot,
      freshMidSpotSol: q.spotPriceSol,
    });
  }

  console.info("[omnipair:swap] path", {
    side,
    pair: pairPk.toBase58(),
    token0: snapshot.token0.toBase58(),
    token1: snapshot.token1.toBase58(),
    tokenIn: tokenInMint.toBase58(),
    tokenOut: tokenOutMint.toBase58(),
    userTokenIn: userTokenIn.toBase58(),
    userTokenOut: userTokenOut.toBase58(),
    amountIn: amountIn.toString(),
    minAmountOut: minAmountOut.toString(),
    slippageBps: slipBps,
  });

  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU_SWAP }),
  ];
  const extraSigners: Keypair[] = [];

  if (platformFeeBuy) {
    ixs.push(platformFeeBuy.ix);
    console.info("[platform-fee] buy skim", {
      bps: PLATFORM_FEE_BPS,
      feeLamports: platformFeeBuy.feeLamports.toString(),
      netSwapLamports: amountIn.toString(),
    });
  }

  if (tempWsolKp) {
    console.warn(
      "[omnipair:swap] WSOL ATA is polluted (system-owned); using ephemeral WSOL account",
      { pollutedAta: userWsolAta.toBase58(), temp: tempWsolKp.publicKey.toBase58() }
    );
    const rent = await connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE);
    const wrapExtra = side === "buy" ? Number(amountIn) : 0;
    ixs.push(
      SystemProgram.createAccount({
        fromPubkey: owner,
        newAccountPubkey: tempWsolKp.publicKey,
        lamports: rent + wrapExtra,
        space: ACCOUNT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeAccount3Instruction(
        tempWsolKp.publicKey,
        NATIVE_MINT,
        owner,
        TOKEN_PROGRAM_ID
      )
    );
    extraSigners.push(tempWsolKp);
  } else if (!wsolAtaIsToken) {
    ixs.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        userWsolAta,
        owner,
        NATIVE_MINT,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
  }

  const needsProjectAta =
    !skipEnsureProjectAta &&
    (side === "sell" ||
      !userTokenOutOverride ||
      userTokenOut.equals(userProjectAta));
  if (needsProjectAta) {
    const projectAtaInfo = await connection.getAccountInfo(
      userProjectAta,
      "confirmed"
    );
    const projectAtaOk =
      !!projectAtaInfo && projectAtaInfo.owner.equals(projectTokenProgram);
    if (!projectAtaOk) {
      ixs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          owner,
          userProjectAta,
          owner,
          projectMint,
          projectTokenProgram,
          ASSOCIATED_TOKEN_PROGRAM_ID
        )
      );
    }
  }

  // Wrap native SOL → WSOL only when this tx itself must fund the ATA.
  // Bundled leverage long already borrows WSOL in a prior ix — do not wrap again
  // (Phantom would show -SOL / +Unknown WSOL even though borrow covers the swap).
  if (side === "buy" && !tempWsolKp && !skipNativeWrap) {
    let existing = BigInt(0);
    try {
      const b = await connection.getTokenAccountBalance(userWsolAccount, "confirmed");
      existing = BigInt(b.value.amount);
    } catch {
      existing = BigInt(0);
    }
    const need =
      amountIn > existing ? amountIn - existing : BigInt(0);
    if (need > BigInt(0)) {
      if (need > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("SOL wrap amount too large for this client");
      }
      ixs.push(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: userWsolAccount,
          lamports: Number(need),
        })
      );
    }
    ixs.push(createSyncNativeInstruction(userWsolAccount));
  }

  const swapIx = await program.methods
    .swap({
      amountIn: new BN(amountIn.toString()),
      minAmountOut: new BN(minAmountOut.toString()),
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .accounts({
      pair: pairPk,
      rateModel,
      futarchyAuthority,
      tokenInVault,
      tokenOutVault,
      userTokenInAccount: userTokenIn,
      userTokenOutAccount: userTokenOut,
      tokenInMint,
      tokenOutMint,
      user: owner,
      tokenProgram: TOKEN_PROGRAM_ID,
      token2022Program: TOKEN_2022_PROGRAM_ID,
      eventAuthority,
      program: OMNIPAIR_PROGRAM_ID,
    } as any)
    .instruction();

  ixs.push(swapIx);

  // Unwrap leftover WSOL → native SOL unless a later same-tx ix will spend it.
  if (!keepWsolAta && !tempWsolKp) {
    ixs.push(
      createCloseAccountInstruction(
        userWsolAccount,
        owner,
        owner,
        [],
        TOKEN_PROGRAM_ID
      )
    );
  }

  // Ephemeral WSOL → unwrap native SOL back to the wallet after the swap.
  if (!keepWsolAta && tempWsolKp) {
    ixs.push(
      createCloseAccountInstruction(
        tempWsolKp.publicKey,
        owner,
        owner,
        [],
        TOKEN_PROGRAM_ID
      )
    );
  }

  // Sell overlay: skim 30 bps of SOL proceeds → treasury as NATIVE SOL (never WSOL).
  // Runs after WSOL unwrap so proceeds are already native lamports in owner's wallet.
  if (side === "sell") {
    const treasury = platformFeeRecipient();
    const sellProceedsLamports =
      expectedAmountOut > BigInt(0)
        ? expectedAmountOut
        : BigInt(Math.floor(amountUi * spot * 1e9));
    let feeLamports =
      (sellProceedsLamports * BigInt(PLATFORM_FEE_BPS)) / BigInt(10_000);
    // Cap fee so a tiny fill can't exceed proceeds.
    const feeCap = minAmountOut / BigInt(2);
    if (feeLamports > feeCap) feeLamports = feeCap;
    if (treasury && feeLamports > BigInt(0) && !treasury.equals(owner)) {
      ixs.push(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: treasury,
          lamports: Number(feeLamports),
        })
      );
      console.info("[platform-fee] sell skim (native SOL)", {
        bps: PLATFORM_FEE_BPS,
        feeLamports: feeLamports.toString(),
        treasury: treasury.toBase58(),
      });
    }
  }

  // Drop the compute-budget ix — bundlers / sendOmnipairSwapTx add their own.
  const withoutCu = ixs.filter(
    ix => !ix.programId.equals(ComputeBudgetProgram.programId)
  );
  return {
    ixs: withoutCu,
    signers: extraSigners,
    amountIn,
    minAmountOut,
    expectedAmountOut:
      expectedAmountOut > BigInt(0) ? expectedAmountOut : minAmountOut,
    side,
    projectMint,
    owner,
  };
}

/**
 * Build and submit an Omnipair `swap` for this launchpad pool (WSOL ↔ project token).
 *
 * **Buy:** wraps SOL → WSOL ATA (`SystemProgram.transfer` + `syncNative`), swaps WSOL → token,
 * then closes the WSOL ATA so leftovers settle as native SOL.
 * **Sell:** swaps token → WSOL, then closes WSOL account so proceeds settle as native SOL.
 * Pass `skipNativeWrap` when a prior same-tx ix already funded WSOL (e.g. leverage borrow).
 */
export async function sendOmnipairSwapTx(
  params: SendOmnipairSwapTxParams
): Promise<OmnipairSwapTxResult> {
  const { resolveDuskProgramId } = await import("./duskProgramId");
  const duskProgramId = new PublicKey(resolveDuskProgramId());
  const duskDeployed = await params.connection.getAccountInfo(
    duskProgramId,
    "confirmed"
  );
  if (duskDeployed?.executable) {
    const { sendDuskSwapTx } = await import("./duskMarket");
    return sendDuskSwapTx(params);
  }

  const { connection, wallet, snapshot, side, amountUi } = params;
  const built = await buildOmnipairSwapIxs(params);
  const { ixs, signers, amountIn, projectMint, owner } = built;

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: owner,
    recentBlockhash: blockhash,
  });
  tx.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU_SWAP }),
    ...ixs
  );
  if (signers.length > 0) {
    tx.partialSign(...signers);
  }

  if (side === "sell") {
    console.info("[omnipair:swap] SELL: submit started (sign next)", {
      amountUi,
      pair: snapshot.pair.toBase58(),
      extraSigners: signers.length,
    });
  }

  const signed = await wallet.signTransaction(tx);
  const recoveredSignature = signatureFromSignedTransaction(signed);

  if (side === "sell") {
    console.info("[omnipair:swap] SELL: wallet signed", {
      signature: recoveredSignature,
    });
  }

  let submittedSignature: string;
  try {
    submittedSignature = await connection.sendRawTransaction(signed.serialize(), {
      skipPreflight: false,
      maxRetries: 3,
    });
  } catch (e: unknown) {
    if (
      recoveredSignature !== null &&
      isDuplicateOrAlreadyProcessedError(e)
    ) {
      const recoveredSig = recoveredSignature as string;
      console.warn("[omnipair:swap] duplicate/already-processed send path", {
        side,
        recoveredSignature: recoveredSig,
        error: errorTextDeep(e),
      });
      if (side === "sell") {
        console.warn(
          "[omnipair:swap] SELL: duplicate/already-processed. Polling chain",
          { recoveredSignature: recoveredSig }
        );
      }
      const landed = await pollSignatureLanded(connection, recoveredSig);
      console.info("[omnipair:swap] duplicate path poll result", {
        recoveredSignature: recoveredSig,
        landed: landed.ok,
      });
      if (landed.ok) {
        console.info("[omnipair:swap] tx treated as success (already on-chain)", {
          side,
          signature: recoveredSig,
        });
        if (side === "sell") {
          console.info(
            "[omnipair:swap] SELL: duplicate path. Final confirmation OK, finalizing",
            { signature: recoveredSig }
          );
        }
        return finalizeOmnipairSwapTx(
          connection,
          recoveredSig,
          owner,
          projectMint,
          side,
          amountUi,
          snapshot,
          amountIn
        );
      }
    }
    const sigFromErr = signatureFromSendErrorMessage(e);
    if (sigFromErr !== null && isDuplicateOrAlreadyProcessedError(e)) {
      const parsedSig = sigFromErr as string;
      console.warn("[omnipair:swap] duplicate path (signature parsed from error message)", {
        signature: parsedSig,
      });
      const landed = await pollSignatureLanded(connection, parsedSig);
      console.info("[omnipair:swap] duplicate path poll result (from error message)", {
        signature: parsedSig,
        landed: landed.ok,
      });
      if (landed.ok) {
        console.info("[omnipair:swap] tx treated as success", {
          side,
          signature: parsedSig,
        });
        if (side === "sell") {
          console.info(
            "[omnipair:swap] SELL: duplicate path (from error message) OK, finalizing",
            { signature: parsedSig }
          );
        }
        return finalizeOmnipairSwapTx(
          connection,
          parsedSig,
          owner,
          projectMint,
          side,
          amountUi,
          snapshot,
          amountIn
        );
      }
    }
    throw e;
  }

  console.info("[omnipair:swap] tx submitted", { side, signature: submittedSignature });
  if (side === "sell") {
    console.info("[omnipair:swap] SELL: awaiting confirmation (HTTP poll, no WS)", {
      signature: submittedSignature,
    });
  }

  await confirmTransactionPollingOnly(connection, submittedSignature);

  console.info("[omnipair:swap] tx confirmed", {
    side,
    signature: submittedSignature,
  });
  if (side === "sell") {
    console.info("[omnipair:swap] SELL: confirmation result OK (polled)", {
      signature: submittedSignature,
    });
  }
  return finalizeOmnipairSwapTx(
    connection,
    submittedSignature,
    owner,
    projectMint,
    side,
    amountUi,
    snapshot,
    amountIn
  );
}

/** Max SOL (UI) user can spend on a buy after buffer, given current lamports balance. */
export function omnipairMaxBuySolUi(solBalanceLamports: number): number {
  const spendable = Math.max(0, solBalanceLamports - BUY_SOL_BUFFER_LAMPORTS);
  return spendable / 1e9;
}
