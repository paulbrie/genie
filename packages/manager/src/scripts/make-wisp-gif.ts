// Write the Spiridush wisp GIF that signed mail shows (mail/wisp-gif.ts) to
// packages/manager/assets/mail/, where the manager serves it from
// (mail/mail-assets.ts). Run via `npm run mail:wisp-gif`; no network, no
// image library, the same bytes every run. A new look gets a new file name
// (WISP_GIF_FILE): mail already sent keeps asking for the old one, cached for
// a year, so that one stays as it is.

import fs from "node:fs";
import path from "node:path";
import { WISP_GIF_FILE, wispGifPath } from "../mail/mail-assets.js";
import { makeWispGif } from "../mail/wisp-gif.js";

const bytes = makeWispGif();
const file = wispGifPath();
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, bytes);
console.log(`[mail] ${WISP_GIF_FILE}: ${bytes.byteLength} bytes → ${file}`);
