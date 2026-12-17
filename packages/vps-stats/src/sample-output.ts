import fs from "node:fs";

/** How many of the latest samples the output file keeps. Readers (genie-local's
 *  stats.ts and stats-history.mjs) take only the last parseable line; a few more
 *  keep `tail -n 3` useful. At ~8 KB a sample the file stays under ~25 KB. */
export const KEEP_SAMPLES = 3;

export interface SampleSink {
  /** Take one NDJSON line (with its trailing newline). Never throws. */
  write(line: string): void;
}

export interface SampleSinkOptions {
  /** The file readers open (e.g. /run/genie/stats.jsonl), or null for none. */
  outputPath: string | null;
  /** Print each line on stdout: a plain run with neither a file nor a postback. */
  toStdout: boolean;
  keep?: number;
  stdout?: (line: string) => void;
  stderr?: (text: string) => void;
}

/**
 * Where samples go. The file is never appended to: the last `keep` lines are
 * written to `<path>.tmp` and renamed over `<path>`, so a reader sees the old or
 * the new file whole (never a partial or missing one) and the size is bounded
 * for good, restarts included. (A reader that tails the path by name sees the
 * new file on its next open; one holding a descriptor to the old inode would stop
 * seeing updates, but none of the readers does that.) A failed write (full
 * disk, missing directory) is logged once per distinct error and the next sample
 * tries again.
 */
export function createSampleSink(opts: SampleSinkOptions): SampleSink {
  const keep = opts.keep ?? KEEP_SAMPLES;
  const stdout = opts.stdout ?? ((l: string) => void process.stdout.write(l));
  const stderr = opts.stderr ?? ((t: string) => void process.stderr.write(t));
  const recent: string[] = [];
  let lastError: string | null = null;

  return {
    write(line: string): void {
      if (opts.toStdout) stdout(line);
      if (!opts.outputPath) return;
      recent.push(line);
      if (recent.length > keep) recent.splice(0, recent.length - keep);
      const tmp = `${opts.outputPath}.tmp`;
      try {
        fs.writeFileSync(tmp, recent.join(""));
        fs.renameSync(tmp, opts.outputPath);
        lastError = null;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (message !== lastError) {
          lastError = message;
          stderr(`[genie-stats-daemon] cannot write ${opts.outputPath}: ${message} (will retry each sample)\n`);
        }
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // nothing more to do
        }
      }
    },
  };
}
