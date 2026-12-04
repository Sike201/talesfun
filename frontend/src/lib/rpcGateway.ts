import { serverRpcUrl } from "@/lib/serverRpc";

/**
 * Shared Helius gate for browser `/api/rpc` and server `Connection`s.
 *
 * A transparent proxy turns every visitor into their own client. Helius free is
 * 10 requests/second, and web3.js retries a 429 five more times, so one busy
 * page becomes a storm. This process keeps one budget, collapses identical
 * reads, and remembers results that do not change.
 *
 * `SOLANA_RPC_MAX_RPS` is the cap for this server process (default 8). Raise it
 * on a paid plan. Separate server instances do not share the cap.
 */

type RpcId = string | number | null;

type RpcCall = {
  jsonrpc?: string;
  id?: RpcId;
  method: string;
  params?: unknown;
};

type RpcResponse = {
  jsonrpc: "2.0";
  id: RpcId;
  result?: unknown;
  error?: { code: number; message: string };
};

type Value =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: number; message: string } };

type CacheRow = {
  result: unknown;
  freshUntil: number;
  staleUntil: number;
};

type Miss = {
  index: number;
  call: RpcCall;
  key: string;
  lane: Lane;
};

type Lane = "priority" | "normal" | "heavy";

export type UpstreamResponse = { status: number; text: string };

export type RpcGateway = {
  handle(body: string): Promise<{ status: number; body: string }>;
};

const MAX_QUEUE: Record<Lane, number> = {
  priority: 16,
  normal: 24,
  heavy: 2,
};

function readRps(): number {
  const raw = Number(process.env.SOLANA_RPC_MAX_RPS);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(100, Math.floor(raw));
  return 8;
}

function laneOf(method: string): Lane {
  if (method === "getProgramAccounts" || method === "getParsedProgramAccounts") {
    return "heavy";
  }
  if (
    method === "sendTransaction" ||
    method === "simulateTransaction" ||
    method === "getLatestBlockhash" ||
    method === "getFeeForMessage" ||
    method === "getSignatureStatuses" ||
    method === "isBlockhashValid"
  ) {
    return "priority";
  }
  return "normal";
}

function freshTtl(method: string, result: unknown): number {
  if (
    method === "sendTransaction" ||
    method === "simulateTransaction" ||
    method === "getFeeForMessage"
  ) {
    return 0;
  }
  if (method === "getLatestBlockhash" || method === "isBlockhashValid") return 2_000;
  if (method === "getSignatureStatuses") return 700;
  if (method === "getProgramAccounts" || method === "getParsedProgramAccounts") {
    return 30_000;
  }
  if (method === "getTransaction" || method === "getBlock") {
    return result == null ? 1_500 : 60 * 60 * 1000;
  }
  if (method === "getMinimumBalanceForRentExemption" || method === "getGenesisHash") {
    return 3_600_000;
  }
  if (method === "getSignaturesForAddress") return 4_000;
  if (method === "getTokenSupply") return 8_000;
  if (
    method === "getAccountInfo" ||
    method === "getMultipleAccounts" ||
    method === "getBalance" ||
    method === "getTokenAccountBalance" ||
    method === "getTokenAccountsByOwner" ||
    method === "getParsedTokenAccountsByOwner" ||
    method === "getBlockHeight" ||
    method === "getSlot" ||
    method === "getEpochInfo"
  ) {
    return 2_000;
  }
  return 0;
}

function staleExtra(method: string, result: unknown): number {
  if (
    method === "getLatestBlockhash" ||
    method === "getSignatureStatuses" ||
    method === "isBlockhashValid" ||
    method === "getTransaction" ||
    method === "getBlock"
  ) {
    return 0;
  }
  if (method === "getProgramAccounts" || method === "getParsedProgramAccounts") {
    return 90_000;
  }
  if (result == null) return 0;
  return 20_000;
}

function ok(id: RpcId, result: unknown): RpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function fail(id: RpcId, code: number, message: string): RpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function asCall(value: unknown): RpcCall | null {
  if (!value || typeof value !== "object") return null;
  const method = (value as { method?: unknown }).method;
  if (typeof method !== "string" || !method) return null;
  const id = (value as { id?: RpcId }).id ?? null;
  const params = (value as { params?: unknown }).params;
  return { id, method, params };
}

function cacheKey(call: RpcCall): string {
  return `${call.method}\n${JSON.stringify(call.params ?? [])}`;
}

function valueToResponse(id: RpcId, value: Value): RpcResponse {
  if (value.ok) return ok(id, value.result);
  return fail(id, value.error.code, value.error.message);
}

