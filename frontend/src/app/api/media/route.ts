import { NextRequest } from "next/server";
import { sniffedStillImageMime } from "@/lib/imageUploadLimits";
import {
  extractIpfsPath,
  isAllowedIpfsFetchUrl,
  pinataDedicatedGatewayHost,
  safeIpfsPath,
} from "@/lib/ipfs";

export const runtime = "nodejs";

async function fetchIpfs(
  path: string
): Promise<{ res: Response; url: string } | null> {
  const jwt = process.env.PINATA_JWT?.trim();
  const dedicated = `https://${pinataDedicatedGatewayHost()}/ipfs/${path}`;
  const candidates: { url: string; headers?: HeadersInit }[] = [
    {
      url: dedicated,
      headers: jwt
        ? { Authorization: `Bearer ${jwt}`, Accept: "*/*" }
        : { Accept: "*/*" },
    },
    {
      url: dedicated,
      headers: jwt
        ? { "x-pinata-gateway-token": jwt, Accept: "*/*" }
        : { Accept: "*/*" },
    },
    { url: `https://gateway.pinata.cloud/ipfs/${path}`, headers: { Accept: "*/*" } },
    { url: `https://ipfs.io/ipfs/${path}`, headers: { Accept: "*/*" } },
    { url: `https://dweb.link/ipfs/${path}`, headers: { Accept: "*/*" } },
  ];

  for (const c of candidates) {
    try {
      const res = await fetch(c.url, {
        headers: c.headers,
        cache: "force-cache",
      });
      if (res.ok) return { res, url: c.url };
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Proxy IPFS media through the dedicated Pinata gateway (avoids public 429s). */
export async function GET(request: NextRequest) {
  const cidParam = request.nextUrl.searchParams.get("cid");
  const rawUrl = request.nextUrl.searchParams.get("url");

  const path = safeIpfsPath(cidParam) || (rawUrl ? extractIpfsPath(rawUrl) : null);
  if ((cidParam || rawUrl) && !path) {
    if (rawUrl && !isAllowedIpfsFetchUrl(rawUrl)) {
      return Response.json({ error: "URL not allowed" }, { status: 400 });
    }
    return Response.json({ error: "Invalid content id" }, { status: 400 });
  }

  if (!path) {
    return Response.json({ error: "Missing cid or url" }, { status: 400 });
  }

  // Fast path: redirect to the dedicated gateway so the browser hits CDN directly.
  const jwt = process.env.PINATA_JWT?.trim();
  const dedicated = `https://${pinataDedicatedGatewayHost()}/ipfs/${path}`;
  if (!jwt) {
    return Response.redirect(dedicated, 302);
  }

  const hit = await fetchIpfs(path);
  if (!hit) {
    // Last resort: still send the browser to the public dedicated URL.
    return Response.redirect(dedicated, 302);
  }

  const bytes = new Uint8Array(await hit.res.arrayBuffer());
  if (bytes.byteLength > 2_000_000) {
    return Response.json({ error: "Media is too large" }, { status: 413 });
  }
  const sniffed = sniffedStillImageMime(bytes);
  if (!sniffed) {
    return Response.json({ error: "Unsupported media type" }, { status: 415 });
  }
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": sniffed,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
      "Cache-Control": "public, max-age=86400, s-maxage=604800, immutable",
      "CDN-Cache-Control": "public, s-maxage=604800, immutable",
    },
  });
}
