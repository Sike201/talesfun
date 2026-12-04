import { NextRequest } from "next/server";
import { getServerConnection } from "@/lib/serverConnection";
import {
  fetchOmnipairPoolSnapshot,
  snapshotToJson,
} from "@/lib/omnipairPoolState";
import { publicCache, readThrough } from "@/lib/readCache";

export const dynamic = "force-dynamic";

/**
 * One pool read for every visitor on a graduated token.
 * Browsers used to each call Helius for the same market account.
 */
export async function GET(request: NextRequest) {
  const pair = request.nextUrl.searchParams.get("pair")?.trim() ?? "";
  const mint = request.nextUrl.searchParams.get("mint")?.trim() ?? "";
  const fresh = request.nextUrl.searchParams.get("fresh") === "1";
  if (!pair || !mint) {
    return Response.json({ ok: false, message: "pair and mint are required" }, { status: 400 });
  }

  try {
    const load = () =>
      fetchOmnipairPoolSnapshot(getServerConnection(), pair, mint, null);
    const result = fresh
      ? await load()
      : await readThrough("pool-snapshot", `${pair}|${mint}`, 8_000, load);
    if (!result.ok) {
      return Response.json(
        { ok: false, message: result.message },
        { status: 404, headers: { "Cache-Control": "private, no-store" } }
      );
    }
    return Response.json(
      { ok: true, data: snapshotToJson(result.data) },
      {
        headers: {
          "Cache-Control": fresh ? "private, no-store" : publicCache(8, 20),
        },
      }
    );
  } catch (error) {
    return Response.json(
      {
        ok: false,
        message: error instanceof Error ? error.message : "Pool read failed",
      },
      { status: 502, headers: { "Cache-Control": "private, no-store" } }
    );
  }
}
