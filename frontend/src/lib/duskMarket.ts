/**
 * Omnipair V2 (Dusk) client.
 *
 * Graduation does not CPI the old GAMM. The launchpad releases reserves,
 * this module opens a Dusk market with the SDK, seeds it, then links the address.
 */
import { AnchorProvider, BN } from "@coral-xyz/anchor";
import { ComputeBudgetProgram } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  createBurnInstruction,
  createCloseAccountInstruction,
  createTransferCheckedWithTransferHookInstruction,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_SLOT_HASHES_PUBKEY,
  Transaction,
  VersionedTransaction,
  TransactionInstruction,
  type BlockhashWithExpiryBlockHeight,
} from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import {
  Dusk,
  createHookedLpMintWithSeedInstructions,
  defaultMarketLaunchConfig,
  deriveBorrowPositionAddress,
  deriveLeveragePositionAddress,
  deriveMarketAddress,
  deriveMarketReserveVaultAddress,
  grindMarketLpMintSeeds,
  oraclePolicy,
  deriveYieldAccountAddress,
  lpMintRent,
  marketCreationLookupTablePlan,
  marketCreationV0Transaction,
} from "@omnipair/dusk-sdk";
import {
  getPlatformPDA,
  getProgram,
  getReadOnlyProgram,
  getSolVaultPDA,
  getTokenStatePDA,
} from "./program";
import type { OmnipairPoolSnapshot } from "./omnipairPoolState";
import { OMNIPAIR_SWAP_FEE_BPS } from "@/types";
import { resolveDuskProgramId } from "./duskProgramId";
import { buildPlatformFeeTransferIx } from "./platformFee";
import {
  isInvalidSettlementPrice,
  maxDuskSellRaw,
} from "./duskSellLimit";

export { maxDuskSellRaw } from "./duskSellLimit";

/**
 * Solana incinerator — dead address used to permanently lock srLP.
 * We transfer claimable bootstrap srLP here instead of calling Omnipair
 * remove_liquidity / withdraw, which would pull liquidity out of the market.
 */
export const SRLP_INCINERATOR = new PublicKey(
  "1nc1nerator11111111111111111111111111111111"
);

export const DUSK_PROGRAM_ID_STR = resolveDuskProgramId();
// Keep SDK helpers (derive*) on the same id when env is set at process start.
if (!process.env.DUSK_PROGRAM_ID) {
  process.env.DUSK_PROGRAM_ID = DUSK_PROGRAM_ID_STR;
}

const INDEXER =
  process.env.NEXT_PUBLIC_DUSK_INDEXER_URL ||
  "https://api.indexer.omnipair.fi/api/v1";

/** Launchpad historically minted 6-dec tokens; Dusk+WSOL needs matching 9-dec. */
const TOKEN_DECIMALS_FALLBACK = 9;

function duskFor(connection: Connection, wallet: AnchorWallet) {
  const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
  return new Dusk({
    provider,
    programId: new PublicKey(DUSK_PROGRAM_ID_STR),
    indexerBaseUrl: INDEXER,
  });
}

export type OwnerDuskLeverageRow = {
  positionId: string;
  direction: "long" | "short";
  /**
   * Effective leverage = (margin + debt) / margin.
   * Not `multiplierBps` — that stays at the open multiple after add-margin.
   */
  leverage: number;
  /** On-chain open multiple. This is the number the slider submitted. */
  multiplier: number;
  /** Posted margin in debt-asset units (SOL long / TOKEN short). */
  marginUi: number;
  debtRaw: string;
  collateralRaw: string;
};

/** Live leverage PDAs for this wallet on one Dusk market. */
export async function fetchOwnerDuskLeveragePositions(params: {
  connection: Connection;
  owner: PublicKey;
  snapshot: OmnipairPoolSnapshot;
}): Promise<{ open: OwnerDuskLeverageRow[]; seizedPositionIds: string[] }> {
  const { connection, owner, snapshot } = params;
  const dusk = duskFor(connection, readOnlyWallet(connection));
  const market = await dusk.get.market(snapshot.pair);
  const baseMint = asPubkey(market.baseSide.assetMint);
  const projectIsBase = baseMint.equals(snapshot.projectMint);
  const indexQuote = BigInt(
    (market.debt as { quoteBorrowIndexNad?: { toString(): string } })
      .quoteBorrowIndexNad?.toString?.() ?? "1000000000"
  );
  const indexBase = BigInt(
    (market.debt as { baseBorrowIndexNad?: { toString(): string } })
      .baseBorrowIndexNad?.toString?.() ?? "1000000000"
  );
  // Owner is the first field (offset 8) and market is the next pubkey (offset 40).
  // A full program scan waits on every leverage account on Dusk.
  const all = await dusk.program.account.leveragePosition.all([
    { memcmp: { offset: 8, bytes: owner.toBase58() } },
    { memcmp: { offset: 40, bytes: snapshot.pair.toBase58() } },
  ]);
  const rows: OwnerDuskLeverageRow[] = [];
  const seizedPositionIds: string[] = [];
  for (const p of all) {
    const acct = p.account as {
      owner?: PublicKey;
      market?: PublicKey;
      positionId?: PublicKey;
      debtAsset?: number;
      multiplierBps?: { toString(): string };
      debtShares?: { toString(): string };
      debtPrincipal?: { toString(): string };
      collateralAmount?: { toString(): string };
      marginAmount?: { toString(): string };
    };
    if (!acct.owner?.equals?.(owner) || !acct.market?.equals?.(snapshot.pair)) {
      continue;
    }
    if (!acct.positionId) continue;
    const debtIsQuote = Number(acct.debtAsset ?? 0) === 1;
    const direction: "long" | "short" =
      debtIsQuote === projectIsBase ? "long" : "short";
    const multBps = Number(acct.multiplierBps?.toString?.() ?? "10000");
    const shares = BigInt(acct.debtShares?.toString?.() ?? "0");
    const principal = BigInt(acct.debtPrincipal?.toString?.() ?? "0");
    const index = debtIsQuote ? indexQuote : indexBase;
    const debtRaw =
      shares > BigInt(0) ? (shares * index) / BigInt(1_000_000_000) : principal;
    const collRaw = BigInt(acct.collateralAmount?.toString?.() ?? "0");
    const marginRaw = BigInt(acct.marginAmount?.toString?.() ?? "0");
    if (debtRaw === BigInt(0) && collRaw === BigInt(0)) {
      seizedPositionIds.push(acct.positionId.toBase58());
      continue;
    }
    // Margin and debt share the debt-asset mint (SOL long / TOKEN short).
    const debtDec = debtIsQuote ? 9 : snapshot.projectTokenDecimals || 9;
    const debtUi = Number(debtRaw) / 10 ** debtDec;
    const openMult = multBps > 0 ? multBps / 10_000 : 1;
    const chainMarginUi =
      marginRaw > BigInt(0) ? Number(marginRaw) / 10 ** debtDec : 0;
    // Fallback only when marginAmount is missing on older account shapes.
    const impliedMarginUi =
      openMult > 1.001 && debtUi > 0 ? debtUi / (openMult - 1) : 0;
    const marginUi = Math.max(chainMarginUi, impliedMarginUi);
    const leverage =
      marginUi > 0
        ? Math.max(1, (marginUi + Math.max(0, debtUi)) / marginUi)
        : openMult;
    rows.push({
      positionId: acct.positionId.toBase58(),
      direction,
      leverage,
      multiplier: Math.round(openMult * 10) / 10,
      marginUi,
      debtRaw: debtRaw.toString(),
      collateralRaw: collRaw.toString(),
    });
  }
  return { open: rows, seizedPositionIds };
}

function readOnlyWallet(connection: Connection): AnchorWallet {
  return {
    publicKey: PublicKey.default,
    signTransaction: async <T,>(tx: T) => tx,
    signAllTransactions: async <T,>(txs: T[]) => txs,
  } as AnchorWallet;
}

/** 0.30% SOL overlay to the platform treasury. Null when unset or dust. */
function overlayFeeIx(from: PublicKey, solUi: number): TransactionInstruction | null {
  if (!(solUi > 0) || !Number.isFinite(solUi)) return null;
  return buildPlatformFeeTransferIx({ from, solUi })?.ix ?? null;
}

const CU_LIMIT_TAG = 2;
const CU_PRICE_TAG = 3;
/** Default priority fee. Opens/swaps that already set a CU limit used to
 * skip this entirely, so mainnet leaders dropped them until block height. */
const DEFAULT_CU_PRICE_MICRO = 500_000;

function hasComputeBudgetTag(
  instructions: TransactionInstruction[],
  tag: number
): boolean {
  return instructions.some(
    (ix) =>
      ix.programId.equals(ComputeBudgetProgram.programId) &&
      ix.data.length > 0 &&
      ix.data[0] === tag
  );
}

type SendLegacyOptions = {
  /**
   * "sent" returns as soon as the wallet has signed and the cluster has
   * accepted the bytes. Landing continues in the background.
   */
  settle?: "sent" | "confirmed";
  blockhash?: BlockhashWithExpiryBlockHeight;
  /** Skip the RPC preflight. Use after this process already simulated. */
  skipPreflight?: boolean;
};

function keepLanded(params: {
  connection: Connection;
  raw: Buffer | Uint8Array;
  signature: string;
  lastValidBlockHeight: number;
}) {
  const { connection, raw, signature, lastValidBlockHeight } = params;
  void (async () => {
    const { pollSignatureUntilConfirmed } = await import("./txConfirmPoll");
    const started = Date.now();
    while (Date.now() - started < 40_000) {
      try {
        await pollSignatureUntilConfirmed(connection, signature, {
          timeoutMs: 4_000,
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/failed on-chain/i.test(message)) {
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("tales:tx-failed", {
                detail: { signature, message },
              })
            );
          }
          return;
        }
        try {
          const height = await connection.getBlockHeight("processed");
          if (height > lastValidBlockHeight) {
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("tales:tx-failed", {
                  detail: {
                    signature,
                    message:
                      "Network was busy and the transaction expired before it landed. Try again.",
                  },
                })
              );
            }
            return;
          }
        } catch {
          /* height lookup can fail while the tx is still in flight */
        }
        try {
          await connection.sendRawTransaction(raw, {
            skipPreflight: true,
            maxRetries: 0,
          });
        } catch {
          /* duplicate / already processed — keep polling */
        }
      }
    }
  })();
}

/**
 * Preflight errors from this RPC omit program logs, so "invalid instruction
 * data" hides the real line ("N is not a recent slot"). Attach them.
 */
async function annotateSimulationError(
  connection: Connection,
  raw: Uint8Array,
  error: unknown
): Promise<Error> {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /Program log:/i.test(message) ||
    !/Simulation failed|invalid instruction data/i.test(message)
  ) {
    return error instanceof Error ? error : new Error(message);
  }
  try {
    const res = await fetch(connection.rpcEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "simulateTransaction",
        params: [
          Buffer.from(raw).toString("base64"),
          { encoding: "base64", sigVerify: false, commitment: "processed" },
        ],
      }),
    });
    const json = (await res.json()) as {
      result?: { value?: { logs?: string[] | null } };
    };
    const logs = json.result?.value?.logs ?? [];
    if (logs.length > 0) return new Error(`${message}\n${logs.join("\n")}`);
  } catch {
    /* keep the original simulation error */
  }
  return error instanceof Error ? error : new Error(message);
}

/** Newest first. Skipped slots are absent; the lookup-table program rejects them. */
async function recentProducedSlots(connection: Connection): Promise<number[]> {
  const info = await connection.getAccountInfo(
    SYSVAR_SLOT_HASHES_PUBKEY,
    "confirmed"
  );
  if (!info || info.data.length < 8) return [];
  const data = Buffer.from(info.data);
  const count = Number(data.readBigUInt64LE(0));
  if (!Number.isInteger(count) || count <= 0 || count > 512) return [];
  const slots: number[] = [];
  for (let i = 0; i < count; i++) {
    const offset = 8 + i * 40;
    if (offset + 8 > data.length) break;
    const slot = Number(data.readBigUInt64LE(offset));
    if (slot > 0) slots.push(slot);
  }
  return slots;
}

function lookupTableSlotCandidates(produced: number[], tip: number): number[] {
  const fromSysvar = [2, 8, 24, 64, 128]
    .map((index) => produced[index])
    .filter((slot): slot is number => typeof slot === "number" && slot > 0);
  if (fromSysvar.length > 0) return [...new Set(fromSysvar)];
  return [1, 2, 4, 8, 16, 32, 64, 128].map((back) => Math.max(0, tip - back));
}

