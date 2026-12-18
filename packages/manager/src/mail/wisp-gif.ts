// The Spiridush wisp as a small animated GIF, for the signature of a server's
// mail (mail-signature.ts). Pure and deterministic: no canvas, no image
// library, no clock; `makeWispGif()` gives the same bytes every time, and
// `npm run mail:wisp-gif` writes them to assets/mail/ (src/scripts/
// make-wisp-gif.ts), where the manager serves them from (mail-assets.ts).
// wisp-gif.test.ts checks the file there is still what this makes.
//
// The look is the brand's (genie-local admin/src/brand/spiridus.ts): the same
// body path and eyes on the 32-unit grid, and its blink (sp-blink: a double
// blink, the eyes down to a tenth of their height at 91.5 % and 96.5 % of 5 s).
// In the brand's Deep wish with white eyes, which reads on a white page and on
// a dark one (the admin's black-and-white logo would vanish on a dark mail).
// A GIF has no partial transparency, so the outline is drawn hard (a pixel is
// the wisp when at least half of it is), at 3 times the size it's shown at:
// shown at 13 × 20 px the client scales it down smoothly, with no halo of a
// background it was blended on. The eyes' edges, inside the body, are blended.

/** The brand's wisp body on the 32 × 32 grid (spiridus.ts WISP_BODY). */
export const WISP_BODY = "M16 28.5c-4.4 0-8-3.4-8-7.8 0-5.6 4.6-8.6 8.4-12.4 1.6-1.6 2.4-3.4 2.2-5.3 3.8 1.6 5.4 5.6 5.4 10.2v7.5c0 4.4-3.6 7.8-8 7.8Z";
/** Its eyes (spiridus.ts WISP_EYES). */
export const WISP_EYES = [
  { cx: 13.4, cy: 19.5, rx: 1.7, ry: 2.3 },
  { cx: 18.8, cy: 19.5, rx: 1.7, ry: 2.3 },
] as const;

/** Deep wish, the brand's wisp on light grounds. */
export const BODY_RGB: Rgb = [0x88, 0x39, 0xef];
export const EYE_RGB: Rgb = [0xff, 0xff, 0xff];

/** The size it's shown at in a mail (CSS px), and the GIF's own: 3 times that. */
export const WISP_GIF_SHOWN = { width: 13, height: 20 } as const;
export const WISP_GIF_SCALE = 3;

type Rgb = [number, number, number];
type Pt = [number, number];

// ─── The shape ──────────────────────────────────────────────────────────────

/** The points along an SVG path (M, L, H, V, C, Z, absolute or relative), each
 *  curve as `steps` segments. As tools/cos-tui's wisp.ts reads the same path. */
export function flatten(d: string, steps = 24): Pt[] {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
  const out: Pt[] = [];
  let x = 0;
  let y = 0;
  let cmd = "";
  let i = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case "M":
      case "L":
        x = ox + num();
        y = oy + num();
        out.push([x, y]);
        break;
      case "H":
        x = ox + num();
        out.push([x, y]);
        break;
      case "V":
        y = oy + num();
        out.push([x, y]);
        break;
      case "C": {
        const [x1, y1, x2, y2, x3, y3] = [ox + num(), oy + num(), ox + num(), oy + num(), ox + num(), oy + num()];
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const u = 1 - t;
          out.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
        }
        x = x3;
        y = y3;
        break;
      }
      case "Z":
        break;
      default:
        i++;
    }
  }
  return out;
}

/** Whether a point is inside a closed polygon (even-odd). */
function inside(poly: readonly Pt[], px: number, py: number): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

// ─── The blink ──────────────────────────────────────────────────────────────

/** CSS's `ease` (cubic-bezier(.25, .1, .25, 1)), the timing between keyframes. */
function ease(p: number): number {
  // Solve x(t) = p by bisection, then y(t).
  const bez = (t: number, a: number, b: number) => 3 * (1 - t) * (1 - t) * t * a + 3 * (1 - t) * t * t * b + t * t * t;
  let lo = 0;
  let hi = 1;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    if (bez(mid, 0.25, 0.25) < p) lo = mid;
    else hi = mid;
  }
  return bez((lo + hi) / 2, 0.1, 1);
}

/** sp-blink: the eyes' height (1 open, 0.1 shut) at `p` of the 5 s cycle. */
export function eyeOpen(p: number): number {
  const stops: [number, number][] = [[0, 1], [0.9, 1], [0.915, 0.1], [0.93, 1], [0.95, 1], [0.965, 0.1], [0.98, 1], [1, 1]];
  for (let i = 1; i < stops.length; i++) {
    const [p0, v0] = stops[i - 1];
    const [p1, v1] = stops[i];
    if (p <= p1) return v0 + (v1 - v0) * ease((p - p0) / (p1 - p0));
  }
  return 1;
}

