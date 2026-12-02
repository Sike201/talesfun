import { timingSafeEqual } from "node:crypto";

function sameSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Fail closed. Vercel Cron sends `Authorization: Bearer $CRON_SECRET` when that
 * env var is set. GitHub Actions sends the same header. A missing secret refuses
 * the request instead of leaving the keeper wallet open.
 */
export function cronRequestAuthorized(request: { headers: Headers }): boolean {
  const secret = (
    process.env.CRON_SECRET ||
    process.env.INDEXER_SECRET ||
    process.env.OMNIPAIR_BOOTSTRAP_KEEPER_SECRET ||
    ""
  ).trim();
  if (!secret) return false;
  const auth = request.headers.get("authorization");
  if (auth && sameSecret(auth, `Bearer ${secret}`)) return true;
  const alt = request.headers.get("x-cron-secret");
  if (alt && sameSecret(alt, secret)) return true;
  return false;
}
