const buckets = new Map<string, Map<string, { at: number; value: unknown }>>();
const flights = new Map<string, Promise<unknown>>();

/**
 * One result per server instance, shared by every request that arrives
 * while the first one is still running. The CDN header is what shares it
 * across instances.
 */
export async function readThrough<T>(
  namespace: string,
  key: string,
  ttlMs: number,
  load: () => Promise<T>
): Promise<T> {
  let bucket = buckets.get(namespace);
  if (!bucket) {
    bucket = new Map();
    buckets.set(namespace, bucket);
  }
  const hit = bucket.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;

  const flightKey = `${namespace}\0${key}`;
  const pending = flights.get(flightKey);
  if (pending) return pending as Promise<T>;

  const job = load()
    .then((value) => {
      bucket!.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => {
      flights.delete(flightKey);
    });
  flights.set(flightKey, job);
  return job;
}

/** Vercel CDN holds this. The browser may reuse it for `sMax` seconds too. */
export function publicCache(sMax: number, swr: number): string {
  return `public, s-maxage=${sMax}, stale-while-revalidate=${swr}`;
}