async function sendLegacy(
  connection: Connection,
  wallet: AnchorWallet,
  instructions: TransactionInstruction[],
  extra: Keypair[] = [],
  computeUnits = 400_000,
  options?: SendLegacyOptions
): Promise<string> {
  const { pollSignatureUntilConfirmed, latestBlockhash } = await import(
    "./txConfirmPoll"
  );

  const prefixed: TransactionInstruction[] = [];
  if (!hasComputeBudgetTag(instructions, CU_PRICE_TAG)) {
    prefixed.push(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: DEFAULT_CU_PRICE_MICRO,
      })
    );
  }
  if (!hasComputeBudgetTag(instructions, CU_LIMIT_TAG)) {
    prefixed.push(
      ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits })
    );
  }

  let { blockhash, lastValidBlockHeight } =
    options?.blockhash ?? (await latestBlockhash(connection));
  const tx = new Transaction({
    feePayer: wallet.publicKey,
    blockhash,
    lastValidBlockHeight,
  });
  tx.add(...prefixed, ...instructions);
  for (const kp of extra) tx.partialSign(kp);
  const signed = await wallet.signTransaction(tx);
  let raw = signed.serialize();
  const skipPreflight = options?.skipPreflight === true;
  let signature: string;
  try {
    signature = await connection.sendRawTransaction(raw, {
      skipPreflight,
      maxRetries: skipPreflight ? 2 : 0,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // `processed` blockhashes are sometimes ahead of a confirmed preflight.
    if (/blockhash not found/i.test(message)) {
      const fresh = await connection.getLatestBlockhash("confirmed");
      blockhash = fresh.blockhash;
      lastValidBlockHeight = fresh.lastValidBlockHeight;
      tx.recentBlockhash = blockhash;
      tx.lastValidBlockHeight = lastValidBlockHeight;
      for (const kp of extra) tx.partialSign(kp);
      const resigned = await wallet.signTransaction(tx);
      raw = resigned.serialize();
      try {
        signature = await connection.sendRawTransaction(raw, {
          skipPreflight,
          maxRetries: skipPreflight ? 2 : 0,
        });
      } catch (retryError) {
        throw await annotateSimulationError(connection, raw, retryError);
      }
    } else {
      throw await annotateSimulationError(connection, raw, error);
    }
  }

  if (options?.settle === "sent") {
    keepLanded({ connection, raw, signature, lastValidBlockHeight });
    return signature;
  }

  // Keep the same signed bytes in flight until the hash expires. Waiting on a
  // websocket confirm is what surfaced "block height exceeded" on longs.
  const started = Date.now();
  while (true) {
    try {
      await pollSignatureUntilConfirmed(connection, signature, {
        timeoutMs: 8_000,
      });
      return signature;
    } catch (err) {
      const height = await connection.getBlockHeight("processed");
      if (height > lastValidBlockHeight) {
        try {
          await pollSignatureUntilConfirmed(connection, signature, {
            timeoutMs: 4_000,
          });
          return signature;
        } catch {
          /* status really is missing — the blockhash is gone */
        }
        throw new Error(
          "Network was busy and the transaction expired before it landed. Try again."
        );
      }
      if (Date.now() - started > 45_000) throw err;
      try {
        await connection.sendRawTransaction(raw, {
          skipPreflight: true,
          maxRetries: 0,
        });
      } catch {
        /* duplicate / already processed is fine — keep polling */
      }
    }
  }
}

async function sendVersioned(
  connection: Connection,
  wallet: AnchorWallet,
  tx: VersionedTransaction
): Promise<string> {
  const signed = await wallet.signTransaction(tx as unknown as Transaction);
  const raw = (signed as unknown as VersionedTransaction).serialize();
  let signature: string;
  try {
    signature = await connection.sendRawTransaction(raw, { maxRetries: 3 });
  } catch (error) {
    throw await annotateSimulationError(connection, raw, error);
  }
  const { pollSignatureUntilConfirmed } = await import("./txConfirmPoll");
  await pollSignatureUntilConfirmed(connection, signature, { timeoutMs: 60_000 });
  return signature;
}

/** Unwrap any remaining WSOL ATA balance → native SOL. Never leave wrapped SOL. */
export async function unwrapWsolAta(params: {
  connection: Connection;
  wallet: AnchorWallet;
}): Promise<string | null> {
  const { connection, wallet } = params;
  const owner = wallet.publicKey;
  const ata = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const info = await connection.getAccountInfo(ata, "confirmed");
  if (!info) return null;
  return sendLegacy(connection, wallet, [
    createCloseAccountInstruction(ata, owner, owner, [], TOKEN_PROGRAM_ID),
  ]);
}

/**
 * Archive drained income books so leverage/borrow can issue new receivables.
 * Without this, Dusk throws IncomeEpochNeedsRollover (6139 / 0x17fb).
 */
export async function ensureDuskIncomeEpochsRolled(params: {
  connection: Connection;
  wallet: AnchorWallet;
  market: PublicKey;
}): Promise<string[]> {
  const { connection, wallet, market } = params;
  const sigs: string[] = [];
  // Layout 19 has no separate income-book roll. The market account settles
  // income inside the trade instructions.
  void connection;
  void wallet;
  void market;
  return sigs;
}

function asPubkey(value: unknown): PublicKey {
  if (value instanceof PublicKey) return value;
  if (value && typeof value === "object" && "toBase58" in value) {
    return new PublicKey((value as { toBase58: () => string }).toBase58());
  }
  return new PublicKey(String(value));
}

function bn(value: { toString(): string } | bigint | number): bigint {
  return BigInt(value.toString());
}

/** Dusk NAD prices are the program's 9-decimal marginal quote. */
function priceFromNad(nad: { toString(): string } | null | undefined): number | null {
  if (!nad) return null;
  try {
    const raw = BigInt(nad.toString());
    if (raw <= BigInt(0)) return null;
    const scale = BigInt(1_000_000_000);
    const price = Number(raw / scale) + Number(raw % scale) / 1e9;
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/** Quote per base, in Dusk's 9-decimal NAD units, from the bonding curve's terminal reserves. */
function terminalPriceNad(virtualSol: bigint, virtualToken: bigint, baseDecimals: number): bigint {
  if (virtualToken <= BigInt(0)) throw new Error("Bonding curve has no token reserve");
  return (virtualSol * BigInt(10) ** BigInt(baseDecimals)) / virtualToken;
}

export async function fetchDuskPoolSnapshot(
  connection: Connection,
  marketAddress: string,
  projectMintAddress: string,
  walletPubkey: PublicKey | null
): Promise<{ ok: true; data: OmnipairPoolSnapshot } | { ok: false; message: string }> {
  let marketPk: PublicKey;
  let projectPk: PublicKey;
  try {
    marketPk = new PublicKey(marketAddress);
    projectPk = new PublicKey(projectMintAddress);
  } catch {
    return { ok: false, message: "Invalid market or mint address" };
  }

  try {
    const dusk = duskFor(connection, readOnlyWallet(connection));
    const market = await dusk.get.market(marketPk);
    const baseMint = asPubkey(market.baseSide.assetMint);
    const quoteMint = asPubkey(market.quoteSide.assetMint);
    const baseVault = asPubkey(market.baseSide.reserveVault);
    const quoteVault = asPubkey(market.quoteSide.reserveVault);
    const srlpMint = asPubkey(market.srlpMint);

    const projectIsBase = baseMint.equals(projectPk);
    const projectIsQuote = quoteMint.equals(projectPk);
    if (!projectIsBase && !projectIsQuote) {
      return { ok: false, message: "Market does not include this token" };
    }
    const solMint = projectIsBase ? quoteMint : baseMint;
    if (!solMint.equals(NATIVE_MINT)) {
      return { ok: false, message: "Market is not quoted in SOL" };
    }

    const [baseBal, quoteBal, lpSupply] = await Promise.all([
      connection.getTokenAccountBalance(baseVault, "processed"),
      connection.getTokenAccountBalance(quoteVault, "processed"),
      connection.getTokenSupply(srlpMint, "processed"),
    ]);

    const reserveProjectRaw = projectIsBase ? baseBal.value.amount : quoteBal.value.amount;
    const reserveSolRaw = projectIsBase ? quoteBal.value.amount : baseBal.value.amount;
    const projectDecimals = projectIsBase ? baseBal.value.decimals : quoteBal.value.decimals;
    const solUi = Number(reserveSolRaw) / 10 ** 9;
    const tokenUi = Number(reserveProjectRaw) / 10 ** projectDecimals;
    const reserveSpot = tokenUi > 0 ? solUi / tokenUi : 0;
    // Marginal spot is the tradable price. Leverage admission marks collateral
    // at the risk EMA, which can sit well below that spot on a thin pool.
    let markSol: number | null = null;
    let emaSol: number | null = null;
    try {
      const preview = await dusk.get.previewMarket(marketPk, {
        feePayer: new PublicKey("8tF4uYMBXqGhCUGRZL3AmPqRzbX8JJ1TpYnY3uJKN4kt"),
      });
      const marginal = priceFromNad(
        projectIsBase ? preview.base.spotPriceNad : preview.quote.spotPriceNad
      );
      const ema = priceFromNad(
        projectIsBase ? preview.base.priceEmaNad : preview.quote.priceEmaNad
      );
      markSol = projectIsBase ? marginal : marginal ? 1 / marginal : null;
      emaSol = projectIsBase ? ema : ema ? 1 / ema : null;
    } catch (error) {
      console.warn("[dusk] mark preview", error);
    }
    const spotPriceSol = markSol ?? reserveSpot;
    const cfg = market.config as {
      swapFeeBps?: number;
      settlementDivergenceBps?: number;
    };

    let walletLpBalanceRaw = "0";
    if (walletPubkey) {
      const ata = getAssociatedTokenAddressSync(
        srlpMint,
        walletPubkey,
        false,
        TOKEN_2022_PROGRAM_ID
      );
      const bal = await connection.getTokenAccountBalance(ata, "confirmed").catch(() => null);
      walletLpBalanceRaw = bal?.value.amount ?? "0";
    }

    const token0 = baseMint;
    const token1 = quoteMint;
    const baseCash = bn(market.baseSide.reserves.cashReserve ?? 0);
    const quoteCash = bn(market.quoteSide.reserves.cashReserve ?? 0);
    const baseLive = bn(market.baseSide.reserves.liveReserve ?? 0);
    const quoteLive = bn(market.quoteSide.reserves.liveReserve ?? 0);
    // Utilization counts public (fixed*) + isolated leverage debt (docs).
    // Public-only health for new borrows uses fixed* — expose both.
    const fixedBase = bn(market.debt?.fixedBasePrincipal ?? 0);
    const fixedQuote = bn(market.debt?.fixedQuotePrincipal ?? 0);
    const isolBase = bn(market.debt?.isolatedBasePrincipal ?? 0);
    const isolQuote = bn(market.debt?.isolatedQuotePrincipal ?? 0);
    const levBaseColl = bn(market.debt?.leverageBaseCollateral ?? 0);
    const levQuoteColl = bn(market.debt?.leverageQuoteCollateral ?? 0);
    const cashProjectRaw = projectIsBase ? baseCash : quoteCash;
    const cashSolRaw = projectIsBase ? quoteCash : baseCash;
    const virtProjectRaw = projectIsBase
      ? baseLive > BigInt(0)
        ? baseLive
        : BigInt(reserveProjectRaw)
      : quoteLive > BigInt(0)
        ? quoteLive
        : BigInt(reserveProjectRaw);
    const virtSolRaw = projectIsBase
      ? quoteLive > BigInt(0)
        ? quoteLive
        : BigInt(reserveSolRaw)
      : baseLive > BigInt(0)
        ? baseLive
        : BigInt(reserveSolRaw);
    const publicDebtProjectRaw = projectIsBase ? fixedBase : fixedQuote;
    const publicDebtSolRaw = projectIsBase ? fixedQuote : fixedBase;
    const isolDebtProjectRaw = projectIsBase ? isolBase : isolQuote;
    const isolDebtSolRaw = projectIsBase ? isolQuote : isolBase;
    const debtProjectRaw = publicDebtProjectRaw + isolDebtProjectRaw;
    const debtSolRaw = publicDebtSolRaw + isolDebtSolRaw;
    const utilSol =
      virtSolRaw > BigInt(0) ? Number(debtSolRaw) / Number(virtSolRaw) : 0;
    const utilProj =
      virtProjectRaw > BigInt(0)
        ? Number(debtProjectRaw) / Number(virtProjectRaw)
        : 0;
    // Crowding book E in SOL-notional (docs). Quote coll is already SOL atoms;
    // base coll is project atoms → convert via spot.
    const levQuoteSol = Number(levQuoteColl) / 1e9;
    const levBaseTok = Number(levBaseColl) / 10 ** projectDecimals;
    const levBaseSol = levBaseTok * spotPriceSol;
    return {
      ok: true,
      data: {
        pair: marketPk,
        token0,
        token1,
        lpMint: srlpMint,
        projectMint: projectPk,
        projectSide: projectIsBase ? 0 : 1,
        vaultProject: projectIsBase ? baseVault : quoteVault,
        vaultSol: projectIsBase ? quoteVault : baseVault,
        reserveProjectRaw,
        reserveSolRaw,
        projectTokenDecimals: projectDecimals,
        solDecimals: 9,
        pairReserve0: BigInt(baseBal.value.amount),
        pairReserve1: BigInt(quoteBal.value.amount),
        lpMintSupplyRaw: lpSupply.value.amount,
        lpDecimals: lpSupply.value.decimals,
        walletLpBalanceRaw,
        spotPriceSol,
        emaPriceSol: emaSol ?? undefined,
        settlementDivergenceBps: Number(cfg.settlementDivergenceBps ?? 0),
        swapFeeBps: Number(cfg.swapFeeBps ?? 30),
        vaultPriceSol: reserveSpot,
        token0Decimals: baseBal.value.decimals,
        token1Decimals: quoteBal.value.decimals,
        virtualReserveProjectRaw: virtProjectRaw.toString(),
        virtualReserveSolRaw: virtSolRaw.toString(),
        cashReserveProjectRaw: cashProjectRaw.toString(),
        cashReserveSolRaw: cashSolRaw.toString(),
        totalDebtProjectRaw: debtProjectRaw.toString(),
        totalDebtSolRaw: debtSolRaw.toString(),
        /** Public-borrow debt only (excludes isolated leverage) — market health gate. */
        publicDebtProjectRaw: publicDebtProjectRaw.toString(),
        publicDebtSolRaw: publicDebtSolRaw.toString(),
        utilizationSol: Math.min(1, Math.max(0, utilSol)),
        utilizationProject: Math.min(1, Math.max(0, utilProj)),
        leverageQuoteCollateralSol: levQuoteSol,
        leverageBaseCollateralSol: levBaseSol,
        protocol: "dusk",
      },
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Could not read the Dusk market",
    };
  }
}

export async function sendDuskSwapTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  side: "buy" | "sell";
  amountUi: number;
  /** Sell: exact token atoms. Used instead of `amountUi` when set. */
  amountRaw?: string;
  slippagePercent: number;
}): Promise<{
  signature: string;
  fill: { timestamp: string; sol_amount_raw: string; token_amount_raw: string; price_sol: number };
  /** Sell was cut down so Dusk's end settlement price stays above zero. */
  capped?: boolean;
}> {
  const { connection, wallet, snapshot, side, amountUi, amountRaw, slippagePercent } = params;
  const owner = wallet.publicKey;
  if (!(amountUi > 0)) throw new Error("Enter a valid amount");
  const dusk = duskFor(connection, wallet);
  const projectMint = snapshot.projectMint;
  const assetIn = side === "buy" ? NATIVE_MINT : projectMint;
  const assetOut = side === "buy" ? projectMint : NATIVE_MINT;
  const dec = snapshot.projectTokenDecimals || 9;
  let amountIn =
    side === "buy"
      ? BigInt(Math.floor(amountUi * 1e9))
      : amountRaw && /^\d+$/.test(amountRaw)
        ? BigInt(amountRaw)
        : BigInt(Math.floor(amountUi * 10 ** dec));
  let capped = false;
  if (side === "sell" && amountIn > BigInt(0)) {
    const userTokPeek = getAssociatedTokenAddressSync(
      projectMint,
      owner,
      false,
      TOKEN_PROGRAM_ID
    );
    try {
      const bal = BigInt(
        (await connection.getTokenAccountBalance(userTokPeek)).value.amount
      );
      if (bal > BigInt(0) && amountIn > bal) amountIn = bal;
    } catch {
      /* ignore */
    }
    const poolMax = maxDuskSellRaw(snapshot);
    if (poolMax > BigInt(0) && amountIn > poolMax) {
      console.info("[dusk] sell capped to pool settlement limit", {
        requested: amountIn.toString(),
        cappedTo: poolMax.toString(),
      });
      amountIn = poolMax;
      capped = true;
    }
  }
  let buyFeeIx: TransactionInstruction | null = null;
  if (side === "buy") {
    const buyFee = buildPlatformFeeTransferIx({ from: owner, solUi: amountUi });
    const feeLamports = buyFee?.feeLamports ?? BigInt(0);
    if (feeLamports > BigInt(0)) {
      if (amountIn <= feeLamports) throw new Error("SOL amount too small after platform fee");
      amountIn -= feeLamports;
      buyFeeIx = buyFee?.ix ?? null;
    }
  }
  if (amountIn <= BigInt(0)) throw new Error("Amount too small");

  let quote;
  try {
    quote = await dusk.get.previewSwap({
      market: snapshot.pair,
      assetInMint: assetIn,
      assetOutMint: assetOut,
      exactAssetIn: new BN(amountIn.toString()),
    });
  } catch (err) {
    if (!isInvalidSettlementPrice(err)) throw err;
    // Thin book: walk the size down until Dusk's end price stays above zero.
    let lo = BigInt(1);
    let hi = amountIn - BigInt(1);
    let best = BigInt(0);
    let bestQuote: typeof quote | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) / BigInt(2);
      try {
        const q = await dusk.get.previewSwap({
          market: snapshot.pair,
          assetInMint: assetIn,
          assetOutMint: assetOut,
          exactAssetIn: new BN(mid.toString()),
        });
        best = mid;
        bestQuote = q;
        lo = mid + BigInt(1);
      } catch (inner) {
        if (!isInvalidSettlementPrice(inner)) throw inner;
        hi = mid - BigInt(1);
      }
    }
    if (!bestQuote || best <= BigInt(0)) {
      throw new Error(
        "This trade pushes the pool price through zero. Try a smaller amount."
      );
    }
    console.info("[dusk] swap binary-capped after InvalidSettlementPrice", {
      requested: amountIn.toString(),
      cappedTo: best.toString(),
    });
    amountIn = best;
    quote = bestQuote;
    capped = true;
  }
  const netOut = bn(quote.netAmountOut);
  const slipBps = BigInt(Math.min(5000, Math.max(1, Math.round(slippagePercent * 100))));
  const minOut = (netOut * (BigInt(10000) - slipBps)) / BigInt(10000);
  if (minOut <= BigInt(0)) throw new Error("Quoted output is too small");

  const userWsol = getAssociatedTokenAddressSync(NATIVE_MINT, owner, false, TOKEN_PROGRAM_ID);
  const userToken = getAssociatedTokenAddressSync(projectMint, owner, false, TOKEN_PROGRAM_ID);
  const setup: TransactionInstruction[] = [];
  const cleanup: TransactionInstruction[] = [];

  // Unwrap any leftover WSOL first so Phantom doesn't show "Unknown" / wrapped SOL.
  const wsolInfo = await connection.getAccountInfo(userWsol);
  if (wsolInfo) {
    setup.push(
      createCloseAccountInstruction(userWsol, owner, owner, [], TOKEN_PROGRAM_ID)
    );
  }
  setup.push(
    createAssociatedTokenAccountIdempotentInstruction(
      owner,
      userWsol,
      owner,
      NATIVE_MINT,
      TOKEN_PROGRAM_ID
    )
  );
  if (!(await connection.getAccountInfo(userToken))) {
    setup.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        userToken,
        owner,
        projectMint,
        TOKEN_PROGRAM_ID
      )
    );
  }
  if (side === "buy") {
    if (buyFeeIx) setup.push(buyFeeIx);
    setup.push(
      SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: userWsol,
        lamports: Number(amountIn),
      })
    );
    setup.push(createSyncNativeInstruction(userWsol));
  }

  const swapTx = await dusk.write.buildSwapTransaction({
    market: snapshot.pair,
    trader: owner,
    assetInMint: assetIn,
    assetOutMint: assetOut,
    exactAssetIn: amountIn.toString(),
    minAssetOut: minOut.toString(),
  });

  // Always unwrap WSOL → native SOL after swap (sell proceeds + buy leftovers).
  cleanup.push(
    createCloseAccountInstruction(userWsol, owner, owner, [], TOKEN_PROGRAM_ID)
  );
  const sellFeeIx =
    side === "sell" ? overlayFeeIx(owner, Number(minOut) / 1e9) : null;

  const signature = await sendLegacy(connection, wallet, [
    ...setup,
    ...swapTx.instructions,
    ...cleanup,
    ...(sellFeeIx ? [sellFeeIx] : []),
  ]);

  // Never leave sell proceeds / buy dust as wrapped SOL.
  try {
    await unwrapWsolAta({ connection, wallet });
  } catch (e) {
    console.warn("[dusk] post-swap WSOL unwrap", e);
  }

  const solRaw = side === "buy" ? amountIn : minOut;
  const tokenRaw = side === "buy" ? minOut : amountIn;
  const tokenUi = Number(tokenRaw) / 10 ** dec;
  const price = tokenUi > 0 ? Number(solRaw) / 1e9 / tokenUi : snapshot.spotPriceSol;
  return {
    signature,
    fill: {
      timestamp: new Date().toISOString(),
      sol_amount_raw: solRaw.toString(),
      token_amount_raw: tokenRaw.toString(),
      price_sol: price,
    },
    capped: capped || undefined,
  };
}

export async function sendDuskAddLiquidityTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  solUi: number;
  slippagePercent: number;
}): Promise<string> {
  const { connection, wallet, snapshot, solUi, slippagePercent } = params;
  const owner = wallet.publicKey;
  if (!(solUi > 0)) throw new Error("Enter a SOL amount");
  const solRaw = BigInt(Math.floor(solUi * 1e9));
  const reservesSol = BigInt(snapshot.reserveSolRaw);
  const reservesToken = BigInt(snapshot.reserveProjectRaw);
  if (reservesSol <= BigInt(0)) throw new Error("Market has no SOL reserve yet");
  const tokenRaw = (reservesToken * solRaw) / reservesSol;
  const slipBps = BigInt(Math.min(5000, Math.max(1, Math.round(slippagePercent * 100))));
  const minSrlp = BigInt(1);
  void slipBps;

  const baseMint = snapshot.token0;
  const quoteMint = snapshot.token1;
  const baseRaw = baseMint.equals(NATIVE_MINT) ? solRaw : tokenRaw;
  const quoteRaw = quoteMint.equals(NATIVE_MINT) ? solRaw : tokenRaw;
  const dusk = duskFor(connection, wallet);
  const ownerBase = getAssociatedTokenAddressSync(baseMint, owner, false, TOKEN_PROGRAM_ID);
  const ownerQuote = getAssociatedTokenAddressSync(quoteMint, owner, false, TOKEN_PROGRAM_ID);
  const ownerSrlp = getAssociatedTokenAddressSync(
    snapshot.lpMint,
    owner,
    false,
    TOKEN_2022_PROGRAM_ID
  );
  const setup: TransactionInstruction[] = [];
  if (!(await connection.getAccountInfo(ownerSrlp))) {
    setup.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerSrlp,
        owner,
        snapshot.lpMint,
        TOKEN_2022_PROGRAM_ID
      )
    );
  }
  const tx = await dusk.write.addLiquidityTransaction({
    market: snapshot.pair,
    owner,
    baseMint,
    quoteMint,
    srlpMint: snapshot.lpMint,
    ownerBaseAccount: ownerBase,
    ownerQuoteAccount: ownerQuote,
    ownerSrlpAccount: ownerSrlp,
    baseDepositAmount: baseRaw.toString(),
    quoteDepositAmount: quoteRaw.toString(),
    minSrlpAmount: minSrlp.toString(),
  });
  const lpFee = overlayFeeIx(owner, solUi);
  return sendLegacy(connection, wallet, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ...(lpFee ? [lpFee] : []),
    ...setup,
    ...tx.instructions,
  ]);
}

async function releaseReserves(
  connection: Connection,
  wallet: AnchorWallet,
  mint: PublicKey
): Promise<void> {
  const program = getProgram(wallet, connection);
  const [tokenState] = getTokenStatePDA(mint);
  const [solVault] = getSolVaultPDA(mint);
  const [platform] = getPlatformPDA();
  const already = await (getReadOnlyProgram(connection).account as any).tokenState.fetch(
    tokenState
  );
  if (BigInt(already.realSolReserve.toString()) === BigInt(0)) return;
  const tokenVault = getAssociatedTokenAddressSync(mint, solVault, true, TOKEN_PROGRAM_ID);
  const deployer = wallet.publicKey;
  const deployerWsol = getAssociatedTokenAddressSync(NATIVE_MINT, deployer, false, TOKEN_PROGRAM_ID);
  const deployerToken = getAssociatedTokenAddressSync(mint, deployer, false, TOKEN_PROGRAM_ID);
  // ATAs must exist before the program runs. Creating them inside the
  // instruction overflowed the BPF stack and aborted graduation.
  const setup = [
    createAssociatedTokenAccountIdempotentInstruction(
      deployer,
      deployerWsol,
      deployer,
      NATIVE_MINT
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      deployer,
      deployerToken,
      deployer,
      mint
    ),
  ];
  try {
    // `.rpc()` confirms over a websocket. This server turns sockets off, so a
    // landed release was reported as a timeout and the market open stopped.
    const ix = await (program.methods as any)
      .releaseGraduationReserves()
      .accounts({
        tokenState,
        mint,
        solVault,
        tokenVault,
        deployer,
        wsolMint: NATIVE_MINT,
        deployerWsol,
        deployerToken,
        platform,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      })
      .instruction();
    await sendLegacy(connection, wallet, [...setup, ix]);
  } catch (error) {
    const logs = Array.isArray((error as { logs?: unknown }).logs)
      ? ((error as { logs: string[] }).logs.join("\n"))
      : "";
    const message = `${error instanceof Error ? error.message : String(error)}\n${logs}`;
    if (/InsufficientLiquidity|already been processed|GammPoolAlreadyLinked|insufficient liquidity/i.test(message)) return;
    if (/Fallback functions are not supported|InstructionFallbackNotFound|invalid instruction/i.test(message)) {
      throw new Error(
        "The launchpad program on this cluster does not have release_graduation_reserves yet. Redeploy talesfun, then open the market again."
      );
    }
    throw error;
  }
}

/**
 * Native SOL the payer needs before `initialize_market`: Dusk's 0.2 SOL
 * creation fee, market-account rent, lookup-table and LP-mint rent, and
 * enough left over to seed the market afterwards.
 */
const DUSK_MARKET_CREATE_NATIVE_TARGET = BigInt(360_000_000);
/** Left after creation so hook accounts, the srLP account, and linking can pay rent. */
const DUSK_SEED_NATIVE_TARGET = BigInt(40_000_000);

/**
 * `initialize_market` pulls 0.2 SOL from the payer. Curve fees on a short
 * graduation are less than that, so cover the gap from the released curve
 * WSOL and put the rest back. The seed then uses the remaining WSOL and burns
 * the unmatched tokens.
 */
async function coverNativeFromWrappedSol(
  connection: Connection,
  wallet: AnchorWallet,
  target: bigint
): Promise<void> {
  const owner = wallet.publicKey;
  const native = BigInt(await connection.getBalance(owner, "confirmed"));
  if (native >= target) return;
  const shortfall = target - native;
  const ownerQuote = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const info = await connection.getAccountInfo(ownerQuote, "confirmed");
  const wrapped = info ? BigInt(info.lamports) : BigInt(0);
  if (!info || wrapped <= shortfall) {
    throw new Error(
      `Opening the market needs ${Number(target) / 1e9} SOL. ` +
        `The keeper has ${Number(native) / 1e9} SOL` +
        (info ? ` and ${Number(wrapped) / 1e9} wrapped curve SOL.` : ".")
    );
  }
  const rewrap = wrapped - shortfall;
  console.info("[dusk] using curve SOL to pay market-open costs", {
    target: target.toString(),
    shortfall: shortfall.toString(),
    rewrap: rewrap.toString(),
  });
  // The default priority fee is 0.0002 SOL. A keeper sitting on dust cannot
  // pay that and stay rent-exempt, so this close uses a nominal price.
  await sendLegacy(connection, wallet, [
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
    createCloseAccountInstruction(ownerQuote, owner, owner, [], TOKEN_PROGRAM_ID),
  ]);
  await sendLegacy(connection, wallet, [
    createAssociatedTokenAccountIdempotentInstruction(
      owner,
      ownerQuote,
      owner,
      NATIVE_MINT
    ),
    SystemProgram.transfer({
      fromPubkey: owner,
      toPubkey: ownerQuote,
      lamports: Number(rewrap),
    }),
    createSyncNativeInstruction(ownerQuote),
  ]);
}

