import bs58 from "bs58";
import {
  Connection,
  Transaction,
  type BlockhashWithExpiryBlockHeight,
  type SendOptions,
} from "@solana/web3.js";

/**
 * `getLatestBlockhash` throws "failed to get recent blockhash" on any RPC
 * error. The browser gate used to surface that on the first 429. `processed`
 * is the hash leaders are building on, and a short retry covers a cold gate.
 */
export async function latestBlockhash(
  connection: Connection
): Promise<BlockhashWithExpiryBlockHeight> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await connection.getLatestBlockhash("processed");
    } catch (e) {
      last = e;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  const message = last instanceof Error ? last.message : String(last ?? "");
  throw new Error(
    message.toLowerCase().includes("blockhash")
      ? message
      : `failed to get recent blockhash: ${message}`
  );
}

export function signatureFromSignedLegacyTransaction(tx: Transaction): string | null {
  const buf = tx.signature;
  if (!buf || buf.length === 0) return null;
  return bs58.encode(buf);
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

export function isDuplicateAlreadyProcessedSendError(e: unknown): boolean {
  const t = errorText(e);
  return (
    /already been processed/i.test(t) ||
    /AlreadyProcessed/i.test(t) ||
    /duplicate signature/i.test(t)
  );
}

/**
 * Websocket confirm timeouts / RPC noise — tx may still have landed.
 */
export function isTransientConfirmationFailure(e: unknown): boolean {
  const t = errorText(e).toLowerCase();
  return (
    t.includes("not confirmed") ||
    t.includes("timeout") ||
    t.includes("transactionexpired") ||
    t.includes("blockheight") ||
    (t.includes("ws") && t.includes("undefined")) ||
    t.includes("websocket") ||
    t.includes("failed to confirm")
  );
}

/**
 * Status polling often stays empty for a while after the block already has the
 * transaction. A direct lookup is enough to unlock the button.
 */
async function transactionAlreadyLanded(
  connection: Connection,
  signature: string
): Promise<"landed" | "failed" | "unknown"> {
  try {
    const tx = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) return "unknown";
    if (tx.meta?.err) return "failed";
    return "landed";
  } catch {
    return "unknown";
  }
}

/**
 * Confirm via `getSignatureStatuses` only (avoids flaky WS `confirmTransaction`).
 * `processed` counts: the swap is already in a block, so the UI should not
 * wait on `confirmed`.
 */
export async function pollSignatureUntilConfirmed(
  connection: Connection,
  signature: string,
  opts?: { timeoutMs?: number }
): Promise<void> {
  const timeoutMs = opts?.timeoutMs ?? 120_000;
  const start = Date.now();
  let lookups = 0;
  while (Date.now() - start < timeoutMs) {
    const { value } = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const st = value[0];
    if (st == null) {
      if (lookups < 4 && Date.now() - start > 800) {
        lookups += 1;
        const landed = await transactionAlreadyLanded(connection, signature);
        if (landed === "landed") return;
        if (landed === "failed") {
          throw new Error("Transaction failed on-chain");
        }
      }
      await new Promise(r => setTimeout(r, 400));
      continue;
    }
    if (st.err) {
      throw new Error(`Transaction failed on-chain: ${JSON.stringify(st.err)}`);
    }
    const c = st.confirmationStatus;
    if (
      c === "processed" ||
      c === "confirmed" ||
      c === "finalized" ||
      st.confirmations != null
    ) {
      return;
    }
    await new Promise(r => setTimeout(r, 350));
  }
  const landed = await transactionAlreadyLanded(connection, signature);
  if (landed === "landed") return;
  throw new Error(
    `Transaction confirmation timed out after ${timeoutMs}ms (signature status polling)`
  );
}

/**
 * Send serialized tx, then confirm by polling. Handles duplicate-send errors.
 */
export async function sendRawTransactionWithPollingConfirm(
  connection: Connection,
  raw: Uint8Array,
  signedLegacyTx: Transaction,
  sendOptions?: SendOptions
): Promise<string> {
  let signature: string;
  try {
    signature = await connection.sendRawTransaction(raw, {
      skipPreflight: false,
      maxRetries: 3,
      ...sendOptions,
    });
    console.info("[txConfirmPoll] sendRawTransaction ok, signature", signature);
  } catch (e) {
    const recovered = signatureFromSignedLegacyTransaction(signedLegacyTx);
    if (recovered && isDuplicateAlreadyProcessedSendError(e)) {
      console.warn(
        "[txConfirmPoll] send reported duplicate/already-processed; using signed tx signature",
        recovered
      );
      signature = recovered;
    } else {
      const recoveredLog = signatureFromSignedLegacyTransaction(signedLegacyTx);
      console.warn("[txConfirmPoll] sendRawTransaction threw", {
        recoveredSignature: recoveredLog,
        error: errorText(e),
      });
      throw e;
    }
  }

  console.info("[txConfirmPoll] polling signature status (HTTP, no WS confirm)");
  await pollSignatureUntilConfirmed(connection, signature);
  console.info("[txConfirmPoll] polling confirmed", signature);
  return signature;
}
