import { NextRequest } from "next/server";
import {
  loadBootstrapKeeperKeypair,
  runOmnipairBootstrapKeeperCycle,
} from "@/lib/omnipairBootstrapKeeper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** One Dusk open is several transactions. Finish it inside this invocation when possible. */
export const maxDuration = 300;

/**
 * POST/GET /api/cron/omnipair-bootstrap?max=5
 *
 * Secured with `Authorization: Bearer <CRON_SECRET>` or `x-cron-secret` matching
 * `CRON_SECRET` or `OMNIPAIR_BOOTSTRAP_KEEPER_SECRET`.
 *
 * Vercel Cron hits this every minute. The graduating page also opens that mint
 * immediately through `/api/tokens/[mint]/sync-phase`.
 *
 * The server keypair (`OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON`) pays the Omnipair
 * creation cost. It must be the platform authority and stay funded.
 */
export async function POST(request: NextRequest) {
  return handle(request);
}

export async function GET(request: NextRequest) {
  return handle(request);
}

function authorize(request: NextRequest): boolean {
  const secret = (
    process.env.CRON_SECRET ||
    process.env.OMNIPAIR_BOOTSTRAP_KEEPER_SECRET ||
    ""
  ).trim();
  if (!secret) return false;
  if (request.headers.get("authorization") === `Bearer ${secret}`) return true;
  if (request.headers.get("x-cron-secret") === secret) return true;
  return false;
}

async function handle(request: NextRequest) {
  if (!authorize(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!loadBootstrapKeeperKeypair()) {
    return Response.json(
      {
        error: "Keeper keypair not configured",
        hint:
          "Set OMNIPAIR_BOOTSTRAP_KEEPER_KEYPAIR_JSON to a JSON array of 64 u8 secret key bytes. Fund that pubkey. Prefer same key as Omnipair bootstrap ALT authority.",
      },
      { status: 503 }
    );
  }

  const maxRaw = request.nextUrl.searchParams.get("max");
  const maxParsed = maxRaw ? parseInt(maxRaw, 10) : 5;
  const maxMints =
    Number.isFinite(maxParsed) && maxParsed > 0 ? Math.min(maxParsed, 20) : 5;

  const started = Date.now();
  const result = await runOmnipairBootstrapKeeperCycle({ maxMints });
  const ms = Date.now() - started;

  console.info("[omnipair keeper] cron complete", { ms, ...result });

  return Response.json({ ms, ...result });
}
