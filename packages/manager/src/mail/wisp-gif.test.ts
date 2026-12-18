// The wisp GIF: the file served is what the generator makes, and it decodes
// (with a decoder written here, not the encoder's own code) to the frames the
// rasterizer drew, at the brand's blink timing, looping for ever.
import fs from "node:fs";
import { describe, it, expect } from "vitest";
import { wispGifPath } from "./mail-assets.js";
import { BLENDS, blinkFrames, encodeGif, eyeOpen, lzw, makeWispGif, palette, rasterize, WISP_GIF_SCALE, WISP_GIF_SHOWN } from "./wisp-gif.js";

/** GIF's LZW, decoded the textbook way. */
function unlzw(data: Uint8Array, min: number): number[] {
  const clear = 1 << min;
  const eoi = clear + 1;
  let size = min + 1;
  let dict: number[][] = [];
  let prev: number[] | null = null;
  const reset = () => {
    dict = Array.from({ length: eoi + 1 }, (_, i) => (i < clear ? [i] : []));
    size = min + 1;
    prev = null;
  };
  reset();
  const out: number[] = [];
  let bit = 0;
  for (;;) {
    if (bit + size > data.length * 8) throw new Error("ran out of data before the end code");
    let code = 0;
    for (let i = 0; i < size; i++, bit++) code |= ((data[bit >> 3] >> (bit & 7)) & 1) << i;
    if (code === clear) {
      reset();
      continue;
    }
    if (code === eoi) break;
    let entry: number[];
    if (code < dict.length) entry = dict[code];
    else if (code === dict.length && prev) entry = [...prev, prev[0]];
    else throw new Error(`bad code ${code}`);
    out.push(...entry);
    if (prev && dict.length < 4096) dict.push([...prev, entry[0]]);
    prev = entry;
    if (dict.length === 1 << size && size < 12) size++;
  }
  return out;
}

/** Sub-blocks (length byte, bytes…, 0) joined. */
function joinBlocks(bytes: Uint8Array, at: number): { data: Uint8Array; end: number } {
  const parts: number[] = [];
  let p = at;
  for (let n = bytes[p++]; n; n = bytes[p++]) {
    parts.push(...bytes.subarray(p, p + n));
    p += n;
  }
  return { data: Uint8Array.from(parts), end: p };
}

interface Decoded {
  signature: string;
  width: number;
  height: number;
  colors: number[][];
  loop: number | null;
  frames: { delay: number; disposal: number; transparent: number | null; rect: number[]; canvas: Uint8Array }[];
}

function decodeGif(bytes: Uint8Array): Decoded {
  let p = 6;
  const u16 = () => {
    const v = bytes[p] | (bytes[p + 1] << 8);
    p += 2;
    return v;
  };
  const signature = Buffer.from(bytes.subarray(0, 6)).toString("ascii");
  const width = u16();
  const height = u16();
  const packed = bytes[p];
  p += 3;
  const colors: number[][] = [];
  if (packed & 0x80) for (let i = 0; i < 2 << (packed & 7); i++, p += 3) colors.push([bytes[p], bytes[p + 1], bytes[p + 2]]);
  const canvas = new Uint8Array(width * height);
  const frames: Decoded["frames"] = [];
  let loop: number | null = null;
  let gce = { delay: 0, disposal: 0, transparent: null as number | null };
  for (;;) {
    const b = bytes[p++];
    if (b === 0x3b) break;
    if (b === 0x21) {
      const label = bytes[p++];
      const first = bytes.subarray(p + 1, p + 1 + bytes[p]);
      const { data, end } = joinBlocks(bytes, p);
      p = end;
      if (label === 0xf9) gce = { disposal: (first[0] >> 2) & 7, transparent: first[0] & 1 ? first[3] : null, delay: (first[1] | (first[2] << 8)) * 10 };
      if (label === 0xff && Buffer.from(first).toString("ascii") === "NETSCAPE2.0") loop = data[12] | (data[13] << 8);
      continue;
    }
    if (b !== 0x2c) throw new Error(`unexpected block 0x${b.toString(16)}`);
    const [x, y, w, h] = [u16(), u16(), u16(), u16()];
    if (bytes[p++] & 0x80) throw new Error("a local colour table");
    const min = bytes[p++];
    const { data, end } = joinBlocks(bytes, p);
    p = end;
    const indexes = unlzw(data, min);
    expect(indexes.length).toBe(w * h);
    indexes.forEach((v, i) => {
      if (v !== gce.transparent) canvas[(y + Math.floor(i / w)) * width + x + (i % w)] = v;
    });
    frames.push({ ...gce, rect: [x, y, w, h], canvas: canvas.slice() });
  }
  return { signature, width, height, colors, loop, frames };
}