async function waitForLookupTable(
  connection: Connection,
  address: PublicKey,
  minAddresses = 1
) {
  const startSlot = await connection.getSlot("confirmed");
  for (let attempt = 0; attempt < 60; attempt++) {
    const table = await connection.getAddressLookupTable(address);
    const slot = await connection.getSlot("confirmed");
    if (
      table.value &&
      table.value.state.addresses.length >= minAddresses &&
      slot > startSlot
    ) {
      return table.value;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Dusk market lookup table was not ready. Retry the launch.");
}

/**
 * Permanently lock claimable bootstrap srLP by transferring it to the incinerator.
 *
 * Why transfer instead of Omnipair remove_liquidity / withdraw?
 * - remove_liquidity would redeem srLP for the underlying reserves and drain the market.
 * - Transferring to a dead address keeps the reserves in the pool forever (standard AMM lock).
 * - Omnipair's own permanent junior seed is already protocol-locked; we only burn the
 *   claimable srLP the platform received for seeding.
 *
 * Transfer-hook requirements (Token-2022 ExtraAccountMetaList):
 * 1. Incinerator srLP ATA must exist on-chain BEFORE building the transfer ix
 *    (seed resolution reads destination owner from ATA data).
 * 2. Incinerator yield accounts must be initialized for the market.
 */
async function lockBootstrapSrlpAtIncinerator(params: {
  connection: Connection;
  wallet: AnchorWallet;
  srlpMint: PublicKey;
  ownerSrlp: PublicKey;
  market: PublicKey;
  baseMint: PublicKey;
  quoteMint: PublicKey;
}): Promise<string | null> {
  const { connection, wallet, srlpMint, ownerSrlp, market, baseMint, quoteMint } =
    params;
  const bal = await connection
    .getTokenAccountBalance(ownerSrlp, "confirmed")
    .catch(() => null);
  const raw = bal?.value.amount ?? "0";
  if (raw === "0") {
    console.info("[dusk] no claimable srLP to lock");
    return null;
  }
  const amount = BigInt(raw);
  const decimals = bal?.value.decimals ?? 9;
  const incineratorAta = getAssociatedTokenAddressSync(
    srlpMint,
    SRLP_INCINERATOR,
    true,
    TOKEN_2022_PROGRAM_ID
  );

  try {
    // Step 1: incinerator ATA must exist before hook seed resolution.
    if (!(await connection.getAccountInfo(incineratorAta, "confirmed"))) {
      await sendLegacy(connection, wallet, [
        createAssociatedTokenAccountIdempotentInstruction(
          wallet.publicKey,
          incineratorAta,
          SRLP_INCINERATOR,
          srlpMint,
          TOKEN_2022_PROGRAM_ID
        ),
      ]);
    }

    // Step 2: destination yield accounts for the incinerator owner.
    const dusk = duskFor(connection, wallet);
    try {
      const yieldTx = await dusk.write.initializeYieldAccountsTransaction({
        payer: wallet.publicKey,
        owner: SRLP_INCINERATOR,
        market,
        lpMint: srlpMint,
        baseMint,
        quoteMint,
        tokenKind: "srlp",
      });
      await sendLegacy(
        connection,
        wallet,
        yieldTx.instructions,
        [],
        1_400_000
      );
    } catch (yieldErr) {
      // Already initialized is fine; other errors surface on transfer.
      console.info("[dusk] incinerator yield init", {
        error: yieldErr instanceof Error ? yieldErr.message : String(yieldErr),
      });
    }

    // Step 3: transfer-hook-aware burn to incinerator.
    const transferIx = await createTransferCheckedWithTransferHookInstruction(
      connection,
      ownerSrlp,
      srlpMint,
      incineratorAta,
      wallet.publicKey,
      amount,
      decimals,
      [],
      "confirmed",
      TOKEN_2022_PROGRAM_ID
    );

    const sig = await sendLegacy(
      connection,
      wallet,
      [transferIx],
      [],
      800_000
    );
    console.info("[dusk] locked bootstrap srLP at incinerator", {
      srlpMint: srlpMint.toBase58(),
      amount: raw,
      incinerator: SRLP_INCINERATOR.toBase58(),
      signature: sig,
    });
    return sig;
  } catch (error) {
    console.warn("[dusk] srLP incinerator lock skipped", {
      srlpMint: srlpMint.toBase58(),
      amount: raw,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Market address seed. SDK 3 hashes the creator and the economic config, which
 * is what the deployed program checks. The previous SDK hashed a label and
 * also inserted interest-vault accounts the live program does not have, so
 * initialize_market read an empty PDA as the treasury wSOL account.
 */
function liveMarketParamsHash(
  dusk: Dusk,
  owner: PublicKey,
  config: ReturnType<typeof defaultMarketLaunchConfig>,
  bootstrapPriceNad: bigint
): Promise<Uint8Array> {
  return dusk.write.marketParamsHashFor({
    payer: owner,
    config,
    operatorInterestShareBps: 0,
    oracle: null,
    bootstrapPriceNad: bootstrapPriceNad.toString(),
    launchFeeProgressOffset: 0,
  });
}

/** LP mints from a deployed Dusk market the current SDK decoder cannot read. */
function readLiveMarketMints(data: Buffer, baseMint: PublicKey): {
  srlpMint: PublicKey;
  baseHlpMint: PublicKey;
  quoteHlpMint: PublicKey;
} {
  const find = (needle: Buffer, from: number) => {
    for (let offset = from; offset + 32 <= data.length; offset++) {
      if (data.subarray(offset, offset + 32).equals(needle)) return offset;
    }
    return -1;
  };
  const baseAt = find(baseMint.toBuffer(), 0);
  const quoteAt = find(NATIVE_MINT.toBuffer(), baseAt + 32);
  if (baseAt < 32 || quoteAt < 0) {
    throw new Error("Dusk market account is not the deployed layout");
  }
  const pubkeyAt = (offset: number) => new PublicKey(data.subarray(offset, offset + 32));
  return {
    srlpMint: pubkeyAt(baseAt - 32),
    baseHlpMint: pubkeyAt(baseAt + 33),
    quoteHlpMint: pubkeyAt(quoteAt + 33),
  };
}

/**
 * Release bonding-curve reserves, open a Dusk market (base = token, quote = SOL),
 * seed it, lock claimable srLP at the incinerator, and store the market on the launchpad.
 *
 * Operator: Dusk binds the initializeMarket `payer` as market operator. Bootstrap must
 * therefore be signed by the platform authority (keeper = NEXT_PUBLIC_PLATFORM_AUTHORITY)
 * so the platform — not a random creator wallet — is the operator.
 */
export async function graduateToDuskMarket(params: {
  connection: Connection;
  wallet: AnchorWallet;
  mint: PublicKey;
  ticker: string;
  lpUri: string;
}): Promise<string> {
  const { connection, wallet, mint, ticker, lpUri } = params;
  if (!lpUri.startsWith("http")) throw new Error("Token metadata URI must start with http");
  const owner = wallet.publicKey;
  const dusk = duskFor(connection, wallet);
  const programId = new PublicKey(DUSK_PROGRAM_ID_STR);

  const platformAuthority = process.env.NEXT_PUBLIC_PLATFORM_AUTHORITY?.trim();
  if (platformAuthority && owner.toBase58() !== platformAuthority) {
    console.warn(
      "[dusk] graduating wallet is not NEXT_PUBLIC_PLATFORM_AUTHORITY — " +
        "market operator will be the payer, not the platform",
      { payer: owner.toBase58(), platformAuthority }
    );
  }

  const read = getReadOnlyProgram(connection);
  const [tokenState] = getTokenStatePDA(mint);
  const state = await (read.account as any).tokenState.fetch(tokenState);
  const virtualSol = BigInt(state.virtualSolReserve.toString());
  const virtualToken = BigInt(state.virtualTokenReserve.toString());
  const baseMintInfo = await connection.getParsedAccountInfo(mint, "confirmed");
  const baseDecimals =
    (baseMintInfo.value?.data as { parsed?: { info?: { decimals?: number } } })
      ?.parsed?.info?.decimals ?? TOKEN_DECIMALS_FALLBACK;
  const priceNad = terminalPriceNad(virtualSol, virtualToken, baseDecimals);
  // Match Dusk V2 / dusk-sdk defaults: 30 bps swap fee + 1-minute EMA books
  // (emaHalfLifeMs / directionalEmaHalfLifeMs / curveDepthEmaHalfLifeMs = 60_000).
  const config = defaultMarketLaunchConfig({
    swapFeeBps: OMNIPAIR_SWAP_FEE_BPS,
    emaHalfLifeMs: 60_000,
    directionalEmaHalfLifeMs: 60_000,
    curveDepthEmaHalfLifeMs: 60_000,
    // Docs: daily public-borrow budget ≤ 30% of conservative depth.
    maxDailyBorrowBps: 3_000,
  });
  const symbol = ticker.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "TOKEN";
  // The live program hashes the creator and the economic config. The same
  // config and terminal price resume onto the same market PDA.
  const paramsHash = await liveMarketParamsHash(dusk, owner, config, priceNad);
  const [market] = deriveMarketAddress(mint, NATIVE_MINT, paramsHash, programId);

  const existing = await connection.getAccountInfo(market, "confirmed");
  console.info("[dusk] market", market.toBase58(), existing ? existing.data.length : 0);
  let lastSig = "";
  if (!existing) {
    // Top up before mint and lookup-table rent. initialize_market still has
    // to transfer 0.2 SOL after that rent.
    await releaseReserves(connection, wallet, mint);
    await coverNativeFromWrappedSol(
      connection,
      wallet,
      DUSK_MARKET_CREATE_NATIVE_TARGET
    );
    const futarchy = await dusk.get.futarchyAuthority();
    const teamTreasury = asPubkey(
      (futarchy.recipients as { teamTreasury: unknown }).teamTreasury
    );
    const teamWsol = getAssociatedTokenAddressSync(NATIVE_MINT, teamTreasury, true);
    const rent = await lpMintRent(connection);
    // Devnet Dusk rejects mismatched base/quote mint decimals for LP checks
    // (all live Devnet markets are 6/6). WSOL is 9 → base must also be 9.
    const quoteDecimals = 9; // WSOL
    if (baseDecimals !== quoteDecimals) {
      throw new Error(
        `Dusk market requires matching mint decimals (base=${baseDecimals}, quote=WSOL ${quoteDecimals}). ` +
          `Redeploy the launchpad with TOKEN_DECIMALS=${quoteDecimals} or use a matching-decimal quote.`
      );
    }
    const lpDecimals = baseDecimals;
    // Mainnet initialize_market rejects LP mints that do not end in srLP / hLP.
    console.info("[dusk] grinding LP mint addresses");
    const vanity = await grindMarketLpMintSeeds({ base: owner });
    const hooked = await Promise.all(
      (["srlp", "baseHlp", "quoteHlp"] as const).map((kind) =>
        createHookedLpMintWithSeedInstructions({
          payer: owner,
          base: owner,
          seed: vanity[kind].seed,
          mint: vanity[kind].mint,
          decimals: lpDecimals,
          mintAuthority: market,
          transferHookProgramId: programId,
          lamports: rent,
        })
      )
    );
    lastSig = await sendLegacy(
      connection,
      wallet,
      hooked.flatMap((mintIx) => [...mintIx.instructions])
    );

    const meta = (suffix: string, sym: string) => ({
      name: `${symbol} ${suffix}`.slice(0, 32),
      symbol: sym.slice(0, 10),
      uri: lpUri,
    });
    const initIx = await dusk.write.initializeMarketInstruction({
      payer: owner,
      baseMint: mint,
      quoteMint: NATIVE_MINT,
      srlpMint: hooked[0]!.mint,
      baseHlpMint: hooked[1]!.mint,
      quoteHlpMint: hooked[2]!.mint,
      teamTreasury,
      teamTreasuryWsolAccount: teamWsol,
      paramsHash,
      config,
      operatorInterestShareBps: 0,
      oracle: null,
      bootstrapPriceNad: priceNad.toString(),
      launchFeeProgressOffset: 0,
      lpMetadata: {
        srlp: meta("srLP", `${symbol}S`),
        baseHlp: meta("base hLP", `${symbol}B`),
        quoteHlp: meta("quote hLP", `${symbol}Q`),
      },
    });
    console.info("[dusk] initialize instruction bytes", initIx.data.length);
    // CreateLookupTable only accepts a slot present in the SlotHashes sysvar.
    // `getSlot() - 1` is often skipped. The program then returns
    // InvalidInstructionData, and the RPC error text omits the log line, so
    // a filled curve never gets past this transaction.
    const [tip, produced] = await Promise.all([
      connection.getSlot("confirmed"),
      recentProducedSlots(connection),
    ]);
    const slotCandidates = lookupTableSlotCandidates(produced, tip);
    let plan: ReturnType<typeof marketCreationLookupTablePlan> | null = null;
    let lookupError: unknown;
    for (const recentSlot of slotCandidates) {
      const candidate = marketCreationLookupTablePlan({
        payer: owner,
        recentSlot,
        initializeMarketInstruction: initIx,
      });
      try {
        await sendLegacy(connection, wallet, [
          candidate.createInstruction,
          ...candidate.extendInstructions,
        ]);
        plan = candidate;
        break;
      } catch (error) {
        lookupError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (!/not a recent slot|invalid instruction data/i.test(message)) {
          throw error;
        }
        console.warn("[dusk] lookup table slot was not recent, retrying", {
          recentSlot,
        });
      }
    }
    if (!plan) {
      throw lookupError instanceof Error
        ? lookupError
        : new Error("Could not create the market lookup table");
    }
    const lookupTable = await waitForLookupTable(
      connection,
      plan.address,
      plan.addresses.length
    );
    // Always create idempotently. A non-token account at this address, or a
    // lookup-table entry that resolves before the ATA exists, makes
    // InitializeMarket fail with AccountNotInitialized.
    const treasurySetup: TransactionInstruction[] = [
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        teamWsol,
        teamTreasury,
        NATIVE_MINT
      ),
    ];
    await sendLegacy(connection, wallet, treasurySetup);
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const createTx = marketCreationV0Transaction({
      payer: owner,
      recentBlockhash: blockhash,
      initializeMarketInstruction: initIx,
      setupInstructions: treasurySetup,
      lookupTable,
    });
    lastSig = await sendVersioned(connection, wallet, createTx);
  } else {
    await releaseReserves(connection, wallet, mint);
  }

  // dusk-sdk's Market decoder is newer than the deployed account, so read the
  // LP mints from the live layout: each side is asset mint, one decimal byte,
  // then the hLP mint. srLP sits immediately before the base mint.
  const marketInfo = existing ?? (await connection.getAccountInfo(market, "confirmed"));
  if (!marketInfo) throw new Error("Dusk market was not created");
  const liveMarket = readLiveMarketMints(marketInfo.data, mint);
  const srlpMint = liveMarket.srlpMint;
  const [baseReserveVault] = deriveMarketReserveVaultAddress(market, mint);
  const [quoteReserveVault] = deriveMarketReserveVaultAddress(market, NATIVE_MINT);
  const [baseVaultBal, quoteVaultBal] = await Promise.all([
    connection.getTokenAccountBalance(baseReserveVault, "confirmed").catch(() => null),
    connection.getTokenAccountBalance(quoteReserveVault, "confirmed").catch(() => null),
  ]);
  const baseReserve = BigInt(baseVaultBal?.value.amount ?? "0");
  const quoteReserve = BigInt(quoteVaultBal?.value.amount ?? "0");
  if (baseReserve === BigInt(0) && quoteReserve === BigInt(0)) {
    await coverNativeFromWrappedSol(connection, wallet, DUSK_SEED_NATIVE_TARGET);
    const hookMints = [srlpMint, liveMarket.baseHlpMint, liveMarket.quoteHlpMint];
    const hookKinds = ["srlp", "hlp", "hlp"] as const;
    for (let i = 0; i < hookMints.length; i++) {
      try {
        const hookTx = await dusk.write.initializeLpTransferHookTransaction({
          payer: owner,
          market,
          lpMint: hookMints[i]!,
          tokenKind: hookKinds[i],
        });
        lastSig = await sendLegacy(connection, wallet, hookTx.instructions);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/already in use|already initialized/i.test(message)) throw error;
      }
    }
    const ownerBase = getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID);
    const ownerQuote = getAssociatedTokenAddressSync(NATIVE_MINT, owner, false, TOKEN_PROGRAM_ID);
    const ownerSrlp = getAssociatedTokenAddressSync(srlpMint, owner, false, TOKEN_2022_PROGRAM_ID);
    const quoteNeeded = (BigInt(
      (await connection.getTokenAccountBalance(ownerBase, "confirmed")).value.amount
    ) * priceNad) / BigInt(1_000_000_000);
    const wrappedNow = BigInt(
      (await connection.getTokenAccountBalance(ownerQuote, "confirmed").catch(() => null))?.value.amount ?? "0"
    );
    if (wrappedNow < quoteNeeded) {
      const native = BigInt(await connection.getBalance(owner, "confirmed"));
      const feeReserve = BigInt(80_000_000);
      const spare = native > feeReserve ? native - feeReserve : BigInt(0);
      const wrap = quoteNeeded - wrappedNow < spare ? quoteNeeded - wrappedNow : spare;
      // A short curve spends part of its SOL on Dusk's 0.2 creation fee.
      // Spare native is wrapped in; the rest of the gap is handled by seeding
      // fewer tokens at the same price.
      if (wrap > BigInt(0)) {
        lastSig = await sendLegacy(connection, wallet, [
          createAssociatedTokenAccountIdempotentInstruction(owner, ownerQuote, owner, NATIVE_MINT),
          SystemProgram.transfer({
            fromPubkey: owner,
            toPubkey: ownerQuote,
            lamports: Number(wrap),
          }),
          createSyncNativeInstruction(ownerQuote),
        ]);
      }
    }
    const [baseBal, quoteBal] = await Promise.all([
      connection.getTokenAccountBalance(ownerBase, "confirmed"),
      connection.getTokenAccountBalance(ownerQuote, "confirmed"),
    ]);
    // Deployer often still holds bonding-curve buy inventory. Seeding the full
    // balances skews quote/base vs the market's launch settlement price
    // (InvalidSettlementPrice). Size the deposit to match launchReferencePriceNad.
    const settlementNad = priceNad;
    if (settlementNad <= BigInt(0)) {
      throw new Error("Dusk market has no launch settlement price for seeding");
    }
    const baseAvail = BigInt(baseBal.value.amount);
    const quoteAvail = BigInt(quoteBal.value.amount);
    let quoteDeposit = quoteAvail;
    let baseDeposit = (quoteDeposit * BigInt(1_000_000_000)) / settlementNad;
    if (baseDeposit > baseAvail) {
      baseDeposit = baseAvail;
      quoteDeposit = (baseDeposit * settlementNad) / BigInt(1_000_000_000);
    }
    if (baseDeposit <= BigInt(0) || quoteDeposit <= BigInt(0)) {
      throw new Error(
        `Cannot seed Dusk market — need matching base/quote at NAD=${settlementNad} ` +
          `(have base=${baseAvail} quote=${quoteAvail})`
      );
    }
    console.info("[dusk] seeding openLiquidityGates", {
      settlementNad: settlementNad.toString(),
      baseDeposit: baseDeposit.toString(),
      quoteDeposit: quoteDeposit.toString(),
      baseAvail: baseAvail.toString(),
      quoteAvail: quoteAvail.toString(),
    });
    const [baseYield] = deriveYieldAccountAddress(
      market,
      owner,
      srlpMint,
      mint,
      "srlp",
      programId
    );
    const [quoteYield] = deriveYieldAccountAddress(
      market,
      owner,
      srlpMint,
      NATIVE_MINT,
      "srlp",
      programId
    );
    // Token-2022 srLP ATA must exist before OpenLiquidityGates (AccountNotInitialized otherwise).
    lastSig = await sendLegacy(connection, wallet, [
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerSrlp,
        owner,
        srlpMint,
        TOKEN_2022_PROGRAM_ID
      ),
    ]);
    const seedTx = await dusk.write.transaction(
      "openLiquidityGates",
      {
        baseDepositAmount: baseDeposit.toString(),
        quoteDepositAmount: quoteDeposit.toString(),
        minSrlpAmount: "1",
      },
      {
        // A truthy native policy skips the SDK's market fetch. The deployed
        // account is a newer layout than this package can decode.
        oraclePolicy: oraclePolicy({
          format: 0,
          provider: PublicKey.default,
          baseAccount: PublicKey.default,
          quoteAccount: PublicKey.default,
          baseFeedId: new Uint8Array(32),
          quoteFeedId: new Uint8Array(32),
          lambdaBps: 0,
          adjustmentCapNad: 0,
          maxAgeSeconds: 0,
          maxAgeSlots: 0,
          maxConfidenceBps: 0,
          maxPublishSkewSeconds: 0,
        }),
        accounts: {
          market,
          owner,
          baseMint: mint,
          quoteMint: NATIVE_MINT,
          srlpMint,
          baseReserveVault,
          quoteReserveVault,
          ownerBaseAccount: ownerBase,
          ownerQuoteAccount: ownerQuote,
          ownerSrlpAccount: ownerSrlp,
          baseYieldAccount: baseYield,
          quoteYieldAccount: quoteYield,
        },
      }
    );
    const unseededBase = baseAvail - baseDeposit;
    lastSig = await sendLegacy(
      connection,
      wallet,
      [
        ...seedTx.instructions,
        // Curve SOL used for the creation fee has no matching tokens to deposit.
        ...(unseededBase > BigInt(0)
          ? [
              createBurnInstruction(
                ownerBase,
                mint,
                owner,
                unseededBase,
                [],
                TOKEN_PROGRAM_ID
              ),
            ]
          : []),
      ],
      [],
      1_400_000
    );

    // Lock 100% of claimable bootstrap srLP forever (do NOT remove_liquidity).
    const burnSig = await lockBootstrapSrlpAtIncinerator({
      connection,
      wallet,
      srlpMint,
      ownerSrlp,
      market,
      baseMint: mint,
      quoteMint: NATIVE_MINT,
    });
    if (burnSig) lastSig = burnSig;
  } else {
    // Market already seeded earlier — still ensure platform holds no claimable srLP.
    const ownerSrlp = getAssociatedTokenAddressSync(
      srlpMint,
      owner,
      false,
      TOKEN_2022_PROGRAM_ID
    );
    const burnSig = await lockBootstrapSrlpAtIncinerator({
      connection,
      wallet,
      srlpMint,
      ownerSrlp,
      market,
      baseMint: mint,
      quoteMint: NATIVE_MINT,
    });
    if (burnSig) lastSig = burnSig;
  }

  const linked = state.gammPool as PublicKey;
  if (linked.equals(PublicKey.default)) {
    const launchpad = getProgram(wallet, connection);
    const [platform] = getPlatformPDA();
    const linkIx = await (launchpad.methods as any)
      .linkDuskMarket()
      .accounts({
        tokenState,
        mint,
        market,
        duskProgram: programId,
        deployer: owner,
        platform,
      })
      .instruction();
    lastSig = await sendLegacy(connection, wallet, [linkIx]);
  }

  // Push phase + gamm_pool into Supabase immediately so the directory indexes the market.
  // Browser: relative /api works. Node scripts: need an absolute origin.
  if (typeof fetch !== "undefined") {
    const origin =
      (typeof window !== "undefined" && window.location?.origin) ||
      process.env.NEXT_PUBLIC_APP_URL ||
      process.env.NEXT_PUBLIC_SITE_URL ||
      "";
    if (origin) {
      void fetch(
        `${origin.replace(/\/$/, "")}/api/tokens/${encodeURIComponent(mint.toBase58())}/sync-phase`,
        { method: "POST" }
      ).catch((err) => {
        console.warn("[dusk] post-link sync-phase failed", err);
      });
    }
  }

  return lastSig;
}

/** True when the account at `address` is owned by the Dusk program. */
export async function isDuskMarket(
  connection: Connection,
  address: PublicKey
): Promise<boolean> {
  const info = await connection.getAccountInfo(address, "confirmed");
  if (!info) return false;
  return info.owner.equals(new PublicKey(DUSK_PROGRAM_ID_STR));
}

/**
 * Largest multiple whose swap (margin × L) still previews.
 * Dusk reverts the whole open when the swap's end price truncates to 0 nad.
 */
async function highestSettlingLeverage(
  preview: (swapIn: bigint) => Promise<unknown>,
  marginRaw: bigint,
  target: number
): Promise<number> {
  const tenthsOf = (lev: number) =>
    Math.max(10, Math.min(200, Math.round(lev * 10)));
  const swapInFor = (tenth: number) => (marginRaw * BigInt(tenth)) / BigInt(10);
  const ok = async (tenth: number): Promise<boolean> => {
    try {
      await preview(swapInFor(tenth));
      return true;
    } catch (err) {
      if (!isInvalidSettlementPrice(err)) throw err;
      return false;
    }
  };
  const hi = tenthsOf(target);
  if (await ok(hi)) return hi / 10;
  let lo = 10;
  let high = hi - 1;
  let best = 0;
  while (lo <= high) {
    const mid = Math.floor((lo + high) / 2);
    if (await ok(mid)) {
      best = mid;
      lo = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (best < 10) {
    throw new Error(
      "This deposit pushes the pool price through zero. Try a smaller amount."
    );
  }
  return best / 10;
}

/**
 * Dusk V2 open_leverage — size / multiplier are enforced on-chain.
 * Long: debt=quote (SOL), collateral=project. Short: debt=project, collateral=SOL.
 */
export async function sendDuskOpenLeverageTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  direction: "long" | "short";
  marginUi: number;
  leverage: number;
  slippagePercent?: number;
}): Promise<{
  sigs: string[];
  positionId: string;
  leveragePosition: string;
  /** Multiple that simulated. Lower than requested when 2.6× would zero the price. */
  leverage: number;
  debtRaw: bigint;
  collateralRaw?: bigint;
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
  const owner = wallet.publicKey;
  if (!(marginUi > 0)) throw new Error("Enter margin");
  let lev = Math.max(1, leverage);
  const dusk = duskFor(connection, wallet);
  const { latestBlockhash } = await import("./txConfirmPoll");
  // Start the hash while the market account loads so the wallet prompt is not
  // waiting on a second round trip.
  void latestBlockhash(connection).catch(() => undefined);
  const ownerWsolEarly = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  // Market and the WSOL account are independent. Fetch both before the wallet prompt.
  const [market, wsolInfo] = await Promise.all([
    dusk.get.market(snapshot.pair),
    connection.getAccountInfo(ownerWsolEarly, "processed"),
  ]);
  const baseMint = asPubkey(market.baseSide.assetMint);
  const quoteMint = asPubkey(market.quoteSide.assetMint);
  const projectIsBase = baseMint.equals(snapshot.projectMint);
  // Long borrows quote (SOL) when project is base; short borrows project (base).
  const debtAsset: "base" | "quote" =
    direction === "long"
      ? projectIsBase
        ? "quote"
        : "base"
      : projectIsBase
        ? "base"
        : "quote";
  const debtMint = debtAsset === "base" ? baseMint : quoteMint;
  const collateralMint = debtAsset === "base" ? quoteMint : baseMint;

  const marginRaw =
    debtMint.equals(NATIVE_MINT)
      ? BigInt(Math.floor(marginUi * 1e9))
      : BigInt(
          Math.floor(marginUi * 10 ** snapshot.projectTokenDecimals)
        );
  if (marginRaw <= BigInt(0)) throw new Error("Margin too small");

  const positionId = Keypair.generate().publicKey;
  const [leveragePosition] = deriveLeveragePositionAddress(
    snapshot.pair,
    owner,
    positionId
  );

  const ownerDebtAta = getAssociatedTokenAddressSync(
    debtMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const ownerWsol = ownerWsolEarly;

  const setupBase: TransactionInstruction[] = [];
  // Flush leftover WSOL so Phantom doesn't show an "Unknown" token debit.
  if (wsolInfo) {
    setupBase.push(
      createCloseAccountInstruction(ownerWsol, owner, owner, [], TOKEN_PROGRAM_ID)
    );
  }
  const openFee = overlayFeeIx(
    owner,
    debtMint.equals(NATIVE_MINT)
      ? marginUi
      : marginUi * Math.max(snapshot.spotPriceSol, 0)
  );
  if (openFee) setupBase.push(openFee);
  if (debtMint.equals(NATIVE_MINT)) {
    setupBase.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerDebtAta,
        owner,
        debtMint,
        TOKEN_PROGRAM_ID
      )
    );
    setupBase.push(
      SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: ownerDebtAta,
        lamports: Number(marginRaw),
      })
    );
    setupBase.push(createSyncNativeInstruction(ownerDebtAta));
  } else if (!(await connection.getAccountInfo(ownerDebtAta))) {
    setupBase.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerDebtAta,
        owner,
        debtMint,
        TOKEN_PROGRAM_ID
      )
    );
  }
  if (!debtMint.equals(NATIVE_MINT)) {
    setupBase.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerWsol,
        owner,
        NATIVE_MINT,
        TOKEN_PROGRAM_ID
      )
    );
  }

  const slipBps = BigInt(
    Math.min(5000, Math.max(50, Math.round(slippagePercent * 100)))
  );

  async function buildOpenIxs(targetLev: number): Promise<{
    ixs: TransactionInstruction[];
    multiplierBps: bigint;
  }> {
    const multiplierBps = BigInt(
      Math.max(10_001, Math.round(targetLev * 10_000))
    );
    const borrowRaw =
      (marginRaw * (multiplierBps - BigInt(10_000))) / BigInt(10_000);
    const swapInRaw = marginRaw + borrowRaw;
    let minCollateralOut = BigInt(1);
    try {
      const quote = await dusk.get.previewSwap({
        market: snapshot.pair,
        assetInMint: debtMint,
        assetOutMint: collateralMint,
        exactAssetIn: new BN(swapInRaw.toString()),
      });
      const netOut = bn(quote.netAmountOut);
      minCollateralOut =
        (netOut * (BigInt(10000) - slipBps) * BigInt(95)) /
        (BigInt(10000) * BigInt(100));
      if (minCollateralOut < BigInt(1)) minCollateralOut = BigInt(1);
    } catch {
      minCollateralOut = BigInt(1);
    }
    const openTx = await dusk.write.buildOpenLeverageTransaction({
      market: snapshot.pair,
      owner,
      positionId,
      debtAsset,
      debtMint,
      collateralMint,
      marginAmount: marginRaw.toString(),
      multiplierBps: multiplierBps.toString(),
      minCollateralOut: minCollateralOut.toString(),
      ownerDebtAccount: ownerDebtAta,
      leveragePosition,
    });
    return {
      multiplierBps,
      ixs: [
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: DEFAULT_CU_PRICE_MICRO,
        }),
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        ...setupBase,
        ...openTx.instructions,
        createCloseAccountInstruction(
          ownerWsol,
          owner,
          owner,
          [],
          TOKEN_PROGRAM_ID
        ),
      ],
    };
  }

  async function simulateOk(ixs: TransactionInstruction[]): Promise<{
    ok: boolean;
    imTooLow: boolean;
    needsIncomeRoll: boolean;
    settlement: boolean;
    logs: string[];
    blockhash: BlockhashWithExpiryBlockHeight;
  }> {
    const { latestBlockhash } = await import("./txConfirmPoll");
    const hash = await latestBlockhash(connection);
    const tx = new Transaction({
      feePayer: owner,
      recentBlockhash: hash.blockhash,
    }).add(...ixs);
    // Legacy Transaction simulate: 2nd arg must be signers[] or undefined
    // (object config throws "Invalid arguments" in web3.js).
    const sim = await connection.simulateTransaction(tx);
    const logs = sim.value.logs ?? [];
    const err = sim.value.err;
    if (!err) {
      return {
        ok: true,
        imTooLow: false,
        needsIncomeRoll: false,
        settlement: false,
        logs,
        blockhash: hash,
      };
    }
    const blob = logs.join("\n") + JSON.stringify(err);
    return {
      ok: false,
      imTooLow: /LeverageInitialMarginTooLow|0x17ea/i.test(blob),
      needsIncomeRoll: /IncomeEpochNeedsRollover|0x17fb/i.test(blob),
      settlement: isInvalidSettlementPrice(blob),
      logs,
      blockhash: hash,
    };
  }

  lev = await highestSettlingLeverage(
    (swapIn) =>
      dusk.get.previewSwap({
        market: snapshot.pair,
        assetInMint: debtMint,
        assetOutMint: collateralMint,
        exactAssetIn: new BN(swapIn.toString()),
      }),
    marginRaw,
    lev
  );

  let built = await buildOpenIxs(lev);
  let sim = await simulateOk(built.ixs);
  if (!sim.ok && sim.needsIncomeRoll) {
    console.info("[dusk] open needs income epoch rollover — rolling then retry");
    await ensureDuskIncomeEpochsRolled({
      connection,
      wallet,
      market: snapshot.pair,
    });
    built = await buildOpenIxs(lev);
    sim = await simulateOk(built.ixs);
  }
  if (!sim.ok && sim.settlement) {
    for (let step = 0; step < 4 && !sim.ok && sim.settlement; step++) {
      const next = Math.round((lev - 0.1) * 10) / 10;
      if (next < 1) break;
      lev = next;
      built = await buildOpenIxs(lev);
      sim = await simulateOk(built.ixs);
    }
  }
  if (!sim.ok) {
    const tip = sim.settlement
      ? "This size pushes the pool price through zero. Try a smaller deposit."
      : sim.imTooLow
      ? "Leverage too high for current pool IM — try a lower multiple or smaller size."
      : sim.needsIncomeRoll
        ? "Market income epoch needs rollover — retry in a moment."
        : sim.logs.slice(-8).join(" | ") || "Open simulation failed";
    throw new Error(tip);
  }

  const signature = await sendLegacy(
    connection,
    wallet,
    built.ixs,
    [],
    400_000,
    { settle: "sent", skipPreflight: true, blockhash: sim.blockhash }
  );

  return {
    sigs: [signature],
    positionId: positionId.toBase58(),
    leveragePosition: leveragePosition.toBase58(),
    leverage: lev,
    debtRaw:
      (marginRaw * (built.multiplierBps - BigInt(10_000))) / BigInt(10_000),
  };
}

