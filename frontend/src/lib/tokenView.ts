import type { Token } from "@/types";

/** Curve state from the shared server cache. `fresh` skips that cache (after your own trade). */
export async function fetchTokenView(
  mint: string,
  opts?: { fresh?: boolean }
): Promise<Token | null> {
  const q = opts?.fresh ? "?fresh=1" : "";
  const res = await fetch(
    `/api/tokens/${encodeURIComponent(mint)}/view${q}`,
    { cache: "no-store" }
  );
  if (!res.ok) return null;
  const body = (await res.json()) as Token & { createdAt?: string };
  if (!body || typeof body.mint !== "string") return null;
  return {
    ...body,
    createdAt: new Date(body.createdAt ?? Date.now()),
  };
}
