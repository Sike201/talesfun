/** Max size for the file the user selects (before compression). */
export const MAX_IMAGE_UPLOAD_BYTES = 3 * 1024 * 1024;

/** Max size of the file we store / send to Pinata. */
export const MAX_COMPRESSED_IMAGE_BYTES = 250 * 1024;

/** Longest edge after resize. */
export const MAX_IMAGE_DIMENSION = 1280;

/** Animated / non-still image types we never accept. */
export const BLOCKED_IMAGE_MIME_TYPES = [
  "image/gif",
  "image/apng",
] as const;

const BLOCKED_SET = new Set<string>(BLOCKED_IMAGE_MIME_TYPES);

/**
 * Still images only: any `image/*` MIME except animated formats (GIF / APNG).
 * PNG, JPEG, WebP, AVIF, BMP, TIFF, HEIC, etc. are fine.
 */
export function isAllowedTokenImageType(mime: string | null | undefined): boolean {
  if (!mime) return false;
  const t = mime.toLowerCase().trim().split(";")[0]?.trim() ?? "";
  if (!t.startsWith("image/")) return false;
  if (BLOCKED_SET.has(t)) return false;
  // SVG and XML are active content. Serving them from this origin is XSS.
  if (t.includes("svg") || t.includes("xml") || t === "image/svg+xml") return false;
  return true;
}

/** Identify a still image from its bytes. SVG, HTML, and GIF return null. */
export function sniffedStillImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 4) {
    const head = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 64))).trimStart().toLowerCase();
    if (head.startsWith("<") || head.startsWith("<?xml") || head.includes("<svg")) return null;
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return null;
  }
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand.startsWith("hei") || brand === "mif1" || brand === "msf1") return "image/heic";
  }
  return null;
}

export const IMAGE_TYPE_ERROR =
  "Still images only — GIF and other animated formats are not allowed";

/**
 * Prefer common still formats in the picker; GIF is omitted on purpose.
 * Runtime still validates via `isAllowedTokenImageType`.
 */
export const IMAGE_FILE_ACCEPT = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/tiff",
  "image/heic",
  "image/heif",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".avif",
  ".bmp",
  ".tif",
  ".tiff",
  ".heic",
  ".heif",
].join(",");