/** One frame: the eyes' height and how long it shows (ms, a multiple of 10). */
export interface BlinkFrame {
  open: number;
  ms: number;
}

/** The blink as frames: the eyes open `before` ms, the brand's double blink
 *  (sampled every 25 ms, as GIF delays of 30 and 20 ms), then open for the rest
 *  of the 5 s. A frame like the one before is merged into it. The first frame
 *  is open-eyed: clients that show only the first frame (Outlook on Windows)
 *  show the wisp as it is. */
export function blinkFrames(before = 1500): BlinkFrame[] {
  const PERIOD = 5000;
  const start = 0.9 * PERIOD;
  const end = PERIOD;
  const frames: BlinkFrame[] = [{ open: 1, ms: before }];
  const round10 = (t: number) => Math.round(t / 10) * 10;
  for (let t = start; t < end; t += 25) {
    const open = Math.round(eyeOpen(t / PERIOD) * 100) / 100;
    const ms = round10(t + 25 - start) - round10(t - start);
    const last = frames[frames.length - 1];
    if (last.open === open) last.ms += ms;
    else frames.push({ open, ms });
  }
  const last = frames[frames.length - 1];
  const rest = start - before;
  if (last.open === 1) last.ms += rest;
  else frames.push({ open: 1, ms: rest });
  return frames;
}

// ─── Rasterising ────────────────────────────────────────────────────────────

/** The palette: 0 transparent, 1 the body, then body-to-eye blends, the last the eye. */
export const BLENDS = 4;

export function palette(): Rgb[] {
  const out: Rgb[] = [[0xff, 0xff, 0xff]];
  for (let k = 0; k <= BLENDS; k++) {
    const t = k / BLENDS;
    out.push(BODY_RGB.map((c, i) => Math.round(c + (EYE_RGB[i] - c) * t)) as Rgb);
  }
  return out;
}

/** A frame's pixels: palette indexes, row by row. */
export interface Raster {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** Samples a pixel is read at, across and down. */
const SAMPLES = 8;

/** The grid's units shown: the body (x 8 to 24, y 3 to 28.5) with half a unit around. */
const TOP = 2.5;
const BOTTOM = 29;

/** Which samples fall in the body, for a scale (the same in every frame). */
const bodyMasks = new Map<number, Uint8Array>();

function bodyMask(width: number, height: number, unit: number, left: number): Uint8Array {
  const known = bodyMasks.get(unit);
  if (known) return known;
  const body = flatten(WISP_BODY);
  const across = width * SAMPLES;
  const mask = new Uint8Array(across * height * SAMPLES);
  for (let j = 0; j < height * SAMPLES; j++) {
    for (let i = 0; i < across; i++) {
      mask[j * across + i] = inside(body, left + ((i + 0.5) / SAMPLES) * unit, TOP + ((j + 0.5) / SAMPLES) * unit) ? 1 : 0;
    }
  }
  bodyMasks.set(unit, mask);
  return mask;
}

export function rasterize(open: number, scale = WISP_GIF_SCALE): Raster {
  const height = WISP_GIF_SHOWN.height * scale;
  const width = WISP_GIF_SHOWN.width * scale;
  const unit = (BOTTOM - TOP) / height;
  const left = 16 - (width * unit) / 2;
  const mask = bodyMask(width, height, unit, left);
  const pixels = new Uint8Array(width * height);
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      let inBody = 0;
      let inEye = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          if (!mask[(py * SAMPLES + sy) * width * SAMPLES + px * SAMPLES + sx]) continue;
          const x = left + (px + (sx + 0.5) / SAMPLES) * unit;
          const y = TOP + (py + (sy + 0.5) / SAMPLES) * unit;
          inBody++;
          for (const e of WISP_EYES) {
            const dx = (x - e.cx) / e.rx;
            const dy = (y - e.cy) / (e.ry * open);
            if (dx * dx + dy * dy <= 1) {
              inEye++;
              break;
            }
          }
        }
      }
      if (inBody * 2 < SAMPLES * SAMPLES) continue;
      pixels[py * width + px] = 1 + Math.round((inEye / inBody) * BLENDS);
    }
  }
  return { width, height, pixels };
}

// ─── GIF89a ─────────────────────────────────────────────────────────────────

