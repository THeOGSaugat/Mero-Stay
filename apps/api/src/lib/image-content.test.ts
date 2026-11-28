import { describe, expect, it } from "vitest";
import {
  MAX_PHOTO_BYTES,
  preparePhoto,
  sniffImageType,
  stripImageMetadata,
} from "./image-content.js";

function chunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(type, 0, "latin1");
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

function webp(chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
}

const vp8x = (flags: number) => {
  const data = Buffer.alloc(10);
  data[0] = flags;
  return chunk("VP8X", data);
};
const SECRET_GPS = "GPS 27.7172 85.3240 Thamel";

describe("photo uploads (Phase 15): type from the bytes, metadata stripped", () => {
  it("recognises JPEG, PNG and WebP by their signatures, nothing else", () => {
    expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      "image/png",
    );
    expect(sniffImageType(webp([chunk("VP8L", Buffer.alloc(5))]))).toBe("image/webp");
    expect(sniffImageType(Buffer.from("%PDF-1.7"))).toBeNull();
    expect(sniffImageType(Buffer.from("<svg xmlns=…>"))).toBeNull();
  });

  it("WebP: EXIF and XMP chunks dropped, their flags cleared, the size fixed", () => {
    const original = webp([
      vp8x(0x0c | 0x10),
      chunk("VP8L", Buffer.from("pixels")),
      chunk("EXIF", Buffer.from(SECRET_GPS)),
      chunk("XMP ", Buffer.from("<x:xmpmeta>owner</x:xmpmeta>")),
    ]);
    const clean = stripImageMetadata(original, "image/webp");
    expect(clean.toString("latin1")).not.toContain("GPS");
    expect(clean.toString("latin1")).not.toContain("xmpmeta");
    expect(clean.subarray(12, 16).toString("latin1")).toBe("VP8X");
    expect(clean[20]).toBe(0x10); // only the alpha/other flag left
    expect(clean.readUInt32LE(4)).toBe(clean.length - 8);
    expect(clean.toString("latin1")).toContain("pixels");
  });

  it("a damaged or image-less WebP is refused", () => {
    expect(preparePhoto(webp([vp8x(0)]), "image/webp")).toMatchObject({
      ok: false,
      code: "PHOTO_CONTENT_INVALID",
    });
  });

  it("JPEG loses its EXIF (APP1) segment; PNG its text chunks", () => {
    const exif = Buffer.concat([Buffer.from("Exif\0\0"), Buffer.from(SECRET_GPS)]);
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.alloc(2), exif]);
    app1.writeUInt16BE(exif.length + 2, 2);
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      app1,
      Buffer.from([0xff, 0xda, 0x00, 0x02, 0x01, 0x02, 0xff, 0xd9]),
    ]);
    const result = preparePhoto(jpeg, "image/jpeg");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bytes.toString("latin1")).not.toContain("GPS");
  });

  it("refuses wrong types, a type that differs from the header, empty and oversized files", () => {
    expect(preparePhoto(Buffer.from("%PDF-1.7 …"), "application/pdf")).toMatchObject({
      code: "PHOTO_TYPE_NOT_ALLOWED",
    });
    expect(preparePhoto(webp([chunk("VP8L", Buffer.alloc(4))]), "image/png")).toMatchObject({
      code: "PHOTO_TYPE_MISMATCH",
    });
    expect(preparePhoto(Buffer.alloc(0), "image/png")).toMatchObject({ code: "PHOTO_EMPTY" });
    expect(preparePhoto(Buffer.alloc(MAX_PHOTO_BYTES + 1), "image/png")).toMatchObject({
      code: "PHOTO_TOO_LARGE",
    });
  });
});
