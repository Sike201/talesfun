import { Connection } from "@solana/web3.js";
import { rpcGateway } from "@/lib/rpcGateway";
import { serverRpcUrl } from "@/lib/serverRpc";

let shared: Connection | null = null;

function bodyText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  return "";
}

/**
 * Server RPC connection. Reads and sends go through the shared gateway, and a
 * 429 is not retried by web3.js (that retry is what turned one limit into six).
 * Websocket subscriptions stay off so this process does not open a Helius socket.
 */
export function getServerConnection(): Connection {
  if (shared) return shared;
  shared = new Connection(serverRpcUrl(), {
    commitment: "confirmed",
    disableRetryOnRateLimit: true,
    wsEndpoint: "wss://127.0.0.1:9",
    fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
      const handled = await rpcGateway().handle(bodyText(init?.body));
      return new Response(handled.body, {
        status: handled.status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return shared;
}