/**
 * Add margin (+ matching borrow at current multiplier) to an existing Dusk
 * leverage position — keeps a single PDA instead of opening a second long/short.
 *
 * Mirrors open: flush leftover WSOL, simulate, step debt down on IM failure
 * (including margin-only top-up) so Phantom doesn't reject the sim.
 */
export async function sendDuskAddToLeverageTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  direction: "long" | "short";
  positionId: string;
  marginUi: number;
  /** Target effective leverage for the added slice (uses position multiplier). */
  leverage?: number;
  slippagePercent?: number;
  /** Build and simulate only. Does not submit. */
  simulateOnly?: boolean;
}): Promise<{
  sigs: string[];
  positionId: string;
  leveragePosition: string;
  debtRaw: bigint;
  collateralRaw?: bigint;
  marginRaw: bigint;
  /** Multiple this deposit simulated at. */
  leverage: number;
  /** True when the deposit repaid debt instead of increasing size. */
  repaidDebt?: boolean;
  simulated?: boolean;
}> {
  const {
    connection,
    wallet,
    snapshot,
    direction,
    marginUi,
    slippagePercent = 15,
  } = params;
  const owner = wallet.publicKey;
  if (!(marginUi > 0)) throw new Error("Enter margin");
  const positionId = new PublicKey(params.positionId);
  const dusk = duskFor(connection, wallet);
  const { latestBlockhash } = await import("./txConfirmPoll");
  void latestBlockhash(connection).catch(() => undefined);
  const [leveragePosition] = deriveLeveragePositionAddress(
    snapshot.pair,
    owner,
    positionId
  );
  const ownerWsol = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const [market, loadedPos, wsolInfo] = await Promise.all([
    dusk.get.market(snapshot.pair),
    dusk.get.leveragePosition(leveragePosition).catch(() => null),
    connection.getAccountInfo(ownerWsol, "processed"),
  ]);
  if (!loadedPos) {
    throw new Error(
      "That position is no longer open on-chain — refresh and open a new one."
    );
  }
  const pos = loadedPos;
  const baseMint = asPubkey(market.baseSide.assetMint);
  const quoteMint = asPubkey(market.quoteSide.assetMint);
  const projectIsBase = baseMint.equals(snapshot.projectMint);
  const debtAsset: "base" | "quote" =
    direction === "long"
      ? projectIsBase
        ? "quote"
        : "base"
      : projectIsBase
        ? "base"
        : "quote";
  const debtMint = debtAsset === "base" ? baseMint : quoteMint;
  const collateralMint = debtAsset === "base" ? quoteMint : baseMint;

  const marginRaw =
    debtMint.equals(NATIVE_MINT)
      ? BigInt(Math.floor(marginUi * 1e9))
      : BigInt(
          Math.floor(marginUi * 10 ** snapshot.projectTokenDecimals)
        );
  if (marginRaw <= BigInt(0)) throw new Error("Margin too small");

  // Slice leverage is the slider (1× = extra margin, no new borrow).
  // Reusing the position multiplier turned a 1× top-up into another 2.8× borrow.
  const onChainBps = Number(
    (pos as { multiplierBps?: { toString(): string } }).multiplierBps?.toString?.() ??
      "10000"
  );
  let sliceLev = Math.max(
    1,
    params.leverage ?? (onChainBps > 0 ? onChainBps / 10_000 : 1)
  );
  sliceLev = await highestSettlingLeverage(
    (swapIn) =>
      dusk.get.previewSwap({
        market: snapshot.pair,
        assetInMint: debtMint,
        assetOutMint: collateralMint,
        exactAssetIn: new BN(swapIn.toString()),
      }),
    marginRaw,
    sliceLev
  );
  let debtAmount =
    (marginRaw * (BigInt(Math.round(sliceLev * 10_000)) - BigInt(10_000))) /
    BigInt(10_000);

  const ownerDebtAta = getAssociatedTokenAddressSync(
    debtMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );

  const setupBase: TransactionInstruction[] = [];
  // Flush leftover WSOL so Phantom doesn't show an "Unknown" token debit /
  // CloseAccount doesn't trip on residual balance after the add.
  if (wsolInfo) {
    setupBase.push(
      createCloseAccountInstruction(ownerWsol, owner, owner, [], TOKEN_PROGRAM_ID)
    );
  }
  const addFee = overlayFeeIx(
    owner,
    debtMint.equals(NATIVE_MINT)
      ? marginUi
      : marginUi * Math.max(snapshot.spotPriceSol, 0)
  );
  if (addFee) setupBase.push(addFee);
  if (debtMint.equals(NATIVE_MINT)) {
    setupBase.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerDebtAta,
        owner,
        debtMint,
        TOKEN_PROGRAM_ID
      )
    );
    setupBase.push(
      SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: ownerDebtAta,
        lamports: Number(marginRaw),
      })
    );
    setupBase.push(createSyncNativeInstruction(ownerDebtAta));
  } else if (!(await connection.getAccountInfo(ownerDebtAta))) {
    setupBase.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerDebtAta,
        owner,
        debtMint,
        TOKEN_PROGRAM_ID
      )
    );
  }
  if (!debtMint.equals(NATIVE_MINT)) {
    setupBase.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerWsol,
        owner,
        NATIVE_MINT,
        TOKEN_PROGRAM_ID
      )
    );
  }

  const slipBps = BigInt(
    Math.min(5000, Math.max(50, Math.round(slippagePercent * 100)))
  );

  async function buildAddIxs(borrowRaw: bigint): Promise<TransactionInstruction[]> {
    const swapInRaw = marginRaw + borrowRaw;
    let minCollateralOut = BigInt(1);
    try {
      const quote = await dusk.get.previewSwap({
        market: snapshot.pair,
        assetInMint: debtMint,
        assetOutMint: collateralMint,
        exactAssetIn: new BN(swapInRaw.toString()),
      });
      const netOut = bn(quote.netAmountOut);
      minCollateralOut =
        (netOut * (BigInt(10000) - slipBps) * BigInt(95)) /
        (BigInt(10000) * BigInt(100));
      if (minCollateralOut < BigInt(1)) minCollateralOut = BigInt(1);
    } catch {
      minCollateralOut = BigInt(1);
    }
    const addTx = await dusk.write.addToLeverageTransaction({
      market: snapshot.pair,
      positionOwner: owner,
      positionId,
      debtMint,
      collateralMint,
      debtAsset,
      owner,
      leveragePosition,
      debtAmount: borrowRaw.toString(),
      marginAmount: marginRaw.toString(),
      minCollateralOut: minCollateralOut.toString(),
      ownerDebtAccount: ownerDebtAta,
    });
    return [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ...setupBase,
      ...addTx.instructions,
      createCloseAccountInstruction(
        ownerWsol,
        owner,
        owner,
        [],
        TOKEN_PROGRAM_ID
      ),
    ];
  }

  async function simulateOk(ixs: TransactionInstruction[]): Promise<{
    ok: boolean;
    imTooLow: boolean;
    needsIncomeRoll: boolean;
    settlement: boolean;
    logs: string[];
    blockhash: BlockhashWithExpiryBlockHeight;
  }> {
    const { latestBlockhash } = await import("./txConfirmPoll");
    const hash = await latestBlockhash(connection);
    const tx = new Transaction({
      feePayer: owner,
      recentBlockhash: hash.blockhash,
    }).add(...ixs);
    const sim = await connection.simulateTransaction(tx);
    const logs = sim.value.logs ?? [];
    const err = sim.value.err;
    if (!err) {
      return {
        ok: true,
        imTooLow: false,
        needsIncomeRoll: false,
        settlement: false,
        logs,
        blockhash: hash,
      };
    }
    const blob = logs.join("\n") + JSON.stringify(err);
    return {
      ok: false,
      imTooLow: /LeverageInitialMarginTooLow|0x17ea/i.test(blob),
      needsIncomeRoll: /IncomeEpochNeedsRollover|0x17fb/i.test(blob),
      settlement: isInvalidSettlementPrice(blob),
      logs,
      blockhash: hash,
    };
  }

  let ixs = await buildAddIxs(debtAmount);
  let sim = await simulateOk(ixs);
  if (!sim.ok && sim.needsIncomeRoll) {
    console.info("[dusk] add needs income epoch rollover — rolling then retry");
    await ensureDuskIncomeEpochsRolled({
      connection,
      wallet,
      market: snapshot.pair,
    });
    ixs = await buildAddIxs(debtAmount);
    sim = await simulateOk(ixs);
  }
  if (!sim.ok && sim.settlement) {
    for (let step = 0; step < 4 && !sim.ok && sim.settlement; step++) {
      const next = Math.round((sliceLev - 0.1) * 10) / 10;
      if (next < 1) break;
      sliceLev = next;
      debtAmount =
        (marginRaw * (BigInt(Math.round(sliceLev * 10_000)) - BigInt(10_000))) /
        BigInt(10_000);
      ixs = await buildAddIxs(debtAmount);
      sim = await simulateOk(ixs);
    }
  }
  // increase_leverage re-checks IM on the whole position. repay_leverage
  // does not — Omnipair uses it to pay debt down at any size.
  let repaidDebt = false;
  if (!sim.ok && sim.imTooLow) {
    const repayTx = await dusk.write.repayLeverageTransaction({
      market: snapshot.pair,
      positionOwner: owner,
      positionId,
      debtMint,
      collateralMint,
      debtAsset,
      owner,
      leveragePosition,
      amount: marginRaw.toString(),
      ownerDebtAccount: ownerDebtAta,
    });
    const repayIxs = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ...setupBase,
      ...repayTx.instructions,
      createCloseAccountInstruction(
        ownerWsol,
        owner,
        owner,
        [],
        TOKEN_PROGRAM_ID
      ),
    ];
    const repaySim = await simulateOk(repayIxs);
    if (!repaySim.ok) {
      const tail = repaySim.logs.slice(-3).join(" | ");
      throw new Error(
        sim.needsIncomeRoll || repaySim.needsIncomeRoll
          ? "Market income epoch needs rollover — retry in a moment."
          : /insufficient funds|0x1\b/i.test(tail)
            ? "Not enough balance to pay this amount against the debt."
            : "This deposit can't grow the position. Initial margin applies to the whole position, so add more." +
              (tail ? ` ${tail}` : "")
      );
    }
    ixs = repayIxs;
    debtAmount = BigInt(0);
    repaidDebt = true;
    sim = repaySim;
  }
  if (!sim.ok) {
    const tip = sim.settlement
      ? "This size pushes the pool price through zero. Try a smaller deposit."
      : sim.needsIncomeRoll
      ? "Market income epoch needs rollover — retry in a moment."
      : sim.logs.slice(-8).join(" | ") || "Add simulation failed";
    throw new Error(tip);
  }

  if (params.simulateOnly) {
    return {
      sigs: [],
      positionId: positionId.toBase58(),
      leveragePosition: leveragePosition.toBase58(),
      debtRaw: debtAmount,
      marginRaw,
      leverage: sliceLev,
      repaidDebt,
      simulated: true,
    };
  }

  const signature = await sendLegacy(connection, wallet, ixs, [], 400_000, {
    settle: "sent",
    skipPreflight: true,
    blockhash: sim.blockhash,
  });

  const priorShares = BigInt(
    (pos as { debtShares?: { toString(): string } }).debtShares?.toString?.() ?? "0"
  );
  const indexNad = BigInt(
    debtAsset === "quote"
      ? (market.debt as { quoteBorrowIndexNad?: { toString(): string } })
          .quoteBorrowIndexNad?.toString?.() ?? "1000000000"
      : (market.debt as { baseBorrowIndexNad?: { toString(): string } })
          .baseBorrowIndexNad?.toString?.() ?? "1000000000"
  );
  const priorDebt =
    priorShares > BigInt(0)
      ? (priorShares * indexNad) / BigInt(1_000_000_000)
      : BigInt(0);
  const liveDebt = repaidDebt
    ? priorDebt > marginRaw
      ? priorDebt - marginRaw
      : BigInt(0)
    : priorDebt + debtAmount;
  const collateralRaw = BigInt(
    (pos as { collateralAmount?: { toString(): string } }).collateralAmount?.toString?.() ??
      "0"
  );

  return {
    sigs: [signature],
    positionId: positionId.toBase58(),
    leveragePosition: leveragePosition.toBase58(),
    debtRaw: liveDebt,
    collateralRaw:
      collateralRaw && collateralRaw > BigInt(0) ? collateralRaw : undefined,
    marginRaw,
    leverage: sliceLev,
    repaidDebt,
  };
}

