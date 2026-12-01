import { PublicKey } from "@solana/web3.js";

/** Mainnet Dusk program id (also default in dusk-sdk@3.x / 2.27). */
export const DUSK_PROGRAM_ID_MAINNET =
  "DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj";

/**
 * Solana public / Helius Devnet program from Omnipair docs
 * (https://beta.omnipair.fi/docs/developers).
 */
export const DUSK_PROGRAM_ID_DEVNET =
  "9gEvWS1Vqxmd9qr9w5KpEN2PGcn9DN1rE5NptD1ZcqXH";

export const DUSK_LEVERAGE_DELEGATE_ID =
  "5yeZJw1bNer5jq4GVNa7ifsgnM7ivxXQLCK6ro8EJ3Ue";

/**
 * Resolve the Dusk program for this deployment.
 * Wrong ID (mainnet ID on devnet) makes bootstrap silently fall back to V1.
 */
export function resolveDuskProgramId(): string {
  const fromEnv =
    process.env.NEXT_PUBLIC_DUSK_PROGRAM_ID?.trim() ||
    process.env.DUSK_PROGRAM_ID?.trim();
  if (fromEnv) return fromEnv;
  const network = (
    process.env.NEXT_PUBLIC_NETWORK ||
    process.env.SOLANA_NETWORK ||
    ""
  ).toLowerCase();
  if (network === "devnet" || network === "testnet") {
    return DUSK_PROGRAM_ID_DEVNET;
  }
  return DUSK_PROGRAM_ID_MAINNET;
}

export function duskProgramPubkey(): PublicKey {
  return new PublicKey(resolveDuskProgramId());
}
