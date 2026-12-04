import { NextRequest } from "next/server";
import { getServerConnection } from "@/lib/serverConnection";
import { publicCache } from "@/lib/readCache";
import { fetchSplMintHolders, type MintHoldersResult } from "@/lib/tokenHolders";

export const dynamic = "force-dynamic";

/** Holder scans are a full token-account index. Share one result for a few minutes. */
const TTL_MS = 180_000;

const fresh = new Map<string, { at: number; body: MintHoldersResult }>();
const inflight = new Map<string, Promise<MintHoldersResult>>();

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ mint: string }> }
) {
  const { mint: raw } = await ctx.params;
  const mint = raw?.trim();
  if (!mint) return Response.json({ error: "Missing mint" }, { status: 400 });
  const exclude = (request.nextUrl.searchParams.get("exclude") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const key = `${mint}:${exclude.join(",")}`;
  const holderHeaders = { "Cache-Control": publicCache(60, 180) };
  const hit = fresh.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) {
    return Response.json(hit.body, { headers: holderHeaders });
  }

  let job = inflight.get(key);
  if (!job) {
    job = fetchSplMintHolders(getServerConnection(), mint, {
      limit: 40,
      excludeOwners: exclude,
    })
      .then((body) => {
        fresh.set(key, { at: Date.now(), body });
        return body;
      })
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, job);
  }
  try {
    return Response.json(await job, { headers: holderHeaders });
  } catch (error) {
    return Response.json(
      { error: "Holders unavailable", details: error instanceof Error ? error.message : String(error) },
      { status: 502 }
    );
  }
}