/** Owner-signed full close of a Dusk leverage position. Residual = debt token. */
export async function sendDuskCloseLeverageTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  direction: "long" | "short";
  positionId: PublicKey;
  slippagePercent?: number;
}): Promise<{ signature: string; receivedUi?: number; receivedSymbol?: "SOL" | "TOKEN" }> {
  const {
    connection,
    wallet,
    snapshot,
    direction,
    positionId,
    slippagePercent = 5,
  } = params;
  const owner = wallet.publicKey;
  const dusk = duskFor(connection, wallet);
  await ensureDuskIncomeEpochsRolled({
    connection,
    wallet,
    market: snapshot.pair,
  });
  const market = await dusk.get.market(snapshot.pair);
  const baseMint = asPubkey(market.baseSide.assetMint);
  const quoteMint = asPubkey(market.quoteSide.assetMint);
  const projectIsBase = baseMint.equals(snapshot.projectMint);
  const debtAsset: "base" | "quote" =
    direction === "long"
      ? projectIsBase
        ? "quote"
        : "base"
      : projectIsBase
        ? "base"
        : "quote";
  const debtMint = debtAsset === "base" ? baseMint : quoteMint;
  const collateralMint = debtAsset === "base" ? quoteMint : baseMint;

  const ownerDebtAta = getAssociatedTokenAddressSync(
    debtMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const ownerWsol = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const setup: TransactionInstruction[] = [];
  const cleanup: TransactionInstruction[] = [];
  if (!(await connection.getAccountInfo(ownerDebtAta))) {
    setup.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerDebtAta,
        owner,
        debtMint,
        TOKEN_PROGRAM_ID
      )
    );
  }

  const [leveragePosition] = deriveLeveragePositionAddress(
    snapshot.pair,
    owner,
    positionId
  );

  // Underwater longs fail close with InsufficientAmount (0x1798) when the
  // collateral→debt swap can't cover indexed debt. Prepay the shortfall from
  // the wallet, then close so the AMM only needs to cover the remainder.
  const pos = await dusk.get.leveragePosition(leveragePosition);
  const collRaw = BigInt(
    (pos as { collateralAmount?: { toString(): string } }).collateralAmount?.toString?.() ??
      "0"
  );
  const debtShares = BigInt(
    (pos as { debtShares?: { toString(): string } }).debtShares?.toString?.() ??
      "0"
  );
  const debtPrincipal = BigInt(
    (pos as { debtPrincipal?: { toString(): string } }).debtPrincipal?.toString?.() ??
      "0"
  );
  const indexNad = BigInt(
    debtAsset === "quote"
      ? (market.debt as { quoteBorrowIndexNad?: { toString(): string } })
          .quoteBorrowIndexNad?.toString?.() ?? "1000000000"
      : (market.debt as { baseBorrowIndexNad?: { toString(): string } })
          .baseBorrowIndexNad?.toString?.() ?? "1000000000"
  );
  const debtRaw =
    debtShares > BigInt(0)
      ? (debtShares * indexNad) / BigInt(1_000_000_000)
      : debtPrincipal;

  let predictedNetOut = BigInt(0);
  if (collRaw > BigInt(0)) {
    try {
      const quote = await dusk.get.previewSwap({
        market: snapshot.pair,
        assetInMint: collateralMint,
        assetOutMint: debtMint,
        exactAssetIn: new BN(collRaw.toString()),
      });
      predictedNetOut = bn(quote.netAmountOut);
    } catch (e) {
      console.warn("[dusk] close previewSwap", e);
    }
  }

  // Longs and shorts are never topped up from the wallet once the
  // collateral swap cannot cover the debt. A keeper closes it; the owner
  // adds margin to keep it open. A small SOL pad still covers a slippage
  // haircut when the raw quote already clears the debt.
  if (predictedNetOut > BigInt(0) && debtRaw > predictedNetOut) {
    throw new Error(
      debtMint.equals(NATIVE_MINT)
        ? "This long is past liquidation. A keeper closes it — you don't pay SOL. Add margin if you want to keep it open."
        : "This short is past liquidation. A keeper closes it — you don't pay tokens. Add margin if you want to keep it open."
    );
  }
  const slipBps = BigInt(
    Math.min(5000, Math.max(50, Math.round(slippagePercent * 100)))
  );
  const conservativeOut =
    (predictedNetOut * (BigInt(10000) - slipBps)) / BigInt(10000);
  const pad = debtRaw / BigInt(200) + BigInt(10_000); // 0.5% + dust
  const shortfall =
    debtMint.equals(NATIVE_MINT) &&
    debtRaw <= predictedNetOut &&
    debtRaw > conservativeOut
      ? debtRaw - conservativeOut + pad
      : BigInt(0);

  const repayIxs: TransactionInstruction[] = [];
  if (shortfall > BigInt(0)) {
    console.info("[dusk] close prepay shortfall", {
      debtRaw: debtRaw.toString(),
      predictedNetOut: predictedNetOut.toString(),
      shortfall: shortfall.toString(),
    });
    setup.push(
      SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: ownerDebtAta,
        lamports: Number(shortfall),
      })
    );
    setup.push(createSyncNativeInstruction(ownerDebtAta));
    const repayTx = await dusk.write.repayLeverageTransaction({
      market: snapshot.pair,
      positionOwner: owner,
      positionId,
      debtMint,
      collateralMint,
      debtAsset,
      owner,
      leveragePosition,
      amount: shortfall.toString(),
      ownerDebtAccount: ownerDebtAta,
    });
    repayIxs.push(...repayTx.instructions);
  }

  const closeTx = await dusk.write.closeLeverageTransaction({
    market: snapshot.pair,
    positionOwner: owner,
    positionId,
    debtMint,
    collateralMint,
    debtAsset,
    owner,
    leveragePosition,
    ownerDebtAccount: ownerDebtAta,
    // Underwater after prepay may still net ~0; allow dust residual.
    minAmountOut: "0",
  });

  // Long residual is WSOL — always unwrap to native SOL in the same tx.
  // Never leave wrapped SOL in the wallet.
  if (debtMint.equals(NATIVE_MINT) || collateralMint.equals(NATIVE_MINT)) {
    // Ensure ATA exists so close can credit it, then close it after.
    if (!(await connection.getAccountInfo(ownerWsol))) {
      setup.push(
        createAssociatedTokenAccountIdempotentInstruction(
          owner,
          ownerWsol,
          owner,
          NATIVE_MINT,
          TOKEN_PROGRAM_ID
        )
      );
    }
    cleanup.push(
      createCloseAccountInstruction(ownerWsol, owner, owner, [], TOKEN_PROGRAM_ID)
    );
  }

  let tokBefore = BigInt(0);
  const solBefore = await connection.getBalance(owner, "confirmed");
  if (!debtMint.equals(NATIVE_MINT)) {
    try {
      tokBefore = BigInt(
        (await connection.getTokenAccountBalance(ownerDebtAta)).value.amount
      );
    } catch {
      tokBefore = BigInt(0);
    }
  }

  let closeFeeSol = 0;
  if (predictedNetOut > debtRaw) {
    const residual = predictedNetOut - debtRaw;
    if (debtMint.equals(NATIVE_MINT)) {
      closeFeeSol = Number(residual) / 1e9;
    } else {
      const dec = snapshot.projectTokenDecimals || 9;
      closeFeeSol =
        (Number(residual) / 10 ** dec) * Math.max(snapshot.spotPriceSol, 0);
    }
  }
  const closeFeeIx = overlayFeeIx(owner, closeFeeSol);

  const signature = await sendLegacy(connection, wallet, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ...setup,
    ...repayIxs,
    ...closeTx.instructions,
    ...cleanup,
    ...(closeFeeIx ? [closeFeeIx] : []),
  ]);

  // Belt-and-suspenders: if anything left WSOL behind, unwrap in a follow-up.
  try {
    await unwrapWsolAta({ connection, wallet });
  } catch (e) {
    console.warn("[dusk] post-close WSOL unwrap", e);
  }

  let receivedUi: number | undefined;
  const receivedSymbol: "SOL" | "TOKEN" = debtMint.equals(NATIVE_MINT)
    ? "SOL"
    : "TOKEN";
  if (debtMint.equals(NATIVE_MINT)) {
    const solAfter = await connection.getBalance(owner, "confirmed");
    // Net of fees (~few thousand lamports) — residual equity in native SOL.
    const delta = solAfter - solBefore;
    if (delta > 5000) receivedUi = delta / 1e9;
  } else {
    try {
      const after = BigInt(
        (await connection.getTokenAccountBalance(ownerDebtAta)).value.amount
      );
      const delta = after > tokBefore ? after - tokBefore : BigInt(0);
      receivedUi = Number(delta) / 10 ** (snapshot.projectTokenDecimals || 9);
    } catch {
      /* ignore */
    }
  }

  return { signature, receivedUi, receivedSymbol };
}

