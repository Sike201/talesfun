import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import type { CanonicalTradeRow, CanonicalTradeSide } from "./persistCanonicalTrade";
import {
  DUSK_PROGRAM_ID_DEVNET,
  DUSK_PROGRAM_ID_MAINNET,
  resolveDuskProgramId,
} from "./duskProgramId";
import { priceSolFromRawDecimals } from "./utils";

const WSOL = NATIVE_MINT.toBase58();

type TokenRow = {
  accountIndex?: number;
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string; decimals?: number };
};

/**
 * Dusk swaps, leverage opens/closes, and liquidations never match the V1
 * `swap` discriminator, so the feed skipped them. Read the program log and
 * the pool/trader balance changes instead.
 */
export function parseDuskActivityFromParsedTx(
  tx: ParsedTransactionWithMeta,
  params: { mint: string; market: string }
): CanonicalTradeRow | null {
  if (!tx.meta || tx.meta.err) return null;
  const logs = tx.meta.logMessages ?? [];
  const instructionNames = duskInstructionNames(logs, duskProgramIds());
  if (instructionNames.length === 0) return null;

  const action = duskAction(instructionNames);
  if (!action) return null;

  const payer = feePayer(tx);
  if (!payer) return null;

  const pre = tx.meta.preTokenBalances ?? [];
  const post = tx.meta.postTokenBalances ?? [];
  const userTok = tokenDelta(pre, post, payer, params.mint);
  const userWsol = tokenDelta(pre, post, payer, WSOL);
  const poolTok = tokenDelta(pre, post, params.market, params.mint);
  const poolWsol = tokenDelta(pre, post, params.market, WSOL);
  const fee = BigInt(tx.meta.fee ?? 0);
  const lamportDelta = lamportDeltaOfPayer(tx);
  const userSolOut = lamportDelta > BigInt(0) ? lamportDelta + fee : BigInt(0);
  const spent = lamportDelta < BigInt(0) ? -lamportDelta - fee : BigInt(0);
  const userSolIn = spent > BigInt(0) ? spent : BigInt(0);

  const solAbs = maxAbs([
    userSolIn,
    userSolOut,
    userWsol < BigInt(0) ? -userWsol : userWsol,
    poolWsol < BigInt(0) ? -poolWsol : poolWsol,
    largestAccountDecrease(pre, post, params.market, WSOL),
  ]);
  const tokAbs = maxAbs([
    userTok < BigInt(0) ? -userTok : userTok,
    poolTok < BigInt(0) ? -poolTok : poolTok,
    largestAccountDecrease(pre, post, params.market, params.mint),
  ]);
  if (solAbs <= BigInt(0) && tokAbs <= BigInt(0)) return null;

  const side = sideFor(action, userTok, poolTok);
  if (!side) return null;

  const decimals = decimalsOf(post, params.mint) || decimalsOf(pre, params.mint) || 9;
  const solRaw = solAbs.toString();
  const tokRaw = tokAbs.toString();
  const blockTime = tx.blockTime;
  return {
    mint: params.mint,
    signature: tx.transaction.signatures[0] ?? "",
    side,
    sol_amount_raw: solRaw,
    token_amount_raw: tokRaw,
    timestamp:
      typeof blockTime === "number"
        ? new Date(blockTime * 1000).toISOString()
        : new Date().toISOString(),
    wallet: payer,
    price_sol: priceSolFromRawDecimals(solRaw, tokRaw, decimals),
    source: "omnipair",
  };
}

/** Mainnet and devnet Dusk ids, plus whatever this deployment pins. */
function duskProgramIds(): string[] {
  return [
    ...new Set([
      DUSK_PROGRAM_ID_MAINNET,
      DUSK_PROGRAM_ID_DEVNET,
      resolveDuskProgramId(),
    ]),
  ];
}

/**
 * Instruction names logged by Dusk itself. Mainnet swaps are often inside a
 * Jupiter route, and those outer instructions must not decide the activity.
 */