describe("the wisp GIF", () => {
  it("is the file the manager serves, small, and the same every time", () => {
    const made = makeWispGif();
    expect(Buffer.from(fs.readFileSync(wispGifPath())).equals(Buffer.from(made))).toBe(true);
    expect(Buffer.from(makeWispGif()).equals(Buffer.from(made))).toBe(true);
    expect(made.byteLength).toBeLessThan(30 * 1024);
  });

  it("decodes to the rasterized frames, at 3 times the size shown, looping for ever", () => {
    const gif = decodeGif(makeWispGif());
    const frames = blinkFrames();
    expect(gif).toMatchObject({ signature: "GIF89a", width: WISP_GIF_SHOWN.width * WISP_GIF_SCALE, height: WISP_GIF_SHOWN.height * WISP_GIF_SCALE, loop: 0 });
    expect(gif.colors.slice(0, palette().length)).toEqual(palette());
    expect(gif.frames.map((f) => f.delay)).toEqual(frames.map((f) => f.ms));
    gif.frames.forEach((f, i) => {
      expect(f).toMatchObject({ disposal: 1, transparent: 0 });
      expect(Buffer.from(f.canvas).equals(Buffer.from(rasterize(frames[i].open).pixels))).toBe(true);
    });
    // Only the eyes' rectangle is drawn again after the first frame.
    for (const f of gif.frames.slice(1)) expect(f.rect[2] * f.rect[3]).toBeLessThan(gif.width * gif.height / 4);
  });

  it("is the wisp: transparent around, the body, and eyes that shut and open", () => {
    const count = (pixels: Uint8Array, v: number) => pixels.reduce((n, p) => n + (p === v ? 1 : 0), 0);
    const open = rasterize(1);
    const shut = rasterize(0.1);
    const { width, height } = open;
    for (const i of [0, width - 1, (height - 1) * width, height * width - 1]) expect(open.pixels[i]).toBe(0);
    expect(count(open.pixels, 1)).toBeGreaterThan(width * height * 0.4);
    // The tip leans right: the top row with any body is right of centre.
    const top = open.pixels.findIndex((p) => p !== 0);
    expect(top % width).toBeGreaterThan(width / 2);
    expect(count(open.pixels, 1 + BLENDS)).toBeGreaterThan(40);
    expect(count(shut.pixels, 1 + BLENDS)).toBeLessThan(count(open.pixels, 1 + BLENDS) / 4);
    // The body is the same in every frame: only pixels inside it change.
    open.pixels.forEach((p, i) => expect(p === 0).toBe(shut.pixels[i] === 0));
  });

  it("blinks as the brand does: twice, quickly, then open; 5 s in all, open first", () => {
    const frames = blinkFrames();
    expect(frames.reduce((n, f) => n + f.ms, 0)).toBe(5000);
    expect(frames[0]).toEqual({ open: 1, ms: 1530 });
    expect(frames[frames.length - 1].open).toBe(1);
    for (const f of frames) {
      expect(f.ms % 10).toBe(0);
      expect(f.ms).toBeGreaterThanOrEqual(20);
    }
    expect(frames.filter((f) => f.open === 0.1)).toHaveLength(2);
    expect(eyeOpen(0.5)).toBe(1);
    expect(eyeOpen(0.915)).toBeCloseTo(0.1);
    expect(eyeOpen(0.965)).toBeCloseTo(0.1);
  });
});

describe("lzw", () => {
  it("round-trips, past a full code table and its clear code", () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 8;
    const noisy = Uint8Array.from({ length: 30_000 }, rand);
    expect(unlzw(joinBlocks(lzw(noisy, 3), 0).data, 3)).toEqual([...noisy]);
    const flat = new Uint8Array(10_000);
    expect(unlzw(joinBlocks(lzw(flat, 2), 0).data, 2)).toEqual([...flat]);
    expect(unlzw(joinBlocks(lzw(Uint8Array.of(3), 2), 0).data, 2)).toEqual([3]);
  });

  it("refuses a frame that would leave a pixel showing through", () => {
    const a = { width: 2, height: 1, pixels: Uint8Array.of(1, 1) };
    const b = { width: 2, height: 1, pixels: Uint8Array.of(1, 0) };
    expect(() => encodeGif([{ raster: a, ms: 100 }, { raster: b, ms: 100 }], palette())).toThrow("A pixel turns transparent");
  });
});
