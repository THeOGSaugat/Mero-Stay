import type { Response } from "express";

/**
 * Sends a stored photo (Phase 15, ADR 0021). `cache` = "public" for a public listing photo (or an
 * approved review photo), "private" for owner/admin views. Never a storage URL; the stored
 * (sniffed) type; sandboxed and nosniff so a crafted file cannot run as a page.
 */
export function sendPhoto(
  res: Response,
  photo: { mimeType: string },
  body: Buffer,
  cache: "public" | "private",
): void {
  res.setHeader("Content-Type", photo.mimeType);
  res.setHeader("Content-Length", String(body.length));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Cache-Control", cache === "public" ? "public, max-age=300" : "private, no-store");
  res.status(200).end(body);
}
