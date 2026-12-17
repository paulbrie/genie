// The sample sink: bounded file replaced atomically, survives write failures,
// and prints on stdout only when there is neither a file nor a postback.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createSampleSink, KEEP_SAMPLES } from "./sample-output.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genie-sink-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const line = (n: number) => JSON.stringify({ type: "stats", ts: n, pad: "x".repeat(100) }) + "\n";

describe("createSampleSink", () => {
  it("keeps only the last few samples, however many are written, with no temp file left", () => {
    const out = path.join(dir, "a.jsonl");
    const sink = createSampleSink({ outputPath: out, toStdout: false });
    for (let i = 1; i <= 500; i++) sink.write(line(i));
    const lines = fs.readFileSync(out, "utf8").split("\n").filter(Boolean);
    expect(lines.map((l) => JSON.parse(l).ts)).toEqual([498, 499, 500]);
    expect(lines).toHaveLength(KEEP_SAMPLES);
    expect(fs.existsSync(`${out}.tmp`)).toBe(false);
  });

  it("replaces the file by rename: the inode changes and the old content is replaced whole", () => {
    const out = path.join(dir, "b.jsonl");
    fs.writeFileSync(out, "old stale line from before a restart\n");
    const sink = createSampleSink({ outputPath: out, toStdout: false });
    sink.write(line(1));
    const before = fs.statSync(out).ino;
    sink.write(line(2));
    expect(fs.statSync(out).ino).not.toBe(before);
    expect(fs.readFileSync(out, "utf8")).not.toContain("old stale");
  });

  it("a failed write (missing directory) is logged once, never throws, and recovers", () => {
    const missing = path.join(dir, "gone", "c.jsonl");
    const errs: string[] = [];
    const sink = createSampleSink({ outputPath: missing, toStdout: false, stderr: (t) => errs.push(t) });
    expect(() => {
      sink.write(line(1));
      sink.write(line(2));
      sink.write(line(3));
    }).not.toThrow();
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("cannot write");
    fs.mkdirSync(path.dirname(missing));
    sink.write(line(4));
    expect(fs.readFileSync(missing, "utf8").split("\n").filter(Boolean)).toHaveLength(KEEP_SAMPLES);
    expect(errs).toHaveLength(1);
  });

  it("stdout only when asked (neither file nor postback)", () => {
    const seen: string[] = [];
    createSampleSink({ outputPath: null, toStdout: true, stdout: (l) => seen.push(l) }).write(line(1));
    expect(seen).toHaveLength(1);
    createSampleSink({ outputPath: path.join(dir, "d.jsonl"), toStdout: false, stdout: (l) => seen.push(l) }).write(line(2));
    expect(seen).toHaveLength(1);
  });
});
