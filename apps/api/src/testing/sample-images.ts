import { crc32, deflateSync } from "node:zlib";

/**
 * Small, valid images for tests (Phase 15). `pngWithText` embeds a tEXt chunk (like a camera's
 * metadata) so tests can check it is stripped before storage.
 */
function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData) >>> 0);
  return Buffer.concat([length, typeAndData, crc]);
}

export const PNG_METADATA_MARKER = "GPS 27.7172 85.3240 owner-phone";

/** A 2×2 PNG of one colour, with a text chunk holding PNG_METADATA_MARKER. */
export function pngWithText(rgb: [number, number, number] = [27, 67, 50]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  const row = Buffer.from([0, ...rgb, ...rgb]);
  const pixels = deflateSync(Buffer.concat([row, row]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("tEXt", Buffer.from(`Comment\0${PNG_METADATA_MARKER}`, "latin1")),
    pngChunk("IDAT", pixels),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
