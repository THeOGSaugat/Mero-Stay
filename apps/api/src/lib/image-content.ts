import { DocumentContentError, stripDocumentMetadata } from "./document-content.js";

/**
 * Photo uploads (Phase 15, ADR 0021): listing photos and review photos. Same rules as verification
 * documents (ADR 0016), narrowed to images:
 * - the type comes from the bytes (JPEG, PNG, WebP), never from the name or the header alone;
 * - at most 5 MB;
 * - metadata is removed before storage (JPEG/PNG as in Phase 10; WebP: EXIF and XMP chunks and
 *   their flags). Pixels are not re-encoded or resized (owner decision 2026-11-28: no image
 *   library; a recorded gap).
 */
export const PHOTO_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type PhotoMimeType = (typeof PHOTO_MIME_TYPES)[number];
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniffImageType(bytes: Buffer): PhotoMimeType | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 16 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/** WebP (RIFF): drops EXIF and XMP chunks, clears their VP8X flags, fixes the RIFF size. */
function stripWebp(bytes: Buffer): Buffer {
  const declared = bytes.readUInt32LE(4) + 8;
  if (declared > bytes.length || declared < 20) throw new DocumentContentError("truncated WebP");
  const parts: Buffer[] = [];
  let offset = 12;
  let sawImage = false;
  while (offset < declared) {
    if (offset + 8 > declared) throw new DocumentContentError("truncated WebP");
    const type = bytes.subarray(offset, offset + 4).toString("latin1");
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2); // chunks are padded to an even length
    if (end > declared) throw new DocumentContentError("truncated WebP");
    if (type === "EXIF" || type === "XMP ") {
      offset = end;
      continue;
    }
    let chunk = bytes.subarray(offset, end);
    if (type === "VP8X") {
      chunk = Buffer.from(chunk);
      chunk[8] = chunk[8]! & ~0x0c; // clear the EXIF (0x08) and XMP (0x04) flags
    }
    if (type === "VP8 " || type === "VP8L" || type === "ANIM") sawImage = true;
    parts.push(chunk);
    offset = end;
  }
  if (!sawImage) throw new DocumentContentError("WebP has no image data");
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
}

/** The bytes to store, without metadata. Throws DocumentContentError for a malformed file. */
export function stripImageMetadata(bytes: Buffer, type: PhotoMimeType): Buffer {
  if (type === "image/webp") return stripWebp(bytes);
  return stripDocumentMetadata(bytes, type);
}

/** Validates and cleans an uploaded photo; problems are user-facing messages. */
export function preparePhoto(
  bytes: Buffer,
  declaredType: string | undefined,
): { ok: true; bytes: Buffer; type: PhotoMimeType } | { ok: false; code: string; message: string } {
  if (bytes.length === 0) return { ok: false, code: "PHOTO_EMPTY", message: "The file is empty." };
  if (bytes.length > MAX_PHOTO_BYTES) {
    return { ok: false, code: "PHOTO_TOO_LARGE", message: "Photos can be at most 5 MB." };
  }
  const type = sniffImageType(bytes);
  if (!type) {
    return {
      ok: false,
      code: "PHOTO_TYPE_NOT_ALLOWED",
      message: "Upload a JPEG, PNG or WebP image.",
    };
  }
  const declared = declaredType?.split(";")[0]?.trim().toLowerCase();
  if (declared && declared !== type) {
    return {
      ok: false,
      code: "PHOTO_TYPE_MISMATCH",
      message: `The file is ${type}, but it was sent as ${declared}.`,
    };
  }
  try {
    return { ok: true, bytes: stripImageMetadata(bytes, type), type };
  } catch (err) {
    if (err instanceof DocumentContentError) {
      return { ok: false, code: "PHOTO_CONTENT_INVALID", message: "The image file is damaged." };
    }
    throw err;
  }
}
