import { NextRequest, NextResponse } from "next/server";
import { rpcGateway } from "@/lib/rpcGateway";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_BODY = 2_000_000;

function allowedBrowserOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  let hostname = "";
  try {
    hostname = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "tales.fun" ||
    hostname === "www.tales.fun" ||
    (hostname.endsWith(".vercel.app") && hostname.includes("talesfun"))
  );
}

/**
 * Browser RPC gateway. The upstream URL (and any API key) stays in `SOLANA_RPC_URL`.
 * Identical reads are coalesced and cached here so every visitor does not open
 * their own Helius connection.
 */
export async function POST(req: NextRequest) {
  if (!allowedBrowserOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const length = Number(req.headers.get("content-length") || 0);
  if (Number.isFinite(length) && length > MAX_BODY) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }

  const body = await req.text();
  if (body.length > MAX_BODY) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }
  const trimmed = body.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return NextResponse.json({ error: "Expected JSON-RPC" }, { status: 400 });
  }

  let handled: { status: number; body: string };
  try {
    handled = await rpcGateway().handle(body);
  } catch {
    return NextResponse.json({ error: "RPC upstream failed" }, { status: 502 });
  }

  return new NextResponse(handled.body, {
    status: handled.status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}
