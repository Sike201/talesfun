/**
 * Wallets allowed to launch while the site is on a waitlist.
 * Deployer, platform authority, resolver, the named allowlist wallet, and the fee treasury.
 */
export const LAUNCH_ALLOWLIST = [
  "22H6zJ8ckvRipYDnw8hs8Pz6zxpjedw4v2uYxgMrWJrK",
  "EXCabdumsurdb67hyA1RWKzmABJhtv5VgB3YBPF2GGXs",
  "ENdnMqqtUWqRPr7FJSz2TiT41fYA7DtB6RE6yGaeRe1j",
  "DG8ktodptDntAQx7kJ6WmgyJGCBGgtBGwngkc9qDkoLD",
  "Dxyvgga3t9eF7b3CggCxejpkx6MbX7e3AGdKKaMVAtng",
  "5T3qEhC47mTXrjh4DX8hcp5iFR5DvsY5STRcowFqAqaZ",
] as const;

const ALLOWED = new Set<string>(LAUNCH_ALLOWLIST);

export function walletCanLaunch(pubkey: string | null | undefined): boolean {
  if (!pubkey) return false;
  return ALLOWED.has(pubkey);
}

/** Devnet and testnet directories show every token on that cluster. */
export function directoryListsAllCreators(): boolean {
  const network = (process.env.NEXT_PUBLIC_NETWORK || "mainnet").toLowerCase();
  return network === "devnet" || network === "testnet";
}

export function tokenListedForDirectory(creator: string | null | undefined): boolean {
  if (directoryListsAllCreators()) return true;
  return walletCanLaunch(creator);
}
