import {
  PublicKey,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { BN, type Program } from "@coral-xyz/anchor";
import { TOTAL_FEE_BPS } from "@/types";
import { priceSolFromRaw } from "@/lib/utils";
import {
  calculateSolOut,
  calculateTokensOut,
  getFeeEscrowPDA,
  getMintAuthorityPDA,
  getPlatformPDA,
  getSolVaultPDA,
  getTokenStatePDA,
} from "@/lib/program";
import {
  lamportsFromSolUiSafe,
  maxBondingSellRaw,
  maxBuyGrossLamportsWithinInventory,
} from "@/lib/bondingCurveQuote";

/** Matches `create_token` initial virtual SOL (30 SOL). */
export const INITIAL_VIRTUAL_SOL_LAMPORTS = "30000000000";
/** Matches `VIRTUAL_TOKEN_RESERVE_INITIAL` on-chain. */
export const INITIAL_VIRTUAL_TOKEN_RAW = "1073000191000000000";
/** Matches `BONDING_CURVE_ALLOCATION` on-chain. */
export const INITIAL_REAL_TOKEN_RESERVE_RAW = "793100000000000000";

export type BondingSwapFill = {
  signature: string;
  side: "buy" | "sell";
  sol_amount_raw: string;
  token_amount_raw: string;
  price_sol: number;
  timestamp: string;
  /** Sell was cut down so the SOL out fits in the curve's tradable reserve. */
  capped?: boolean;
};

export type BondingBuyIxPreview = {
  sol_amount_raw: string;
  token_amount_raw: string;
  price_sol: number;
  amountUi: number;
};

type BondingProgram = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  methods: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  account: any;
};

function tradeAccountsFor(params: {
  mint: PublicKey;
  user: PublicKey;
  platformFeeRecipient: PublicKey;
}) {
  const { mint, user, platformFeeRecipient } = params;
  const [tokenState] = getTokenStatePDA(mint);
  const [solVault] = getSolVaultPDA(mint);
  const [feeEscrow] = getFeeEscrowPDA(mint);
  const [mintAuthority] = getMintAuthorityPDA(mint);
  const [platformPda] = getPlatformPDA();
  const tokenVault = getAssociatedTokenAddressSync(mint, solVault, true);
  const userTokenAccount = getAssociatedTokenAddressSync(mint, user, false);
  return {
    tokenState,
    mint,
    solVault,
    tokenVault,
    userTokenAccount,
    user,
    feeEscrow,
    mintAuthority,
    platform: platformPda,
    platformFeeRecipient,
    gammPoolPlaceholder: PublicKey.default,
    systemProgram: SystemProgram.programId,
    tokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
  };
}

function quoteBuyAgainstReserves(
  amountUi: number,
  virtualSolReserve: BN,
  virtualTokenReserve: BN,
  realTokRem: BN
): { solLamports: BN; outCapped: BN; minTokensOut: BN } {
  const buyLamportsStr = lamportsFromSolUiSafe(amountUi);
  if (buyLamportsStr == null) throw new Error("Invalid SOL amount");
  const solLamportsDesired = new BN(buyLamportsStr);
  const solLamports = maxBuyGrossLamportsWithinInventory(
    solLamportsDesired,
    virtualSolReserve,
    virtualTokenReserve,
    realTokRem
  );
  if (solLamports.lte(new BN(0))) {
    throw new Error("No tokens available on this bonding curve");
  }
  const curveFee = solLamports.mul(new BN(TOTAL_FEE_BPS)).div(new BN(10_000));
  const netSol = solLamports.sub(curveFee);
  const expectedTokensOut = calculateTokensOut(
    virtualSolReserve,
    virtualTokenReserve,
    netSol
  );
  const outCapped = BN.min(expectedTokensOut, realTokRem);
  const minTokensOut = outCapped.mul(new BN(99)).div(new BN(100));
  return { solLamports, outCapped, minTokensOut };
}

/**
 * Build a buy instruction quoted against the **fresh-curve** reserves from
 * `create_token`. Safe to append in the same transaction as create so the
 * creator is the first buyer atomically (one wallet approve).
 */
export async function buildOpeningBuyInstruction(params: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  program: Program<any> | BondingProgram;
  mint: PublicKey;
  user: PublicKey;
  amountUi: number;
}): Promise<{ ix: TransactionInstruction; preview: BondingBuyIxPreview }> {
  const { program, mint, user, amountUi } = params;
  if (!(amountUi > 0) || !Number.isFinite(amountUi)) {
    throw new Error("Opening buy amount must be > 0");
  }

  const [platformPda] = getPlatformPDA();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const platformRow = await (program.account as any).platformState.fetch(
    platformPda
  );
  const platformFeeRecipient = platformRow.feeRecipient as PublicKey;
  const tradeAccounts = tradeAccountsFor({
    mint,
    user,
    platformFeeRecipient,
  });

  const { solLamports, outCapped, minTokensOut } = quoteBuyAgainstReserves(
    amountUi,
    new BN(INITIAL_VIRTUAL_SOL_LAMPORTS),
    new BN(INITIAL_VIRTUAL_TOKEN_RAW),
    new BN(INITIAL_REAL_TOKEN_RESERVE_RAW)
  );

  const ix: TransactionInstruction = await program.methods
    .buy(solLamports, minTokensOut)
    .accountsPartial(tradeAccounts)
    .instruction();

  return {
    ix,
    preview: {
      sol_amount_raw: solLamports.toString(),
      token_amount_raw: outCapped.toString(),
      price_sol: priceSolFromRaw(
        solLamports.toString(),
        outCapped.toString()
      ),
      amountUi,
    },
  };
}

