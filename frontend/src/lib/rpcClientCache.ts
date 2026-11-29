import { Connection, PublicKey, type RpcResponseAndContext, type TokenAmount } from "@solana/web3.js";

type SupplyEntry = {
  expiresAt: number;
  value: RpcResponseAndContext<TokenAmount>;
};

const supplyCache = new Map<string, SupplyEntry>();
const supplyInFlight = new Map<string, Promise<RpcResponseAndContext<TokenAmount>>>();

function cacheKey(connection: Connection, mint: PublicKey): string {
  const endpoint = (connection.rpcEndpoint || "rpc").toLowerCase();
  return `${endpoint}:${mint.toBase58()}`;
}

export async function getTokenSupplyCached(
  connection: Connection,
  mint: PublicKey,
  ttlMs = 8_000
): Promise<RpcResponseAndContext<TokenAmount>> {
  const key = cacheKey(connection, mint);
  const now = Date.now();
  const cached = supplyCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;

  const inFlight = supplyInFlight.get(key);
  if (inFlight) return inFlight;

  const req = connection
    .getTokenSupply(mint)
    .then((res) => {
      supplyCache.set(key, { value: res, expiresAt: Date.now() + ttlMs });
      supplyInFlight.delete(key);
      return res;
    })
    .catch((e) => {
      supplyInFlight.delete(key);
      throw e;
    });

  supplyInFlight.set(key, req);
  return req;
}
