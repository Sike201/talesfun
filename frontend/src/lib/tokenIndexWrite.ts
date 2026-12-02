import { Connection, PublicKey } from "@solana/web3.js";
import {
  chainPhaseLabelFromTokenState,
  getReadOnlyProgram,
  getTokenStatePDA,
} from "@/lib/program";
import {
  extractIpfsPath,
  isAllowedIpfsFetchUrl,
  pinataDedicatedGatewayHost,
  safeIpfsPath,
} from "@/lib/ipfs";
import { websiteHref, xHandle } from "@/lib/socialLinks";

export type TokenIndexRow = Record<string, unknown>;

function rpcConnection(): Connection {
  const rpc =
    process.env.SOLANA_RPC_URL ||
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL ||
    "https://api.devnet.solana.com";
  return new Connection(rpc, "confirmed");
}

function cleanText(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
  if (!s) return null;
  return s.slice(0, max);
}

function cleanTelegram(raw: unknown): string | null {
  const s = cleanText(raw, 64);
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https:\/\//i.test(s)) return null;
  return s;
}

function safeImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const path = extractIpfsPath(raw) ?? safeIpfsPath(raw.trim());
  if (path) return `https://gateway.pinata.cloud/ipfs/${path}`;
  if (!isAllowedIpfsFetchUrl(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    if (url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

type PinnedMeta = {
  description: string | null;
  image: string | null;
  twitter: string | null;
  telegram: string | null;
  website: string | null;
};

async function fetchJson(url: string, headers?: HeadersInit): Promise<unknown | null> {
  const res = await fetch(url, {
    headers: { Accept: "application/json", ...headers },
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok || res.status >= 300) return null;
  return res.json() as Promise<unknown>;
}

async function loadPinnedMetadata(uri: string): Promise<PinnedMeta | null> {
  const path = extractIpfsPath(uri);
  if (!path) return null;
  const jwt = process.env.PINATA_JWT?.trim();
  const dedicated = `https://${pinataDedicatedGatewayHost()}/ipfs/${path}`;
  const attempts: { url: string; headers?: HeadersInit }[] = [];
  if (jwt) {
    attempts.push({ url: dedicated, headers: { Authorization: `Bearer ${jwt}` } });
    attempts.push({ url: dedicated, headers: { "x-pinata-gateway-token": jwt } });
  }
  attempts.push({ url: dedicated });
  attempts.push({ url: `https://gateway.pinata.cloud/ipfs/${path}` });
  attempts.push({ url: `https://ipfs.io/ipfs/${path}` });

  let json: unknown = null;
  for (const attempt of attempts) {
    try {
      json = await fetchJson(attempt.url, attempt.headers);
      if (json && typeof json === "object") break;
      json = null;
    } catch {
      json = null;
    }
  }
  if (!json || typeof json !== "object") return null;
  const rec = json as Record<string, unknown>;
  let twitter: string | null = null;
  let telegram: string | null = null;
  let website: string | null = websiteHref(
    typeof rec.external_url === "string" ? rec.external_url : null
  );
  if (Array.isArray(rec.attributes)) {
    for (const attr of rec.attributes) {
      if (!attr || typeof attr !== "object") continue;
      const trait = String((attr as { trait_type?: unknown }).trait_type ?? "").toLowerCase();
      const value = (attr as { value?: unknown }).value;
      if (trait === "twitter") twitter = xHandle(typeof value === "string" ? value : null);
      if (trait === "telegram") telegram = cleanTelegram(value);
      if (trait === "website") {
        website = websiteHref(typeof value === "string" ? value : null) ?? website;
      }
    }
  }
  return {
    description: cleanText(rec.description, 4000),
    image: safeImageUrl(rec.image),
    twitter,
    telegram,
    website,
  };
}

/**
 * Directory row for a mint that already exists on the launchpad program.
 * Identity, phase, pool, and price come from chain. Socials come from the
 * metadata JSON stored at the on-chain URI. The request body is not trusted.
 */
export async function tokenIndexRowFromChain(
  mintStr: string
): Promise<{ row: TokenIndexRow } | { error: string; status: number }> {
  let mint: PublicKey;
  try {
    mint = new PublicKey(mintStr);
  } catch {
    return { error: "Invalid mint", status: 400 };
  }

  const connection = rpcConnection();
  const program = getReadOnlyProgram(connection);
  const [pda] = getTokenStatePDA(mint);
  let state:
    | {
        creator: PublicKey;
        creatorFeeRecipient: PublicKey;
        name: string;
        symbol: string;
        uri: string;
        gammPool: PublicKey;
        totalSupply: { toString(): string };
        solRaised: { toString(): string };
        virtualSolReserve: { toString(): string };
        virtualTokenReserve: { toString(): string };
      }
    | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      state = await (program.account as any).tokenState.fetch(pda);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  if (!state) {
    return { error: "Token is not on-chain yet", status: 404 };
  }

  const phase = chainPhaseLabelFromTokenState(state);
  const vSol = BigInt(state.virtualSolReserve?.toString?.() ?? "0");
  const vToken = BigInt(state.virtualTokenReserve?.toString?.() ?? "0");
  const currentPrice = vToken > BigInt(0) ? Number(vSol) / Number(vToken) : 0;
  const gamm = state.gammPool?.toBase58?.() ?? PublicKey.default.toBase58();
  const uri = typeof state.uri === "string" ? state.uri.trim() : "";

  const row: TokenIndexRow = {
    mint: mint.toBase58(),
    creator: state.creator.toBase58(),
    creator_fee_recipient: state.creatorFeeRecipient.toBase58(),
    name: String(state.name ?? "").trim().slice(0, 32),
    symbol: String(state.symbol ?? "").trim().slice(0, 10),
    uri: uri || null,
    phase,
    total_supply: state.totalSupply?.toString?.() ?? null,
    sol_raised: state.solRaised?.toString?.() ?? "0",
    current_price: Number.isFinite(currentPrice) ? currentPrice : 0,
    gamm_pool: gamm === PublicKey.default.toBase58() ? null : gamm,
  };

  if (uri) {
    const meta = await loadPinnedMetadata(uri);
    if (meta) {
      row.description = meta.description;
      row.about = meta.description;
      row.image_url = meta.image;
      row.twitter = meta.twitter;
      row.telegram = meta.telegram;
      row.website = meta.website;
    }
  }

  return { row };
}
