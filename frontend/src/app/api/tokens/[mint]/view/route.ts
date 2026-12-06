import { PublicKey } from "@solana/web3.js";
import {
  applyTokenMarketCapUsd,
  getReadOnlyProgram,
  getTokenStatePDA,
  hasRealOmnipairPoolOnChain,
  tokenStateToToken,
} from "@/lib/program";
import { getServerConnection } from "@/lib/serverConnection";
import { publicCache } from "@/lib/readCache";
import { fetchOmnipairPoolSnapshot } from "@/lib/omnipairPoolState";
import { fetchSolUsdFromDexscreener } from "@/lib/dexscreener-sol-usd";
import { headlineSpotSol } from "@/lib/directoryMcap";
import type { Token } from "@/types";

export const dynamic = "force-dynamic";

/** One chain read shared by every open tab. Browsers poll this, not Helius. */
const TTL_MS = 12_000;

const fresh = new Map<string, { at: number; token: Token }>();
const inflight = new Map<string, Promise<Token>>();

async function readChain(mint: string): Promise<Token> {
  const mintPk = new PublicKey(mint);
  const connection = getServerConnection();
  const program = getReadOnlyProgram(connection);
  const [pda] = getTokenStatePDA(mintPk);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await (program.account as any).tokenState.fetch(pda);
  const canonical =
    typeof state.mint?.toBase58 === "function" ? state.mint.toBase58() : mint;
  let solUsd: number | null = null;
  try {
    solUsd = await fetchSolUsdFromDexscreener();
  } catch {
    solUsd = null;
  }
  let token = tokenStateToToken(state, canonical, { solUsd });
  // Graduated markets: bonding virtuals are frozen. Use the live pool mid.
  if (hasRealOmnipairPoolOnChain(token) && token.gammPool) {
    try {
      const pool = await fetchOmnipairPoolSnapshot(
        connection,
        token.gammPool,
        token.mint,
        null
      );
      const spot = pool.ok ? headlineSpotSol(pool.data) : 0;
      if (spot > 0) {
        token = applyTokenMarketCapUsd(
          { ...token, currentPrice: spot },
          solUsd
        );
      }
    } catch {
      /* keep curve fallback */
    }
  }
  return token;
}

async function load(mint: string, bypass: boolean): Promise<Token> {
  if (!bypass) {
    const hit = fresh.get(mint);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.token;
    const pending = inflight.get(mint);
    if (pending) return pending;
  }
  const job = readChain(mint)
    .then((token) => {
      fresh.set(mint, { at: Date.now(), token });
      return token;
    })
    .finally(() => {
      inflight.delete(mint);
    });
  inflight.set(mint, job);
  return job;
}

export async function GET(
  request: Request,
  ctx: { params: Promise<{ mint: string }> }
) {
  const { mint: raw } = await ctx.params;
  const mint = raw?.trim();
  if (!mint) return Response.json({ error: "Missing mint" }, { status: 400 });
  try {
    new PublicKey(mint);
  } catch {
    return Response.json({ error: "Invalid mint" }, { status: 400 });
  }
  const freshRead = new URL(request.url).searchParams.get("fresh") === "1";
  try {
    const token = await load(mint, freshRead);
    return Response.json(token, {
      headers: {
        "Cache-Control": freshRead
          ? "private, no-store"
          : publicCache(10, 20),
      },
    });
  } catch (error) {
    return Response.json(
      { error: "Token not found", details: error instanceof Error ? error.message : String(error) },
      { status: 404 }
    );
  }
}
