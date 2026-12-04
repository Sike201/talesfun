import type { MintHolder, MintHoldersResult } from "@/lib/tokenHolders";

const TTL_MS = 180_000;
const cache = new Map<string, { at: number; value: MintHoldersResult }>();
const inflight = new Map<string, Promise<MintHoldersResult>>();

export type { MintHolder };

/** One request per mint, shared by the badge and the holders table. */
export function fetchHolderSnapshot(
  mint: string,
  excludeOwners: string[] = []
): Promise<MintHoldersResult> {
  const key = `${mint}:${excludeOwners.join(",")}`;
  const hit = cache.get(key);
  if (hit && hit.at + TTL_MS > Date.now()) return Promise.resolve(hit.value);
  const pending = inflight.get(key);
  if (pending) return pending;
  const q = excludeOwners.length
    ? `?exclude=${encodeURIComponent(excludeOwners.join(","))}`
    : "";
  const job = fetch(`/api/tokens/${encodeURIComponent(mint)}/holders${q}`)
    .then(async (res) => {
      if (!res.ok) throw new Error("Holders unavailable");
      return (await res.json()) as MintHoldersResult;
    })
    .then((value) => {
      cache.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, job);
  return job;
}