/**
 * Dusk V2 public borrow — isolated from leverage.
 * Posts project-token collateral, borrows quote (SOL) into the wallet.
 * One Phantom signature: depositCollateral + borrow.
 */
export async function sendDuskBorrowTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  collateralTokenUi: number;
  borrowSolUi: number;
}): Promise<{
  signature: string;
  positionId: string;
  borrowPosition: string;
  addedCollateralRaw: bigint;
  borrowedSolUi: number;
}> {
  const { connection, wallet, snapshot, collateralTokenUi, borrowSolUi } =
    params;
  const owner = wallet.publicKey;
  if (!(collateralTokenUi > 0)) throw new Error("Enter collateral amount");
  if (!(borrowSolUi > 0)) throw new Error("Borrow amount too small");

  await ensureDuskIncomeEpochsRolled({
    connection,
    wallet,
    market: snapshot.pair,
  });
  const dusk = duskFor(connection, wallet);
  const market = await dusk.get.market(snapshot.pair);
  const baseMint = asPubkey(market.baseSide.assetMint);
  const quoteMint = asPubkey(market.quoteSide.assetMint);
  const projectMint = snapshot.projectMint;
  const projectIsBase = baseMint.equals(projectMint);
  const collateralMint = projectMint;
  const debtMint = projectIsBase ? quoteMint : baseMint;
  if (!debtMint.equals(NATIVE_MINT)) {
    throw new Error("Borrow SOL only is supported (quote/base must be wSOL)");
  }

  const collRaw = BigInt(
    Math.floor(collateralTokenUi * 10 ** snapshot.projectTokenDecimals)
  );
  const borrowRaw = BigInt(Math.floor(borrowSolUi * 1e9));
  if (collRaw <= BigInt(0) || borrowRaw <= BigInt(0)) {
    throw new Error("Amounts too small");
  }

  const positionId = Keypair.generate().publicKey;
  const [borrowPosition] = deriveBorrowPositionAddress(
    snapshot.pair,
    owner,
    positionId
  );

  const setup: TransactionInstruction[] = [];
  const ownerCollAta = getAssociatedTokenAddressSync(
    collateralMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const ownerDebtAta = getAssociatedTokenAddressSync(
    debtMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  if (!(await connection.getAccountInfo(ownerDebtAta))) {
    setup.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerDebtAta,
        owner,
        debtMint,
        TOKEN_PROGRAM_ID
      )
    );
  }

  const depositIx = await dusk.write.depositCollateralInstruction({
    market: snapshot.pair,
    owner,
    positionId,
    borrowPosition,
    assetMint: collateralMint,
    ownerAssetAccount: ownerCollAta,
    depositAmount: collRaw.toString(),
  });
  const borrowIx = await dusk.write.buildBorrowInstruction({
    market: snapshot.pair,
    owner,
    positionId,
    borrowPosition,
    debtAssetMint: debtMint,
    collateralAssetMint: collateralMint,
    borrowAmount: borrowRaw.toString(),
    minDebtAmountOut: "1",
    ownerDebtAccount: ownerDebtAta,
  });

  const borrowFee = overlayFeeIx(
    owner,
    collateralTokenUi * Math.max(snapshot.spotPriceSol, 0)
  );
  const signature = await sendLegacy(connection, wallet, [
    ...(borrowFee ? [borrowFee] : []),
    ...setup,
    depositIx,
    borrowIx,
  ]);

  return {
    signature,
    positionId: positionId.toBase58(),
    borrowPosition: borrowPosition.toBase58(),
    addedCollateralRaw: collRaw,
    borrowedSolUi: Number(borrowRaw) / 1e9,
  };
}

export type DuskBorrowDebtSide = "base" | "quote";

/**
 * Resolve live Dusk public-borrow debt atoms (incl. interest) from the position.
 * Detects base vs quote debt so closes work for either collateral/debt orientation.
 */
export async function resolveDuskBorrowDebt(params: {
  connection: Connection;
  wallet: AnchorWallet;
  market: PublicKey | string;
  owner: PublicKey;
  positionId: PublicKey;
}): Promise<{ side: DuskBorrowDebtSide; debtRaw: bigint; debtUi: number; decimals: number }> {
  const dusk = duskFor(params.connection, params.wallet);
  const marketPk =
    params.market instanceof PublicKey
      ? params.market
      : new PublicKey(params.market);
  const [borrowPosition] = deriveBorrowPositionAddress(
    marketPk,
    params.owner,
    params.positionId
  );
  const [pos, market] = await Promise.all([
    dusk.get.borrowPosition(borrowPosition),
    dusk.get.market(marketPk),
  ]);
  const quoteShares = BigInt(
    (pos as { fixedQuoteShares?: { toString(): string } }).fixedQuoteShares?.toString?.() ??
      "0"
  );
  const baseShares = BigInt(
    (pos as { fixedBaseShares?: { toString(): string } }).fixedBaseShares?.toString?.() ??
      "0"
  );
  const quoteIndex = BigInt(
    (market.debt as { quoteBorrowIndexNad?: { toString(): string } })
      .quoteBorrowIndexNad?.toString?.() ?? "1000000000"
  );
  const baseIndex = BigInt(
    (market.debt as { baseBorrowIndexNad?: { toString(): string } })
      .baseBorrowIndexNad?.toString?.() ?? "1000000000"
  );
  const quotePrincipal = BigInt(
    (pos as { fixedQuotePrincipal?: { toString(): string } }).fixedQuotePrincipal?.toString?.() ??
      "0"
  );
  const basePrincipal = BigInt(
    (pos as { fixedBasePrincipal?: { toString(): string } }).fixedBasePrincipal?.toString?.() ??
      "0"
  );
  const quoteDebt =
    quoteShares > BigInt(0)
      ? (quoteShares * quoteIndex) / BigInt(1_000_000_000)
      : quotePrincipal;
  const baseDebt =
    baseShares > BigInt(0)
      ? (baseShares * baseIndex) / BigInt(1_000_000_000)
      : basePrincipal;
  // Prefer the side with outstanding debt; quote (SOL) is the common UI path.
  if (quoteDebt > BigInt(0) && quoteDebt >= baseDebt) {
    return { side: "quote", debtRaw: quoteDebt, debtUi: Number(quoteDebt) / 1e9, decimals: 9 };
  }
  if (baseDebt > BigInt(0)) {
    const decimals = Number(market.baseSide.assetDecimals ?? 9);
    return {
      side: "base",
      debtRaw: baseDebt,
      debtUi: Number(baseDebt) / 10 ** decimals,
      decimals,
    };
  }
  return { side: "quote", debtRaw: BigInt(0), debtUi: 0, decimals: 9 };
}

/** @deprecated Prefer resolveDuskBorrowDebt — quote/SOL debt UI helper. */
export async function resolveDuskBorrowDebtSolUi(params: {
  connection: Connection;
  wallet: AnchorWallet;
  market: PublicKey | string;
  owner: PublicKey;
  positionId: PublicKey;
}): Promise<number> {
  const d = await resolveDuskBorrowDebt(params);
  if (d.side !== "quote") return 0;
  return d.debtUi;
}

/**
 * Public borrow with SOL collateral → project-token debt.
 * Uses the base-side daily borrow bucket (independent of quote/SOL budget).
 * Isolated from leverage — separate PDA.
 */
export async function sendDuskBorrowAgainstSolTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  collateralSolUi: number;
  borrowTokenUi: number;
}): Promise<{
  signature: string;
  positionId: string;
  borrowPosition: string;
  addedCollateralRaw: bigint;
  borrowedTokenUi: number;
  debtRaw: bigint;
}> {
  const { connection, wallet, snapshot, collateralSolUi, borrowTokenUi } = params;
  const owner = wallet.publicKey;
  if (!(collateralSolUi > 0)) throw new Error("Enter SOL collateral");
  if (!(borrowTokenUi > 0)) throw new Error("Borrow amount too small");

  const dusk = duskFor(connection, wallet);
  const market = await dusk.get.market(snapshot.pair);
  const baseMint = asPubkey(market.baseSide.assetMint);
  const quoteMint = asPubkey(market.quoteSide.assetMint);
  const projectMint = snapshot.projectMint;
  const projectIsBase = baseMint.equals(projectMint);
  const collateralMint = NATIVE_MINT;
  const debtMint = projectMint;
  if (!quoteMint.equals(NATIVE_MINT) && !baseMint.equals(NATIVE_MINT)) {
    throw new Error("Market has no WSOL side");
  }
  if (!projectIsBase && !baseMint.equals(NATIVE_MINT)) {
    // Standard Tales markets: project=base, SOL=quote.
  }

  const collRaw = BigInt(Math.floor(collateralSolUi * 1e9));
  const borrowRaw = BigInt(
    Math.floor(borrowTokenUi * 10 ** snapshot.projectTokenDecimals)
  );
  if (collRaw <= BigInt(0) || borrowRaw <= BigInt(0)) {
    throw new Error("Amounts too small");
  }

  const positionId = Keypair.generate().publicKey;
  const [borrowPosition] = deriveBorrowPositionAddress(
    snapshot.pair,
    owner,
    positionId
  );

  const setup: TransactionInstruction[] = [];
  const ownerCollAta = getAssociatedTokenAddressSync(
    collateralMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const ownerDebtAta = getAssociatedTokenAddressSync(
    debtMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  if (!(await connection.getAccountInfo(ownerCollAta))) {
    setup.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerCollAta,
        owner,
        collateralMint,
        TOKEN_PROGRAM_ID
      )
    );
  }
  if (!(await connection.getAccountInfo(ownerDebtAta))) {
    setup.push(
      createAssociatedTokenAccountIdempotentInstruction(
        owner,
        ownerDebtAta,
        owner,
        debtMint,
        TOKEN_PROGRAM_ID
      )
    );
  }
  // Wrap SOL into wSOL for collateral deposit.
  {
    let existing = BigInt(0);
    try {
      existing = BigInt(
        (await connection.getTokenAccountBalance(ownerCollAta)).value.amount
      );
    } catch {
      existing = BigInt(0);
    }
    const need = collRaw > existing ? collRaw - existing : BigInt(0);
    if (need > BigInt(0)) {
      setup.push(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: ownerCollAta,
          lamports: Number(need),
        })
      );
      setup.push(createSyncNativeInstruction(ownerCollAta));
    }
  }

  const depositIx = await dusk.write.depositCollateralInstruction({
    market: snapshot.pair,
    owner,
    positionId,
    borrowPosition,
    assetMint: collateralMint,
    ownerAssetAccount: ownerCollAta,
    depositAmount: collRaw.toString(),
  });
  const borrowIx = await dusk.write.buildBorrowInstruction({
    market: snapshot.pair,
    owner,
    positionId,
    borrowPosition,
    debtAssetMint: debtMint,
    collateralAssetMint: collateralMint,
    borrowAmount: borrowRaw.toString(),
    minDebtAmountOut: "1",
    ownerDebtAccount: ownerDebtAta,
  });

  const borrowFee = overlayFeeIx(owner, collateralSolUi);
  const signature = await sendLegacy(connection, wallet, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ...(borrowFee ? [borrowFee] : []),
    ...setup,
    depositIx,
    borrowIx,
  ]);

  return {
    signature,
    positionId: positionId.toBase58(),
    borrowPosition: borrowPosition.toBase58(),
    addedCollateralRaw: collRaw,
    borrowedTokenUi: Number(borrowRaw) / 10 ** snapshot.projectTokenDecimals,
    debtRaw: borrowRaw,
  };
}

/**
 * Close a Dusk borrow: repay debt (base or quote), then withdraw all collateral.
 * One Phantom signature. Isolated from leverage — separate PDA.
 */
export async function sendDuskCloseBorrowTx(params: {
  connection: Connection;
  wallet: AnchorWallet;
  snapshot: OmnipairPoolSnapshot;
  positionId: PublicKey;
  /** Indexed debt in SOL UI — used to size the repay wrap. Optional; fetched on-chain when missing. */
  debtSolUi?: number;
  /** Raw debt atoms from local open record — floor/fallback only. */
  debtRaw?: string;
}): Promise<{ signature: string }> {
  const { connection, wallet, snapshot, positionId } = params;
  const owner = wallet.publicKey;
  const dusk = duskFor(connection, wallet);
  const market = await dusk.get.market(snapshot.pair);
  const baseMint = asPubkey(market.baseSide.assetMint);
  const quoteMint = asPubkey(market.quoteSide.assetMint);

  const [borrowPosition] = deriveBorrowPositionAddress(
    snapshot.pair,
    owner,
    positionId
  );

  // Live debt side + amount (includes interest). Hints are floors only.
  let side: DuskBorrowDebtSide = "quote";
  let debtRaw = BigInt(0);
  let decimals = 9;
  try {
    const live = await resolveDuskBorrowDebt({
      connection,
      wallet,
      market: snapshot.pair,
      owner,
      positionId,
    });
    side = live.side;
    debtRaw = live.debtRaw;
    decimals = live.decimals;
  } catch {
    /* fall through to hints */
  }
  if (params.debtRaw && BigInt(params.debtRaw) > debtRaw) {
    debtRaw = BigInt(params.debtRaw);
  }
  if (
    debtRaw <= BigInt(0) &&
    typeof params.debtSolUi === "number" &&
    params.debtSolUi > 0
  ) {
    debtRaw = BigInt(Math.floor(params.debtSolUi * 1e9));
    side = "quote";
    decimals = 9;
  }
  if (debtRaw <= BigInt(0)) {
    throw new Error("Could not resolve borrow debt to repay — refresh and retry");
  }

  const debtMint = side === "quote" ? quoteMint : baseMint;
  // Collateral is the other asset; withdrawAll returns both vaults anyway.
  const collateralMint = side === "quote" ? baseMint : quoteMint;

  const ownerDebtAta = getAssociatedTokenAddressSync(
    debtMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const ownerCollAta = getAssociatedTokenAddressSync(
    collateralMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const ownerBaseAta = getAssociatedTokenAddressSync(
    baseMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );
  const ownerQuoteAta = getAssociatedTokenAddressSync(
    quoteMint,
    owner,
    false,
    TOKEN_PROGRAM_ID
  );

  const setup: TransactionInstruction[] = [];
  for (const [mint, ata] of [
    [debtMint, ownerDebtAta],
    [collateralMint, ownerCollAta],
    [baseMint, ownerBaseAta],
    [quoteMint, ownerQuoteAta],
  ] as const) {
    if (!(await connection.getAccountInfo(ata))) {
      setup.push(
        createAssociatedTokenAccountIdempotentInstruction(
          owner,
          ata,
          owner,
          mint,
          TOKEN_PROGRAM_ID
        )
      );
    }
  }

  // Pad repay slightly for interest accrual between quote and land.
  const pad = debtRaw / BigInt(500) + BigInt(1); // ~0.2% + 1 atom
  const repayRaw = debtRaw + pad;
  if (debtMint.equals(NATIVE_MINT) && repayRaw > BigInt(0)) {
    let existing = BigInt(0);
    try {
      existing = BigInt(
        (await connection.getTokenAccountBalance(ownerDebtAta)).value.amount
      );
    } catch {
      existing = BigInt(0);
    }
    const need = repayRaw > existing ? repayRaw - existing : BigInt(0);
    if (need > BigInt(0)) {
      setup.push(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: ownerDebtAta,
          lamports: Number(need),
        })
      );
      setup.push(createSyncNativeInstruction(ownerDebtAta));
    }
  }

  const repayIx = await dusk.write.repayInstruction({
    market: snapshot.pair,
    owner,
    positionId,
    borrowPosition,
    debtAssetMint: debtMint,
    collateralAssetMint: collateralMint,
    ownerDebtAccount: ownerDebtAta,
    repayAmount: repayRaw.toString(),
  });
  const withdrawIx = await dusk.write.withdrawAllCollateralInstruction({
    market: snapshot.pair,
    owner,
    positionId,
    borrowPosition,
    baseMint,
    quoteMint,
    ownerBaseAccount: ownerBaseAta,
    ownerQuoteAccount: ownerQuoteAta,
    minBaseOut: "0",
    minQuoteOut: "0",
  });

  const signature = await sendLegacy(connection, wallet, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ...setup,
    repayIx,
    withdrawIx,
  ]);
  return { signature };
}