/** GIF's LZW: codes of growing width, LSB first, in sub-blocks of at most 255 bytes. */
export function lzw(indexes: Uint8Array, minCodeSize: number): Uint8Array {
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  let size = minCodeSize + 1;
  const emit = (code: number) => {
    acc |= code << bits;
    bits += size;
    while (bits >= 8) {
      out.push(acc & 0xff);
      acc >>>= 8;
      bits -= 8;
    }
  };
  // (code of a string, next index) → the code of the string with it.
  let dict = new Map<number, number>();
  let next = eoi + 1;
  emit(clear);
  let cur = -1;
  for (const index of indexes) {
    if (cur < 0) {
      cur = index;
      continue;
    }
    const key = cur * 256 + index;
    const known = dict.get(key);
    if (known !== undefined) {
      cur = known;
      continue;
    }
    emit(cur);
    if (next < 4096) {
      // The decoder widens its codes when its table reaches 2^size.
      if (next >= 1 << size) size++;
      dict.set(key, next++);
    } else {
      emit(clear);
      dict = new Map();
      next = eoi + 1;
      size = minCodeSize + 1;
    }
    cur = index;
  }
  if (cur >= 0) emit(cur);
  emit(eoi);
  if (bits > 0) out.push(acc & 0xff);
  const blocks: number[] = [];
  for (let i = 0; i < out.length; i += 255) {
    const chunk = out.slice(i, i + 255);
    blocks.push(chunk.length, ...chunk);
  }
  blocks.push(0);
  return Uint8Array.from(blocks);
}

/** A frame for the encoder: its pixels and how long it shows. */
export interface GifFrame {
  raster: Raster;
  ms: number;
}

/** An animated GIF that loops for ever: the first frame whole, each next one
 *  only the rectangle that changed, drawn over the one before (disposal 1).
 *  Index 0 is transparent. A pixel that turns transparent can't be drawn so,
 *  and throws: the wisp's frames differ only inside its body. */
export function encodeGif(frames: GifFrame[], colors: Rgb[]): Uint8Array {
  const { width, height } = frames[0].raster;
  const tableBits = Math.max(1, Math.ceil(Math.log2(colors.length)));
  const bytes: number[] = [];
  const u16 = (n: number) => bytes.push(n & 0xff, (n >> 8) & 0xff);
  bytes.push(...Buffer.from("GIF89a", "ascii"));
  u16(width);
  u16(height);
  bytes.push(0x80 | ((tableBits - 1) << 4) | (tableBits - 1), 0, 0);
  for (let i = 0; i < 1 << tableBits; i++) bytes.push(...(colors[i] ?? [0, 0, 0]));
  // NETSCAPE2.0: loop for ever.
  bytes.push(0x21, 0xff, 0x0b, ...Buffer.from("NETSCAPE2.0", "ascii"), 0x03, 0x01, 0x00, 0x00, 0x00);

  let prev: Uint8Array | null = null;
  for (const { raster, ms } of frames) {
    if (raster.width !== width || raster.height !== height) throw new Error("Frames differ in size");
    let x0 = 0;
    let y0 = 0;
    let x1 = width - 1;
    let y1 = height - 1;
    if (prev) {
      x0 = width;
      y0 = height;
      x1 = -1;
      y1 = -1;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * width + x;
          if (prev[i] === raster.pixels[i]) continue;
          if (raster.pixels[i] === 0) throw new Error("A pixel turns transparent: not drawable over the frame before");
          x0 = Math.min(x0, x);
          y0 = Math.min(y0, y);
          x1 = Math.max(x1, x);
          y1 = Math.max(y1, y);
        }
      }
      // Nothing changed: one pixel, as it was.
      if (x1 < 0) [x0, y0, x1, y1] = [0, 0, 0, 0];
    }
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const sub = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) sub.set(raster.pixels.subarray((y0 + y) * width + x0, (y0 + y) * width + x0 + w), y * w);
    // Graphic control: disposal 1 (keep), transparent index 0, the delay in 1/100 s.
    bytes.push(0x21, 0xf9, 0x04, (1 << 2) | 1);
    u16(Math.round(ms / 10));
    bytes.push(0, 0);
    bytes.push(0x2c);
    u16(x0);
    u16(y0);
    u16(w);
    u16(h);
    bytes.push(0);
    const minCodeSize = Math.max(2, tableBits);
    bytes.push(minCodeSize, ...lzw(sub, minCodeSize));
    prev = raster.pixels;
  }
  bytes.push(0x3b);
  return Uint8Array.from(bytes);
}

/** The wisp, blinking, as a GIF's bytes. */
export function makeWispGif(): Uint8Array {
  const frames = blinkFrames().map((f) => ({ raster: rasterize(f.open), ms: f.ms }));
  return encodeGif(frames, palette());
}
