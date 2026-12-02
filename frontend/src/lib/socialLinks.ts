/** X / Twitter handle only. Full profile URLs collapse to the first path segment. */
export function xHandle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let s = trimmed;
  let fromUrl = false;
  if (!/^https?:\/\//i.test(s) && /^(www\.)?(x|twitter|mobile\.twitter)\.com\//i.test(s)) {
    s = `https://${s}`;
  }
  if (/^https?:\/\//i.test(s)) {
    fromUrl = true;
    try {
      const url = new URL(s);
      const host = url.hostname.replace(/^www\./, "").toLowerCase();
      if (
        host === "x.com" ||
        host === "twitter.com" ||
        host === "mobile.twitter.com"
      ) {
        s = url.pathname.split("/").filter(Boolean)[0] ?? "";
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }
  if (!fromUrl) s = trimmed;
  s = s.replace(/^@/, "").trim();
  if (!s || s.length > 15 || !/^[A-Za-z0-9_]+$/.test(s)) return null;
  return s;
}

export function xProfileUrl(raw: string | null | undefined): string | null {
  const handle = xHandle(raw);
  return handle ? `https://x.com/${handle}` : null;
}

/** http(s) URL. A bare domain gets https://. */
export function websiteHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  try {
    const url = new URL(s);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname.includes(".")) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function websiteLabel(href: string): string {
  try {
    const url = new URL(href);
    const host = url.hostname.replace(/^www\./, "");
    const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
    const label = `${host}${path}`;
    return label.length > 36 ? host : label;
  } catch {
    return href;
  }
}