export type DuskCloseQuote = import("./omnipairLending").ClosePositionQuote & {
  /** Posted margin in settlement units (SOL for long, TOKEN for short). */
  marginCostUi: number;
  /** (receive − marginCost) in USD — same basis as Phantom residual. */
  realizedPnlUsd: number;
  /**
   * `pda` is previewSwap against the live leverage account.
   * `sync` reconstructs from the stored margin and can show 0 on a short
   * that actually credits tokens.
   */
  quotedFrom?: "pda" | "sync";
};

function duskClosePnlUsd(params: {
  direction: "long" | "short";
  receiveUi: number;
  marginCostUi: number;
  markSpotSol: number;
  solUsd: number;
}): number {
  const { direction, receiveUi, marginCostUi, markSpotSol, solUsd } = params;
  if (!(solUsd > 0)) return 0;
  if (direction === "long") {
    return (receiveUi - marginCostUi) * solUsd;
  }
  // Short residual is project tokens; cost basis is token margin.
  const spot = markSpotSol > 0 ? markSpotSol : 0;
  return (receiveUi - marginCostUi) * spot * solUsd;
}

/**
 * Sync close preview for Dusk leverage.
 * Uses **cash** reserves (not virtual) so impact matches thin books, and never
 * invents profit via an optimistic virtual CPMM. Prefer `quoteDuskCloseLive`
 * when a positionId is available — that path uses previewSwap + live debt.
 */
export function quoteDuskCloseFromPosition(params: {
  direction: "long" | "short";
  leverage: number;
  marginUi: number;
  entrySpotSol: number;
  collateralRaw?: string;
  debtRaw?: string;
  snapshot: OmnipairPoolSnapshot;
  slippagePercent?: number;
  solUsd: number;
  totalSupply?: number;
  /** Live UI spot — pool snapshot spot is sometimes 0/stale on first paint. */
  markSpotSol?: number;
}): DuskCloseQuote {
  const {
    direction,
    leverage,
    marginUi,
    entrySpotSol,
    snapshot,
    slippagePercent = 8,
    solUsd,
    totalSupply = 1_000_000_000,
  } = params;
  const dec = snapshot.projectTokenDecimals || 9;
  const scale = 10 ** dec;
  const L = Math.max(1, leverage);
  const spot = Math.max(
    params.markSpotSol ?? 0,
    snapshot.spotPriceSol ?? 0,
    entrySpotSol > 0 ? entrySpotSol : 0,
    0
  );
  const markSpotSol = spot;
  const markPriceUsd = markSpotSol * solUsd;
  const markMcapUsd = markPriceUsd * totalSupply;
  // Dusk close fees are market swap fees only — no site platform skim on close.
  const swapFeeBps = snapshot.swapFeeBps ?? OMNIPAIR_SWAP_FEE_BPS;
  const feeRate = swapFeeBps / 10_000;

  let collProjUi = 0;
  let collSolUi = 0;
  let debtSolUi = 0;
  let debtProjUi = 0;

  // Accept debt/coll independently — open stores debtRaw but often not coll.
  if (params.debtRaw) {
    if (direction === "long") {
      debtSolUi = Number(BigInt(params.debtRaw)) / 1e9;
    } else {
      debtProjUi = Number(BigInt(params.debtRaw)) / scale;
    }
  }
  if (params.collateralRaw) {
    if (direction === "long") {
      collProjUi = Number(BigInt(params.collateralRaw)) / scale;
    } else {
      collSolUi = Number(BigInt(params.collateralRaw)) / 1e9;
    }
  }

  if (direction === "long") {
    if (!(debtSolUi > 0)) debtSolUi = marginUi * Math.max(0, L - 1);
    if (!(collProjUi > 0)) {
      const px = entrySpotSol > 0 ? entrySpotSol : spot;
      collProjUi = px > 0 ? (marginUi * L) / px : 0;
    }
  } else {
    if (!(debtProjUi > 0)) debtProjUi = marginUi * Math.max(0, L - 1);
    if (!(collSolUi > 0)) {
      const px = entrySpotSol > 0 ? entrySpotSol : spot;
      collSolUi = px > 0 ? marginUi * L * px : 0;
    }
  }

  // Cash book for impact — virtuals understate exit drag on thin Dusk markets.
  const cashSol =
    Number(snapshot.reserveSolRaw ?? snapshot.virtualReserveSolRaw ?? 0) / 1e9;
  const cashTok =
    Number(
      snapshot.reserveProjectRaw ?? snapshot.virtualReserveProjectRaw ?? 0
    ) / scale;

  if (direction === "short") {
    let tokensFromColl = 0;
    let impactPct = 0;
    if (collSolUi > 0 && cashSol > 0 && cashTok > 0) {
      const dxNet = collSolUi * (1 - feeRate);
      tokensFromColl = (dxNet * cashTok) / (cashSol + dxNet);
      const midTok = markSpotSol > 0 ? collSolUi / markSpotSol : 0;
      impactPct =
        midTok > 0
          ? Math.max(0, ((midTok - tokensFromColl) / midTok) * 100)
          : 0;
    } else if (collSolUi > 0 && markSpotSol > 0) {
      // No cash depth — mid minus fee only (still no phantom profit).
      tokensFromColl = (collSolUi / markSpotSol) * (1 - feeRate);
    }
    // Sync book is a fallback only. The close modal ignores it for Dusk
    // positions and waits for the PDA quote, which is signed.
    const residualTok = Math.max(0, tokensFromColl - debtProjUi);
    const slipFactor = 1 + Math.max(0.5, slippagePercent) / 100;
    const minResidualTok = Math.max(
      0,
      tokensFromColl / slipFactor - debtProjUi
    );
    const realizedPnlUsd = duskClosePnlUsd({
      direction: "short",
      receiveUi: residualTok,
      marginCostUi: marginUi,
      markSpotSol,
      solUsd,
    });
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
      swapFeeUi: collSolUi * feeRate,
      priceImpactPct: impactPct,
      markSpotSol,
      markPriceUsd,
      markMcapUsd,
      singleSignatureLikely: true,
      marginCostUi: marginUi,
      realizedPnlUsd,
      quotedFrom: "sync",
    };
  }

  // Long: sell collateral tokens → SOL on cash book, residual = SOL − debt.
  let grossSol = 0;
  let impactPct = 0;
  if (collProjUi > 0 && cashTok > 0 && cashSol > 0) {
    const dxNet = collProjUi * (1 - feeRate);
    grossSol = (dxNet * cashSol) / (cashTok + dxNet);
    const midSol = markSpotSol * collProjUi;
    impactPct =
      midSol > 0 ? Math.max(0, ((midSol - grossSol) / midSol) * 100) : 0;
  } else if (collProjUi > 0 && markSpotSol > 0) {
    grossSol = collProjUi * markSpotSol * (1 - feeRate);
  }
  const slipFactor = 1 + Math.max(0.5, slippagePercent) / 100;
  const minGrossSol = grossSol / slipFactor;
  const receiveUi = grossSol - debtSolUi;
  const minReceiveUi = minGrossSol - debtSolUi;
  const realizedPnlUsd = duskClosePnlUsd({
    direction: "long",
    receiveUi,
    marginCostUi: marginUi,
    markSpotSol,
    solUsd,
  });
  return {
    direction,
    collateralUi: collProjUi,
    collateralSymbol: "TOKEN",
    debtUi: debtSolUi,
    debtSymbol: "SOL",
    receiveUi,
    minReceiveUi,
    receiveSymbol: "SOL",
    grossSwapOutUi: grossSol > 0 ? grossSol : receiveUi + debtSolUi,
    swapFeeBps,
    swapFeeUi: grossSol * feeRate,
    priceImpactPct: impactPct,
    markSpotSol,
    markPriceUsd,
    markMcapUsd,
    singleSignatureLikely: true,
    marginCostUi: marginUi,
    realizedPnlUsd,
    quotedFrom: "sync",
  };
}

/**
 * Authoritative Dusk close quote: live leverage PDA + `previewSwap`.
 * Matches what Phantom nets far better than the ideal margin×L CPMM.
 */
export async function quoteDuskCloseLive(params: {
  connection: Connection;
  wallet?: AnchorWallet | null;
  snapshot: OmnipairPoolSnapshot;
  direction: "long" | "short";
  positionId: string;
  owner: PublicKey;
  marginUi: number;
  leverage: number;
  entrySpotSol: number;
  slippagePercent?: number;
  solUsd: number;
  totalSupply?: number;
  markSpotSol?: number;
  /** Fallback when PDA fetch fails. */
  collateralRaw?: string;
  debtRaw?: string;
}): Promise<DuskCloseQuote> {
  const {
    connection,
    snapshot,
    direction,
    owner,
    marginUi,
    leverage,
    entrySpotSol,
    slippagePercent = 8,
    solUsd,
    totalSupply = 1_000_000_000,
  } = params;
  const fallback = () =>
    quoteDuskCloseFromPosition({
      direction,
      leverage,
      marginUi,
      entrySpotSol,
      collateralRaw: params.collateralRaw,
      debtRaw: params.debtRaw,
      snapshot,
      slippagePercent,
      solUsd,
      totalSupply,
      markSpotSol: params.markSpotSol,
    });

  try {
    const wallet = params.wallet ?? readOnlyWallet(connection);
    const dusk = duskFor(connection, wallet);
    const positionId = new PublicKey(params.positionId);
    const [leveragePosition] = deriveLeveragePositionAddress(
      snapshot.pair,
      owner,
      positionId
    );
    const [pos, market] = await Promise.all([
      dusk.get.leveragePosition(leveragePosition),
      dusk.get.market(snapshot.pair),
    ]);

    const collRaw = BigInt(
      (pos as { collateralAmount?: { toString(): string } }).collateralAmount?.toString?.() ??
        "0"
    );
    const debtShares = BigInt(
      (pos as { debtShares?: { toString(): string } }).debtShares?.toString?.() ??
        "0"
    );
    const debtPrincipal = BigInt(
      (pos as { debtPrincipal?: { toString(): string } }).debtPrincipal?.toString?.() ??
        "0"
    );
    const marginRaw = BigInt(
      (pos as { marginAmount?: { toString(): string } }).marginAmount?.toString?.() ??
        "0"
    );
    const multiplierBps = Number(
      (pos as { multiplierBps?: { toString(): string } }).multiplierBps?.toString?.() ??
        "0"
    );
    // debtAsset: 0 = base, 1 = quote (WSOL on our markets for longs).
    const debtAssetNum = Number(
      (pos as { debtAsset?: number }).debtAsset ?? (direction === "long" ? 1 : 0)
    );
    const baseMint = asPubkey(market.baseSide.assetMint);
    const quoteMint = asPubkey(market.quoteSide.assetMint);
    const debtIsQuote = debtAssetNum === 1;
    const debtMint = debtIsQuote ? quoteMint : baseMint;
    const collMint = debtIsQuote ? baseMint : quoteMint;
    const indexNad = BigInt(
      debtIsQuote
        ? (market.debt as { quoteBorrowIndexNad?: { toString(): string } })
            .quoteBorrowIndexNad?.toString?.() ?? "1000000000"
        : (market.debt as { baseBorrowIndexNad?: { toString(): string } })
            .baseBorrowIndexNad?.toString?.() ?? "1000000000"
    );
    const debtRaw =
      debtShares > BigInt(0)
        ? (debtShares * indexNad) / BigInt(1_000_000_000)
        : debtPrincipal;

    if (collRaw <= BigInt(0)) return fallback();

    const dec = snapshot.projectTokenDecimals || 9;
    const collDec = collMint.equals(NATIVE_MINT) ? 9 : dec;
    const debtDec = debtMint.equals(NATIVE_MINT) ? 9 : dec;
    const chainMarginUi =
      marginRaw > BigInt(0)
        ? Number(marginRaw) / 10 ** (direction === "long" ? 9 : dec)
        : 0;
    // Local margin often misses a second deposit. Debt at the stored
    // multiplier implies the levered margin; keep the larger of the two.
    const debtUiForMargin =
      Number(debtRaw) / 10 ** (debtMint.equals(NATIVE_MINT) ? 9 : dec);
    const impliedMarginUi =
      multiplierBps > 10_000 && debtUiForMargin > 0
        ? debtUiForMargin / (multiplierBps / 10_000 - 1)
        : 0;
    const marginCostUi = Math.max(chainMarginUi, marginUi, impliedMarginUi);

    let netOut = BigInt(0);
    let feeAtoms = BigInt(0);
    try {
      const quote = await dusk.get.previewSwap({
        market: snapshot.pair,
        assetInMint: collMint,
        assetOutMint: debtMint,
        exactAssetIn: new BN(collRaw.toString()),
      });
      netOut = bn(quote.netAmountOut);
      const feeField =
        (quote as { feeAmount?: { toString(): string } }).feeAmount ??
        (quote as { totalFeeAmount?: { toString(): string } }).totalFeeAmount;
      if (feeField != null) feeAtoms = bn(feeField);
    } catch (e) {
      console.warn("[dusk] close previewSwap failed — sync fallback", e);
      return fallback();
    }

    // Signed wallet delta. A short close credits T69 when the collateral
    // swap clears the debt; flooring at 0 showed "≈ 0" while Phantom
    // moved the real residual.
    const signedRaw = netOut - debtRaw;
    const receiveUi = Number(signedRaw) / 10 ** debtDec;
    const collUi = Number(collRaw) / 10 ** collDec;
    const debtUi = Number(debtRaw) / 10 ** debtDec;
    const grossOutUi = Number(netOut) / 10 ** debtDec;
    const spot = Math.max(
      params.markSpotSol ?? 0,
      snapshot.spotPriceSol ?? 0,
      entrySpotSol > 0 ? entrySpotSol : 0,
      0
    );
    const midOut =
      direction === "long"
        ? collUi * spot
        : spot > 0
          ? collUi / spot
          : 0;
    const impactPct =
      midOut > 0
        ? Math.max(0, ((midOut - grossOutUi) / midOut) * 100)
        : 0;
    const slipFactor = 1 + Math.max(0.5, slippagePercent) / 100;
    const minGross = grossOutUi / slipFactor;
    const minReceiveUi = minGross - debtUi;
    const swapFeeBps = snapshot.swapFeeBps ?? OMNIPAIR_SWAP_FEE_BPS;
    const swapFeeUi =
      feeAtoms > BigInt(0)
        ? Number(feeAtoms) / 10 ** debtDec
        : direction === "long"
          ? collUi * spot * (swapFeeBps / 10_000)
          : collUi * (swapFeeBps / 10_000);
    const markPriceUsd = spot * solUsd;
    const realizedPnlUsd = duskClosePnlUsd({
      direction,
      receiveUi,
      marginCostUi,
      markSpotSol: spot,
      solUsd,
    });

    return {
      direction,
      collateralUi: collUi,
      collateralSymbol: direction === "long" ? "TOKEN" : "SOL",
      debtUi,
      debtSymbol: direction === "long" ? "SOL" : "TOKEN",
      receiveUi,
      minReceiveUi,
      receiveSymbol: direction === "long" ? "SOL" : "TOKEN",
      grossSwapOutUi: grossOutUi,
      swapFeeBps,
      swapFeeUi,
      priceImpactPct: impactPct,
      markSpotSol: spot,
      markPriceUsd,
      markMcapUsd: markPriceUsd * totalSupply,
      singleSignatureLikely: true,
      marginCostUi,
      realizedPnlUsd,
      quotedFrom: "pda",
    };
  } catch (e) {
    console.warn("[dusk] quoteDuskCloseLive failed", e);
    return fallback();
  }
}