/**
 * Sign, send, and unlock as soon as the transaction is in a block.
 * Anchor's `.rpc()` waits on a websocket confirm and was surfacing a timeout
 * ~30s after the buy or sell had already landed.
 */
async function submitBondingTx(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  build: { transaction: () => Promise<Transaction> },
  user: PublicKey,
  program: Program<any> | BondingProgram
): Promise<string> {
  const full = program as Program<any>;
  const connection = full.provider.connection;
  const wallet = full.provider.wallet;
  if (!wallet?.signTransaction) {
    throw new Error("Wallet cannot sign");
  }
  const tx = await build.transaction();
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("processed");
  tx.feePayer = user;
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  const signed = await wallet.signTransaction(tx);
  const signature = await connection.sendRawTransaction(signed.serialize(), {
    skipPreflight: false,
    preflightCommitment: "processed",
    maxRetries: 2,
  });
  // `confirmed` trails the leader by long enough that a sell built immediately
  // after a buy still sees the old balance. `processed` is in the next poll.
  const processed = await waitUntilProcessed(connection, signature);
  if (processed === "failed") {
    throw new Error("Transaction failed on-chain");
  }
  void (async () => {
    try {
      const { pollSignatureUntilConfirmed } = await import("./txConfirmPoll");
      await pollSignatureUntilConfirmed(connection, signature, {
        timeoutMs: 25_000,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/failed on-chain/i.test(message) && typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("tales:tx-failed", {
            detail: { signature, message },
          })
        );
      }
    }
  })();
  return signature;
}

/** Return once the leader has the tx, or "timeout" after a short wait. */
async function waitUntilProcessed(
  connection: {
    getSignatureStatuses: (
      signatures: string[]
    ) => Promise<{ value: Array<{ err: unknown; confirmationStatus?: string } | null> }>;
  },
  signature: string
): Promise<"ok" | "timeout" | "failed"> {
  const start = Date.now();
  while (Date.now() - start < 4_000) {
    try {
      const { value } = await connection.getSignatureStatuses([signature]);
      const st = value[0];
      if (st?.err) return "failed";
      const c = st?.confirmationStatus;
      if (c === "processed" || c === "confirmed" || c === "finalized") return "ok";
    } catch {
      /* the next poll retries */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return "timeout";
}

/**
 * Execute a bonding-curve buy or sell via the launchpad program.
 * `amountUi` is SOL for buys and project tokens for sells.
 */
export async function sendBondingSwapTx(params: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  program: Program<any> | BondingProgram;
  mint: string;
  user: PublicKey;
  side: "buy" | "sell";
  amountUi: number;
  /** Optional override for sell raw amount (avoids float drift). */
  tokenAmountRaw?: string;
}): Promise<BondingSwapFill> {
  const { program, mint: mintStr, user, side, amountUi, tokenAmountRaw } =
    params;

  const mint = new PublicKey(mintStr);
  const [tokenState] = getTokenStatePDA(mint);
  const [platformPda] = getPlatformPDA();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const platformRow = await (program.account as any).platformState.fetch(
    platformPda
  );
  const platformFeeRecipient = platformRow.feeRecipient as PublicKey;
  const tradeAccounts = tradeAccountsFor({
    mint,
    user,
    platformFeeRecipient,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Match the processed preflight. A confirmed read can still be the pre-buy curve.
  const onChain = await (program.account as any).tokenState.fetch(
    tokenState,
    "processed"
  );
  const virtualSolReserve = new BN(onChain.virtualSolReserve.toString());
  const virtualTokenReserve = new BN(onChain.virtualTokenReserve.toString());

  if (side === "buy") {
    const realTokRem = new BN(onChain.realTokenReserve.toString());
    const { solLamports, outCapped, minTokensOut } = quoteBuyAgainstReserves(
      amountUi,
      virtualSolReserve,
      virtualTokenReserve,
      realTokRem
    );

    const signature = await submitBondingTx(
      program.methods.buy(solLamports, minTokensOut).accountsPartial(tradeAccounts),
      user,
      program
    );

    return {
      signature,
      side: "buy",
      sol_amount_raw: solLamports.toString(),
      token_amount_raw: outCapped.toString(),
      price_sol: priceSolFromRaw(
        solLamports.toString(),
        outCapped.toString()
      ),
      timestamp: new Date().toISOString(),
    };
  }

  let rawStr = tokenAmountRaw;
  if (!rawStr) {
    const raw = Math.floor(amountUi * 1e9);
    if (!(raw > 0)) throw new Error("Invalid token amount");
    rawStr = String(raw);
  }
  const requested = new BN(rawStr);
  if (requested.lte(new BN(0))) throw new Error("Enter an amount");

  const realSol = new BN(onChain.realSolReserve.toString());
  const tokenRaw = maxBondingSellRaw({
    virtualSol: virtualSolReserve,
    virtualToken: virtualTokenReserve,
    realSol,
    balanceRaw: requested,
  });
  if (tokenRaw.lte(new BN(0))) {
    throw new Error(
      "The curve can't pay SOL for that sell. Try a smaller amount."
    );
  }
  const capped = tokenRaw.lt(requested);

  const expectedSolOut = calculateSolOut(
    virtualSolReserve,
    virtualTokenReserve,
    tokenRaw
  );
  const minSolOut = expectedSolOut.mul(new BN(99)).div(new BN(100));

  const signature = await submitBondingTx(
    program.methods.sell(tokenRaw, minSolOut).accountsPartial(tradeAccounts),
    user,
    program
  );

  return {
    signature,
    side: "sell",
    sol_amount_raw: expectedSolOut.toString(),
    token_amount_raw: tokenRaw.toString(),
    price_sol: priceSolFromRaw(
      expectedSolOut.toString(),
      tokenRaw.toString()
    ),
    timestamp: new Date().toISOString(),
    capped,
  };
}