function duskInstructionNames(logs: readonly string[], programIds: readonly string[]): string[] {
  const names: string[] = [];
  let depth = 0;
  let inDusk = false;
  for (const line of logs) {
    const invoke = /^Program (\S+) invoke/.exec(line);
    if (invoke) {
      if (!inDusk && programIds.includes(invoke[1])) {
        inDusk = true;
        depth = 1;
      } else if (inDusk) {
        depth += 1;
      }
      continue;
    }
    if (!inDusk) continue;
    if (
      line.startsWith("Program ") &&
      (line.includes(" success") || line.includes(" failed"))
    ) {
      depth -= 1;
      if (depth <= 0) inDusk = false;
      continue;
    }
    if (depth !== 1) continue;
    const name = line.split("Instruction: ")[1]?.trim();
    if (name) names.push(name);
  }
  return names;
}

function duskAction(names: readonly string[]): string | null {
  let action: string | null = null;
  for (const name of names) {
    if (
      name === "EmergencyLiquidation" ||
      name === "BeginFlashLiquidation" ||
      name === "SettleFlashLiquidation"
    ) {
      return "liquidate";
    }
    if (name === "OpenLeverage" || name === "IncreaseLeverage") action = "open";
    else if (name === "CloseLeverage") action = "close";
    else if (name === "Swap" && !action) action = "swap";
  }
  return action;
}

function sideFor(
  action: string,
  userTok: bigint,
  poolTok: bigint
): CanonicalTradeSide | null {
  if (action === "liquidate") return "liquidate";
  if (action === "swap") {
    if (poolTok < BigInt(0)) return "buy";
    if (poolTok > BigInt(0)) return "sell";
    return userTok > BigInt(0) ? "buy" : userTok < BigInt(0) ? "sell" : null;
  }
  if (action === "open") return userTok < BigInt(0) ? "short" : "long";
  if (action === "close") return userTok > BigInt(0) ? "close_short" : "close_long";
  return null;
}

function feePayer(tx: ParsedTransactionWithMeta): string | null {
  const key = tx.transaction.message.accountKeys[0] as
    | { pubkey?: { toBase58(): string } }
    | undefined;
  return key?.pubkey?.toBase58?.() ?? null;
}

function lamportDeltaOfPayer(tx: ParsedTransactionWithMeta): bigint {
  const pre = tx.meta?.preBalances?.[0] ?? 0;
  const post = tx.meta?.postBalances?.[0] ?? 0;
  return BigInt(post) - BigInt(pre);
}

function tokenDelta(
  pre: readonly TokenRow[],
  post: readonly TokenRow[],
  owner: string,
  mint: string
): bigint {
  return sumMint(post, owner, mint) - sumMint(pre, owner, mint);
}

function sumMint(rows: readonly TokenRow[], owner: string, mint: string): bigint {
  let total = BigInt(0);
  for (const row of rows) {
    if (row.owner !== owner || row.mint !== mint) continue;
    total += BigInt(row.uiTokenAmount?.amount ?? "0");
  }
  return total;
}

/** Largest drop on a single pool token account. Net pool SOL is often zero when collateral moves between vaults. */
function largestAccountDecrease(
  pre: readonly TokenRow[],
  post: readonly TokenRow[],
  owner: string,
  mint: string
): bigint {
  const before = new Map<number, bigint>();
  for (const row of pre) {
    if (row.owner !== owner || row.mint !== mint || row.accountIndex == null) continue;
    before.set(row.accountIndex, BigInt(row.uiTokenAmount?.amount ?? "0"));
  }
  let largest = BigInt(0);
  const seen = new Set<number>();
  for (const row of post) {
    if (row.owner !== owner || row.mint !== mint || row.accountIndex == null) continue;
    seen.add(row.accountIndex);
    const drop =
      (before.get(row.accountIndex) ?? BigInt(0)) -
      BigInt(row.uiTokenAmount?.amount ?? "0");
    if (drop > largest) largest = drop;
  }
  for (const [index, amount] of before) {
    if (seen.has(index) || amount <= largest) continue;
    largest = amount;
  }
  return largest;
}

function maxAbs(values: bigint[]): bigint {
  let best = BigInt(0);
  for (const value of values) {
    if (value > best) best = value;
  }
  return best;
}

function decimalsOf(rows: readonly TokenRow[], mint: string): number {
  for (const row of rows) {
    if (row.mint === mint && typeof row.uiTokenAmount?.decimals === "number") {
      return row.uiTokenAmount.decimals;
    }
  }
  return 0;
}