export function createRpcGateway(deps: {
  upstream: (body: string) => Promise<UpstreamResponse>;
  rps?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): RpcGateway {
  const rps = deps.rps && deps.rps >= 1 ? deps.rps : 8;
  const burst = rps;
  const chunkSize = Math.max(1, Math.min(10, burst));
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const cache = new Map<string, CacheRow>();
  const inflight = new Map<string, Promise<Value>>();
  const lanes: Record<Lane, Promise<void>> = {
    priority: Promise.resolve(),
    normal: Promise.resolve(),
    heavy: Promise.resolve(),
  };
  const queued: Record<Lane, number> = { priority: 0, normal: 0, heavy: 0 };
  let tokens = burst;
  let refilledAt = now();
  let heavyNotBefore = 0;

  function refill() {
    const t = now();
    const elapsed = t - refilledAt;
    if (elapsed <= 0) return;
    tokens = Math.min(burst, tokens + (elapsed / 1000) * rps);
    refilledAt = t;
  }

  async function take(weight: number, lane: Lane): Promise<boolean> {
    const deadline = now() + (lane === "priority" ? 12_000 : 5_000);
    for (;;) {
      refill();
      if (tokens >= weight) {
        tokens -= weight;
        return true;
      }
      if (now() >= deadline) return false;
      const wait = Math.min(
        250,
        Math.max(25, Math.ceil(((weight - tokens) / rps) * 1000))
      );
      await sleep(wait);
    }
  }

  function runLane<T>(lane: Lane, fn: () => Promise<T>): Promise<T> {
    if (queued[lane] >= MAX_QUEUE[lane]) {
      return Promise.reject(new Error("RPC busy"));
    }
    queued[lane] += 1;
    const run = lanes[lane].then(async () => {
      try {
        return await fn();
      } finally {
        queued[lane] -= 1;
      }
    });
    lanes[lane] = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function read(key: string, allowStale: boolean): unknown | undefined {
    const row = cache.get(key);
    if (!row) return undefined;
    const t = now();
    if (t <= row.freshUntil) return row.result;
    if (allowStale && t <= row.staleUntil) return row.result;
    if (t > row.staleUntil) cache.delete(key);
    return undefined;
  }

  function store(key: string, method: string, result: unknown) {
    const fresh = freshTtl(method, result);
    if (fresh <= 0) return;
    const t = now();
    cache.delete(key);
    cache.set(key, {
      result,
      freshUntil: t + fresh,
      staleUntil: t + fresh + staleExtra(method, result),
    });
    if (cache.size > 500) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
  }

  async function post(calls: RpcCall[], retry: boolean): Promise<Value[]> {
    const payload = calls.map((call, index) => ({
      jsonrpc: "2.0",
      id: index,
      method: call.method,
      params: call.params ?? [],
    }));
    const body = JSON.stringify(calls.length === 1 ? payload[0] : payload);
    let attempt = 0;
    for (;;) {
      const res = await deps.upstream(body);
      if (res.status === 429 || res.status === 503 || res.status >= 500) {
        attempt += 1;
        // A second try only helps a cold read. If we already have the account,
        // another immediate request is what keeps the limit pinned.
        const blockhash = calls.every(
          (call) =>
            call.method === "getLatestBlockhash" ||
            call.method === "sendTransaction" ||
            call.method === "getSignatureStatuses"
        );
        const maxAttempts = blockhash ? 3 : 1;
        if (retry && attempt <= maxAttempts) {
          await sleep(blockhash ? 200 * attempt : 1000 + Math.floor(Math.random() * 250));
          continue;
        }
        throw new Error("Too many requests");
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error("RPC upstream failed");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(res.text);
      } catch {
        throw new Error("RPC upstream failed");
      }
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      const byId = new Map<string, unknown>();
      for (const row of rows) {
        if (row && typeof row === "object" && "id" in row) {
          byId.set(String((row as { id: RpcId }).id), row);
        }
      }
      if (byId.size !== calls.length) throw new Error("RPC batch length mismatch");
      return calls.map((_, index) => {
        const row = byId.get(String(index)) as {
          error?: { code?: number; message?: string };
          result?: unknown;
        };
        if (row.error) {
          return {
            ok: false as const,
            error: {
              code: row.error.code ?? -32000,
              message: row.error.message ?? "RPC error",
            },
          };
        }
        return { ok: true as const, result: row.result };
      });
    }
  }

  async function upstreamChunk(calls: RpcCall[], lane: Lane): Promise<Value[]> {
    return runLane(lane, async () => {
      const granted = await take(calls.length, lane);
      if (!granted) throw new Error("RPC busy");
      if (lane === "heavy") {
        const gap = heavyNotBefore - now();
        if (gap > 0) await sleep(gap);
        heavyNotBefore = now() + 2_000;
      }
      const haveStale = calls.every(
        (call) => read(cacheKey(call), true) !== undefined
      );
      return post(calls, !haveStale);
    });
  }

  function chunkMisses(misses: Miss[]): Miss[][] {
    const heavy: Miss[][] = [];
    const priority: Miss[] = [];
    const normal: Miss[] = [];
    for (const miss of misses) {
      if (miss.lane === "heavy") heavy.push([miss]);
      else if (miss.lane === "priority") priority.push(miss);
      else normal.push(miss);
    }
    const chunks = [...heavy];
    for (const group of [priority, normal]) {
      for (let i = 0; i < group.length; i += chunkSize) {
        chunks.push(group.slice(i, i + chunkSize));
      }
    }
    return chunks;
  }

  function staleOrFail(id: RpcId, key: string, message: string): RpcResponse {
    const stale = read(key, true);
    if (stale !== undefined) return ok(id, stale);
    return fail(id, -32005, message);
  }

  async function resolveAll(calls: RpcCall[]): Promise<RpcResponse[]> {
    const out: Array<RpcResponse | Promise<RpcResponse>> = new Array(calls.length);
    const misses: Miss[] = [];

    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index]!;
      const key = cacheKey(call);
      const fresh = read(key, false);
      if (fresh !== undefined) {
        out[index] = ok(call.id ?? null, fresh);
        continue;
      }
      const existing = inflight.get(key);
      if (existing) {
        out[index] = existing.then(
          (value) => valueToResponse(call.id ?? null, value),
          () => staleOrFail(call.id ?? null, key, "Too many requests")
        );
        continue;
      }
      misses.push({ index, call, key, lane: laneOf(call.method) });
    }

    await Promise.all(
      chunkMisses(misses).map(async (chunk) => {
        const lane = chunk[0]?.lane ?? "normal";
        const gate = upstreamChunk(
          chunk.map((miss) => miss.call),
          lane
        );
        // Attach a handler so a failed chunk is not an unhandled rejection.
        void gate.then(
          () => undefined,
          () => undefined
        );
        chunk.forEach((miss, offset) => {
          const valuePromise: Promise<Value> = gate.then(
            (values) =>
              values[offset] ?? {
                ok: false as const,
                error: { code: -32000, message: "RPC error" },
              }
          );
          inflight.set(miss.key, valuePromise);
          out[miss.index] = valuePromise.then(
            (value) => {
              if (value.ok) store(miss.key, miss.call.method, value.result);
              inflight.delete(miss.key);
              return valueToResponse(miss.call.id ?? null, value);
            },
            () => {
              inflight.delete(miss.key);
              return staleOrFail(miss.call.id ?? null, miss.key, "Too many requests");
            }
          );
        });
      })
    );

    return Promise.all(out);
  }

  return {
    async handle(body: string) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return {
          status: 400,
          body: JSON.stringify({ error: "Expected JSON-RPC" }),
        };
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (list.length === 0 || list.length > 100) {
        return {
          status: 400,
          body: JSON.stringify({ error: "Expected JSON-RPC" }),
        };
      }
      const responses: Array<RpcResponse | Promise<RpcResponse>> = [];
      const valid: RpcCall[] = [];
      const validAt: number[] = [];
      list.forEach((item, index) => {
        const call = asCall(item);
        if (!call) {
          responses[index] = fail(null, -32600, "Invalid request");
          return;
        }
        valid.push(call);
        validAt.push(index);
      });
      if (valid.length > 0) {
        const resolved = await resolveAll(valid);
        resolved.forEach((response, offset) => {
          responses[validAt[offset]!] = response;
        });
      }
      const settled = await Promise.all(responses);
      const payload = Array.isArray(parsed) ? settled : settled[0];
      return { status: 200, body: JSON.stringify(payload) };
    },
  };
}

let singleton: RpcGateway | null = null;

export function rpcGateway(): RpcGateway {
  if (!singleton) {
    singleton = createRpcGateway({
      rps: readRps(),
      upstream: async (body) => {
        const res = await fetch(serverRpcUrl(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          cache: "no-store",
          redirect: "manual",
        });
        return { status: res.status, text: await res.text() };
      },
    });
  }
  return singleton;
}
