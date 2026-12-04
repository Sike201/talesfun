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
