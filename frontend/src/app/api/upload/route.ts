import { NextRequest } from "next/server";
import {
  IMAGE_TYPE_ERROR,
  MAX_COMPRESSED_IMAGE_BYTES,
  isAllowedTokenImageType,
  sniffedStillImageMime,
} from "@/lib/imageUploadLimits";
import { websiteHref, xHandle } from "@/lib/socialLinks";

const PINATA_JWT = process.env.PINATA_JWT;
const PINATA_GATEWAY = "https://gateway.pinata.cloud/ipfs";

export async function POST(request: NextRequest) {
  try {
    if (!PINATA_JWT?.trim()) {
      console.error("[upload] PINATA_JWT is missing — set it in .env.local");
      return Response.json(
        { error: "Pinata is not configured (PINATA_JWT missing)" },
        { status: 503 }
      );
    }

    const formData = await request.formData();

    const image = formData.get("image") as File | null;
    const name = String(formData.get("name") ?? "").trim();
    const symbol = String(formData.get("symbol") ?? "").trim();
    const description = String(formData.get("description") ?? "").trim();
    const twitter = xHandle(String(formData.get("twitter") ?? ""));
    const telegram = formData.get("telegram") as string | null;
    const website = websiteHref(String(formData.get("website") ?? ""));

    if (!name || !symbol || !description) {
      return Response.json(
        { error: "Missing required fields: name, symbol, description" },
        { status: 400 }
      );
    }
    if (name.length > 32 || symbol.length > 10 || description.length > 4000) {
      return Response.json(
        { error: "Name, symbol, or description is too long" },
        { status: 400 }
      );
    }
    if (twitter && twitter.length > 15) {
      return Response.json({ error: "Invalid X handle" }, { status: 400 });
    }
    if (website && website.length > 200) {
      return Response.json({ error: "Website is too long" }, { status: 400 });
    }
    if (telegram && (telegram.length > 64 || /[\r\n]/.test(telegram))) {
      return Response.json({ error: "Invalid Telegram" }, { status: 400 });
    }

    const hasImage = image instanceof File && image.size > 0;

    let imageUri = "";
    let sniffed: string | null = null;

    if (hasImage) {
      if (image.size > MAX_COMPRESSED_IMAGE_BYTES) {
        return Response.json(
          {
            error: `Image must be ≤ ${Math.round(MAX_COMPRESSED_IMAGE_BYTES / 1024)}KB after compression`,
            details: `Received ${image.size} bytes`,
          },
          { status: 413 }
        );
      }
      if (!isAllowedTokenImageType(image.type)) {
        return Response.json(
          { error: IMAGE_TYPE_ERROR },
          { status: 400 }
        );
      }
      sniffed = sniffedStillImageMime(new Uint8Array(await image.arrayBuffer()));
      if (!sniffed) {
        return Response.json(
          { error: IMAGE_TYPE_ERROR },
          { status: 400 }
        );
      }
      const ext =
        sniffed === "image/jpeg" ? "jpg" : sniffed.split("/")[1] || "png";
      // Pinata expects multipart field name "file" with a filename for many clients.
      // The browser-supplied name is ignored so it cannot carry a path or HTML payload.
      const imageFormData = new FormData();
      const filename = `token-image.${ext}`;
      const pinned = new File([image], filename, { type: sniffed });
      imageFormData.append("file", pinned, filename);
      imageFormData.append(
        "pinataMetadata",
        JSON.stringify({ name: `${symbol}-image` })
      );

      const imageRes = await fetch(
        "https://api.pinata.cloud/pinning/pinFileToIPFS",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${PINATA_JWT}` },
          body: imageFormData,
        }
      );

      if (!imageRes.ok) {
        const err = await imageRes.text();
        console.error("[upload] pinFileToIPFS failed:", imageRes.status, err);
        return Response.json({ error: "Pinata image upload failed" }, { status: 502 });
      }

      const imageData = (await imageRes.json()) as {
        IpfsHash?: string;
        cid?: string;
      };
      const imageCid = imageData.IpfsHash ?? imageData.cid;
      if (!imageCid) {
        return Response.json(
          { error: "Pinata image upload returned no CID" },
          { status: 502 }
        );
      }
      imageUri = `${PINATA_GATEWAY}/${imageCid}`;
    }

    // Metaplex-style metadata JSON (image optional — UI falls back to initials)
    const metadata: Record<string, unknown> = {
      name,
      symbol,
      description,
      ...(imageUri ? { image: imageUri } : { image: "" }),
      properties: hasImage
        ? {
            files: [{ uri: imageUri, type: sniffed || "image/png" }],
            category: "image",
          }
        : { category: "image" },
    };

    const attributes: { trait_type: string; value: string }[] = [];
    if (twitter) attributes.push({ trait_type: "twitter", value: twitter });
    if (telegram) attributes.push({ trait_type: "telegram", value: telegram });
    if (website) {
      attributes.push({ trait_type: "website", value: website });
      metadata.external_url = website;
    }
    if (attributes.length > 0) metadata.attributes = attributes;

    const metadataRes = await fetch(
      "https://api.pinata.cloud/pinning/pinJSONToIPFS",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PINATA_JWT}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          pinataContent: metadata,
          pinataMetadata: { name: `${symbol}-metadata` },
        }),
      }
    );

    if (!metadataRes.ok) {
      const err = await metadataRes.text();
      console.error("[upload] pinJSONToIPFS failed:", metadataRes.status, err);
      return Response.json({ error: "Pinata metadata upload failed" }, { status: 502 });
    }

    const metadataData = (await metadataRes.json()) as {
      IpfsHash?: string;
      cid?: string;
    };
    const metaCid = metadataData.IpfsHash ?? metadataData.cid;
    if (!metaCid) {
      return Response.json(
        { error: "Pinata metadata returned no CID" },
        { status: 502 }
      );
    }
    const metadataUri = `${PINATA_GATEWAY}/${metaCid}`;

    return Response.json({ uri: metadataUri, imageUri: imageUri || null });
  } catch (error) {
    console.error("[upload]", error);
    return Response.json({ error: "Upload failed" }, { status: 500 });
  }
}
