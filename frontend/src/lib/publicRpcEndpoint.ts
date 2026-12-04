/** Public cluster websocket. Subscriptions cannot go through the HTTP proxy. */
export function publicWsEndpoint(): string {
  const network = (process.env.NEXT_PUBLIC_NETWORK || "mainnet").toLowerCase();
  if (network === "devnet") return "wss://api.devnet.solana.com";
  if (network === "testnet") return "wss://api.testnet.solana.com";
  return "wss://api.mainnet-beta.solana.com";
}

/**
 * Same-origin HTTP RPC. The browser only ever sees this URL.
 * Host is restricted so a forged Host header cannot point the page at another origin.
 */
export function publicHttpRpcEndpoint(
  hostHeader: string | null,
  protoHeader: string | null
): string {
  const host = (hostHeader ?? "").split(",")[0]?.trim() ?? "";
  const hostname = host.split(":")[0]?.toLowerCase() ?? "";
  const proto =
    (protoHeader ?? "").split(",")[0]?.trim() ||
    (hostname === "localhost" || hostname === "127.0.0.1" ? "http" : "https");
  const allowed =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "tales.fun" ||
    hostname === "www.tales.fun" ||
    hostname.endsWith(".vercel.app");
  if (!allowed || !host) return "https://tales.fun/api/rpc";
  return `${proto}://${host}/api/rpc`;
}
