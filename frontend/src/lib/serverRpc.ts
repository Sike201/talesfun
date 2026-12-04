const PUBLIC_MAINNET = "https://api.mainnet-beta.solana.com";
const PUBLIC_DEVNET = "https://api.devnet.solana.com";

/**
 * RPC URL for server code only. Set `SOLANA_RPC_URL` in the host environment.
 * Never read `NEXT_PUBLIC_SOLANA_RPC_URL` here: Next inlines that into the browser bundle.
 */
export function serverRpcUrl(): string {
  const dedicated = process.env.SOLANA_RPC_URL?.trim();
  if (dedicated) return dedicated;
  const network = (process.env.NEXT_PUBLIC_NETWORK || "mainnet").toLowerCase();
  if (network === "devnet" || network === "testnet") return PUBLIC_DEVNET;
  return PUBLIC_MAINNET;
}
