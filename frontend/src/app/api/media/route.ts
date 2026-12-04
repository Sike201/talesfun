import { NextRequest } from "next/server";
import {
  extractIpfsPath,
  isAllowedIpfsFetchUrl,
  pinataDedicatedGatewayHost,
  safeIpfsPath,
} from "@/lib/ipfs";

export const runtime = "nodejs";

/** Send the browser straight to the Pinata CDN. */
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

  const dedicated = `https://${pinataDedicatedGatewayHost()}/ipfs/${path}`;
  return Response.redirect(dedicated, 302);
}
