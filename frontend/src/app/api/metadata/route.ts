import { NextRequest } from "next/server";
import {
  extractIpfsPath,
  isAllowedIpfsFetchUrl,
  pinataDedicatedGatewayHost,
} from "@/lib/ipfs";

export const runtime = "nodejs";

async function fetchJson(url: string, headers?: HeadersInit) {
  const res = await fetch(url, {
    headers: { Accept: "application/json", ...headers },
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok || res.status >= 300) return null;
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (
    contentType.includes("text/html") ||
    contentType.includes("svg") ||
    contentType.includes("javascript")
  ) {
    return null;
  }
  return (await res.json()) as unknown;
}

export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("url");
  if (!raw) {
    return Response.json({ error: "Missing url query parameter" }, { status: 400 });
  }

  const path = extractIpfsPath(raw);
  if (!path && !isAllowedIpfsFetchUrl(raw)) {
    return Response.json({ error: "URL not allowed for metadata fetch" }, { status: 400 });
  }

  const jwt = process.env.PINATA_JWT?.trim();
  const attempts: { url: string; headers?: HeadersInit }[] = [];

  if (path) {
    const dedicated = `https://${pinataDedicatedGatewayHost()}/ipfs/${path}`;
    if (jwt) {
      attempts.push({
        url: dedicated,
        headers: { Authorization: `Bearer ${jwt}` },
      });
      attempts.push({
        url: dedicated,
        headers: { "x-pinata-gateway-token": jwt },
      });
    }
    attempts.push({ url: dedicated });
    attempts.push({ url: `https://gateway.pinata.cloud/ipfs/${path}` });
    attempts.push({ url: `https://ipfs.io/ipfs/${path}` });
  } else if (raw.trim() && isAllowedIpfsFetchUrl(raw)) {
    let direct: URL;
    try {
      direct = new URL(raw.trim());
    } catch {
      return Response.json({ error: "URL not allowed for metadata fetch" }, { status: 400 });
    }
    if (direct.username || direct.password || (direct.protocol !== "https:" && direct.protocol !== "http:")) {
      return Response.json({ error: "URL not allowed for metadata fetch" }, { status: 400 });
    }
    attempts.push({ url: direct.toString() });
  }

  for (const a of attempts) {
    try {
      const json = await fetchJson(a.url, a.headers);
      if (json && typeof json === "object") {
        return Response.json(json, {
          headers: {
            // Metadata JSON is immutable per CID — cache hard so cards hydrate fast.
            "Cache-Control": "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
          },
        });
      }
    } catch {
      /* try next */
    }
  }

  return Response.json({ error: "Failed to load metadata" }, { status: 502 });
}
