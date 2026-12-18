// Files the manager serves to anyone, for mail: the wisp a signed mail shows
// (mail-signature.ts), GET /api/public/mail/<file>. Mail clients and their
// image proxies fetch it with no credentials, so it's public. The URL is the
// same in every mail and nothing about who fetched it is kept: it can't tell
// who opened which mail. Cached for a year: a new look is a new file name
// (WISP_GIF_FILE), and the old file stays, since mail already sent asks for it.

import { createHash } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WISP_GIF_FILE = "spiridush-wisp-1.gif";
export const WISP_GIF_PATH = `/api/public/mail/${WISP_GIF_FILE}`;

const here = path.dirname(fileURLToPath(import.meta.url));

/** packages/manager/assets/mail/<file>: from src/mail/ here, and from a build's dist/mail/ alike. */
export function wispGifPath(): string {
  return path.resolve(here, "../../assets/mail", WISP_GIF_FILE);
}

let cached: { bytes: Buffer; etag: string } | null | undefined;

/** The GIF's bytes, read once; null when the file is missing (said once in the log). */
function wispGif(): { bytes: Buffer; etag: string } | null {
  if (cached !== undefined) return cached;
  try {
    const bytes = fs.readFileSync(wispGifPath());
    cached = { bytes, etag: `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"` };
  } catch (err: unknown) {
    console.warn(`[mail] ${WISP_GIF_FILE} can't be read, signed mail shows no wisp:`, err instanceof Error ? err.message : String(err));
    cached = null;
  }
  return cached;
}

/** Answer a request for a mail asset; false when the path isn't one. */
export function handleMailAsset(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if ((req.url ?? "").split("?")[0] !== WISP_GIF_PATH) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" }).end();
    return true;
  }
  const gif = wispGif();
  if (!gif) {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
    return true;
  }
  const headers = {
    "Cache-Control": "public, max-age=31536000, immutable",
    ETag: gif.etag,
    "X-Content-Type-Options": "nosniff",
  };
  if (req.headers["if-none-match"] === gif.etag) {
    res.writeHead(304, headers).end();
    return true;
  }
  res.writeHead(200, { ...headers, "Content-Type": "image/gif", "Content-Length": String(gif.bytes.byteLength) });
  res.end(req.method === "HEAD" ? undefined : gif.bytes);
  return true;
}
