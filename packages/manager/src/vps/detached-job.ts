// Following a long job that a recipe started detached on a server.
//
// A recipe whose work can outlive one SSH session (genie-local's install waits
// up to an hour for a person to confirm the host on its setup page) starts that
// work as a job of its own on the server, a systemd unit or a setsid process,
// and prints one line as its last: GENIE_FOLLOW {json}. The handlers that run
// recipes (vps:recipe:run and the admin execs) see that line and follow the job
// with short checks over SSH instead of holding one command open: the unit's
// state, the job's exit status, the new bytes of its log, and the installer's
// /setup/status while it serves its setup page. Each check stands alone, so a
// dropped connection, a manager restart or a closed browser tab never touches
// the job, and applying the recipe again follows it again (the recipe sees the
// running job and prints the line with "attached": true instead of starting a
// second one).
//
// Why: until 2026-12-18 genie-local's install.sh ran in the foreground of the
// recipe's SSH exec. Its setup page wait prints nothing; the admin exec closed
// the channel after 10 min without output (and reported success), and the
// installer died on its next write into the dead pipe.

import { StringDecoder } from "node:string_decoder";

/** The prefix of the line a recipe prints, as its last, to be followed. */
export const FOLLOW_MARKER = "GENIE_FOLLOW ";

export interface FollowSpec {
  /** systemd unit name, without ".service" (also named in messages in setsid mode). */
  unit: string;
  /** Root-only directory of the job: pid, rc (exit status), reason (one line on failure). */
  jobDir: string;
  /** The job's log, read from an offset with sudo. */
  log: string;
  kind: "install" | "upgrade";
  /** True when the recipe found the job already running and didn't start one. */
  attached: boolean;
  mode: "systemd" | "setsid";
  /** Stop following after this long (the job goes on). Clamped to [1 min, 4 h]. */
  deadlineSec: number;
  /** The installer's setup page port (its /setup/status), or null. */
  setupPort: number | null;
  /** Root-only file holding the setup page's one-time code, or null. */
  setupCodeFile: string | null;
}

export interface SetupStatus {
  host: string;
  stages: { key: string; label: string; state: string }[];
  ready: boolean;
}

export interface JobProbe {
  /** The probe printed its end line (a cut-off answer is not trusted). */
  complete: boolean;
  /** The unit's ActiveState ("" when unknown or no systemd). */
  unitState: string;
  /** The job's pid (from its pid file) is alive. */
  pidAlive: boolean;
  /** The job's exit status, once it has ended. */
  exitCode: number | null;
  /** The job's one-line reason for a failure ("" when none). */
  reason: string;
  /** install.sh processes running (`bash …deploy/install.sh`), in the job or not. */
  installerProcs: number;
  logSize: number;
  /** Offset the returned log bytes start at. */
  logFrom: number;
  logBytes: Buffer;
  setup: SetupStatus | null;
  setupCode: string;
}

export type FollowOutcome =
  | { status: "succeeded" }
  | { status: "failed"; exitCode: number | null; reason: string; lastLines: string[] }
  | { status: "deadline"; minutes: number }
  | { status: "lost"; failures: number; error: string }
  | { status: "cancelled" };

export const FOLLOW_TIMING = {
  pollMs: 5_000,
  /** While the installer waits for a person: nothing moves for minutes. */
  waitPollMs: 10_000,
  /** A line at least this often, so a quiet stretch shows as alive (and the
   *  renderer's exec timer, reset by every chunk, never runs out). */
  heartbeatMs: 5 * 60_000,
  /** Consecutive failed checks before giving up following (the job goes on). */
  maxProbeFailures: 6,
  /** Consecutive checks finding the job gone without an exit status. */
  goneConfirmations: 2,
};

/** Exec limits of one check (it reads a few files and at most 64 KiB of log). */
export const FOLLOW_PROBE_LIMITS = { timeoutMs: 45_000 } as const;

/** The browser that asked is gone: nobody to show the following to (the job
 *  goes on; applying the recipe again follows it). A socket without a state
 *  (a test's stand-in) counts as open. */
export function wsGone(ws: { readyState?: number }): boolean {
  return typeof ws.readyState === "number" && ws.readyState > 1; // CLOSING, CLOSED
}

const LOG_CHUNK_MAX = 64 * 1024;
const ATTACH_TAIL_BYTES = 6000;
const LAST_LINES = 20;
const OUTPUT_CAP = 1024 * 1024;
const MIN_DEADLINE_SEC = 60;
const MAX_DEADLINE_SEC = 4 * 3600;

const RUNNING_UNIT_STATES = new Set(["active", "activating", "deactivating", "reloading"]);

/** A `bash <dir>/deploy/install.sh` process: what install.sh looks like in ps,
 *  however it was started (by this job, by hand, by an older manager). Anchored
 *  at the start, so it never matches a shell whose script merely mentions the
 *  path (`bash -c '… deploy/install.sh …'`, this probe included). */
export const INSTALLER_PROCESS_RE = "^([^ ]*/)?bash ([^ ]*/)?deploy/install\\.sh( |$)";

const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,63}$/;
const PATH_RE = /^\/[A-Za-z0-9._/-]{1,200}$/;

function safePath(p: unknown): p is string {
  return typeof p === "string" && PATH_RE.test(p) && !p.split("/").some((seg) => seg === ".." || seg === ".");
}

/** The follow line, when it is the output's last non-empty line and valid. */
export function parseFollowMarker(output: string): FollowSpec | null {
  const lines = output.split("\n").map((l) => l.replace(/\r$/, "").trim()).filter((l) => l !== "");
  const last = lines[lines.length - 1];
  if (!last?.startsWith(FOLLOW_MARKER)) return null;
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(last.slice(FOLLOW_MARKER.length));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (raw.v !== 1) return null;
  const unit = typeof raw.unit === "string" ? raw.unit.replace(/\.service$/, "") : "";
  if (!UNIT_RE.test(unit)) return null;
  if (!safePath(raw.jobDir) || !safePath(raw.log)) return null;
  if (raw.kind !== "install" && raw.kind !== "upgrade") return null;
  if (raw.mode !== "systemd" && raw.mode !== "setsid") return null;
  const port = raw.setupPort;
  const setupPort = typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  const setupCodeFile = safePath(raw.setupCodeFile) ? raw.setupCodeFile : null;
  const d = typeof raw.deadlineSec === "number" && Number.isFinite(raw.deadlineSec) ? raw.deadlineSec : 3600;
  return {
    unit,
    jobDir: raw.jobDir,
    log: raw.log,
    kind: raw.kind,
    attached: raw.attached === true,
    mode: raw.mode,
    deadlineSec: Math.min(MAX_DEADLINE_SEC, Math.max(MIN_DEADLINE_SEC, Math.round(d))),
    setupPort,
    setupCodeFile,
  };
}

export function hasFollowMarker(output: string): boolean {
  return parseFollowMarker(output) !== null;
}

function shq(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/** One check, POSIX sh, short: key=value lines, the new log bytes from
 *  `offset` (negative: that many bytes before the end) in base64, then GF_END.
 *  Root-only files are read with `sudo -n` (fails fast, never prompts). */
export function buildProbeCommand(spec: FollowSpec, offset: number): string {
  const off = Math.trunc(offset);
  const lines = [
    `J=${shq(spec.jobDir)}; L=${shq(spec.log)}; U=${shq(`${spec.unit}.service`)}`,
    `echo "GF_UNIT=$(systemctl show -p ActiveState --value "$U" 2>/dev/null)"`,
    `P=$(sudo -n cat "$J/pid" 2>/dev/null); if [ -n "$P" ] && sudo -n kill -0 "$P" 2>/dev/null; then echo GF_PID=alive; else echo GF_PID=gone; fi`,
    `echo "GF_RC=$(sudo -n cat "$J/rc" 2>/dev/null | tr -dc 0-9 | head -c 5)"`,
    `echo "GF_REASON=$(sudo -n cat "$J/reason" 2>/dev/null | head -n 1 | tr -dc '[:print:]' | head -c 300)"`,
    `echo "GF_PROCS=$(pgrep -fc ${shq(INSTALLER_PROCESS_RE)} 2>/dev/null)"`,
    `S=$(sudo -n stat -c %s "$L" 2>/dev/null || echo 0); O=${off}`,
    `if [ "$O" -lt 0 ]; then O=$((S + O)); [ "$O" -lt 0 ] && O=0; fi; [ "$O" -gt "$S" ] && O=0`,
    `N=$((S - O)); [ "$N" -gt ${LOG_CHUNK_MAX} ] && N=${LOG_CHUNK_MAX}`,
    `echo "GF_SIZE=$S"; echo "GF_FROM=$O"`,
  ];
  if (spec.setupPort) {
    lines.push(`echo "GF_STATUS=$(curl -s -m 3 http://127.0.0.1:${spec.setupPort}/setup/status 2>/dev/null | head -c 4000 | tr -d '\\r\\n')"`);
  }
  if (spec.setupCodeFile) {
    lines.push(`echo "GF_CODE=$(sudo -n cat ${shq(spec.setupCodeFile)} 2>/dev/null | tr -dc 0-9a-f | head -c 64)"`);
  }
  lines.push(
    `echo "GF_LOG=$(if [ "$N" -gt 0 ]; then sudo -n tail -c +$((O + 1)) "$L" 2>/dev/null | head -c "$N" | base64 -w0; fi)"`,
    `echo GF_END`,
  );
  return lines.join("\n");
}

function parseSetupStatus(raw: string): SetupStatus | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object") return null;
    const o = v as Record<string, unknown>;
    if (!Array.isArray(o.stages)) return null;
    const stages = o.stages
      .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
      .map((s) => ({
        key: typeof s.key === "string" ? s.key : "",
        label: typeof s.label === "string" ? s.label : "",
        state: typeof s.state === "string" ? s.state : "",
      }))
      .filter((s) => s.key);
    return { host: typeof o.host === "string" ? o.host : "", stages, ready: o.ready === true };
  } catch {
    return null;
  }
}

function toInt(v: string | undefined, fallback: number): number {
  if (v === undefined || !/^\d+$/.test(v.trim())) return fallback;
  return Number(v.trim());
}

export function parseProbe(out: string): JobProbe {
  const kv: Record<string, string> = {};
  let complete = false;
  for (const line of out.split("\n")) {
    const l = line.replace(/\r$/, "");
    if (l === "GF_END") { complete = true; break; }
    const m = l.match(/^GF_([A-Z]+)=(.*)$/);
    if (m) kv[m[1]] = m[2];
  }
  const rc = kv.RC?.trim() ?? "";
  return {
    complete,
    unitState: (kv.UNIT ?? "").trim(),
    pidAlive: kv.PID === "alive",
    exitCode: /^\d+$/.test(rc) ? Number(rc) : null,
    reason: (kv.REASON ?? "").trim(),
    installerProcs: toInt(kv.PROCS, 0),
    logSize: toInt(kv.SIZE, 0),
    logFrom: toInt(kv.FROM, 0),
    logBytes: Buffer.from((kv.LOG ?? "").trim(), "base64"),
    setup: parseSetupStatus((kv.STATUS ?? "").trim()),
    setupCode: (kv.CODE ?? "").trim(),
  };
}

/** The job is still at work: its unit is up, or (setsid) its pid lives and it
 *  wrote no exit status yet. */
export function jobRunning(p: JobProbe): boolean {
  return RUNNING_UNIT_STATES.has(p.unitState) || (p.pidAlive && p.exitCode === null);
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

function cleanLine(line: string): string {
  return line.replace(ANSI_RE, "").replace(CONTROL_RE, "");
}

/** Bytes of the log in, whole cleaned lines out (a line cut between two checks
 *  waits for its end; UTF-8 split across checks is decoded whole). */
class LogLines {
  private decoder = new StringDecoder("utf8");
  private partial = "";
  constructor(private dropFirst: boolean) {}

  reset(dropFirst: boolean): void {
    this.decoder = new StringDecoder("utf8");
    this.partial = "";
    this.dropFirst = dropFirst;
  }

  push(buf: Buffer): string[] {
    if (buf.length === 0) return [];
    const text = this.partial + this.decoder.write(buf);
    const parts = text.split("\n");
    this.partial = parts.pop() ?? "";
    if (this.dropFirst && parts.length > 0) {
      // Attached mid-log: the first line is cut at the front.
      parts.shift();
      this.dropFirst = false;
    }
    return parts.map(cleanLine);
  }

  flush(): string[] {
    const rest = this.partial + this.decoder.end();
    this.partial = "";
    if (!rest || this.dropFirst) return [];
    return [cleanLine(rest)];
  }
}

export interface FollowDeps {
  /** Run one short command on the server (the probe); its stdout. */
  probe(command: string): Promise<string>;
  /** Text for the person watching (lines ending in "\n"). */
  emit(text: string): void;
  isCancelled?(): boolean;
  /** The server's public origin (https://host), when the manager knows it. */
  resolvePublicOrigin?(): Promise<string | null>;
  /** The manager's own log. */
  log?(message: string): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

function where(spec: FollowSpec): string {
  return spec.mode === "systemd" ? `unit ${spec.unit}` : `a setsid process, pid in ${spec.jobDir}/pid`;
}

function minutes(ms: number): number {
  return Math.max(0, Math.round(ms / 60_000));
}

function currentStage(setup: SetupStatus | null): string | null {
  if (!setup) return null;
  const running = setup.stages.filter((s) => s.state === "running");
  const s = running[running.length - 1];
  return s ? s.label || s.key : null;
}

/** Where the person confirms the host: the origin the manager knows, or a
 *  description of it, with the one-time code the form asks for. */
export function confirmUrlText(origin: string | null, code: string): string {
  const token = code ? `/?token=${code}` : "";
  if (origin) return `${origin.replace(/\/+$/, "")}${token}`;
  return `this server's public URL (the domain routed to its port 3000)${code ? `, adding ?token=${code}` : ""}`;
}

/** Follow the job until it ends, the deadline passes, the checks keep failing
 *  or the caller cancels. Never throws for those: the outcome says which. */
export async function followDetachedJob(spec: FollowSpec, deps: FollowDeps): Promise<FollowOutcome> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const say = (line: string) => { deps.emit(`[manager] ${line}\n`); lastNews = now(); };
  const started = now();
  const deadline = started + spec.deadlineSec * 1000;
  let lastNews = started;
  let offset = spec.attached ? -ATTACH_TAIL_BYTES : 0;
  const lines = new LogLines(spec.attached);
  const lastLines: string[] = [];
  let sawActionRequired = false;
  let sawHostConfirmed = false;
  let waiting = false;
  let waitStarted = 0;
  let failures = 0;
  let lastError = "";
  let goneCount = 0;
  let toldOutside = false;

  const kindWord = spec.kind;
  say(spec.attached
    ? `An ${kindWord} is already running on this server (${where(spec)}): following it, from the last lines of its log.`
    : `Following the ${kindWord} (${where(spec)}) with a short check every few seconds; no connection is held open. ` +
      `Stopping or closing this view stops only the following, never the ${kindWord}.`);
  deps.log?.(`${spec.attached ? "attached to" : "following"} ${spec.kind} (${where(spec)})`);

  const emitLines = (ls: string[]) => {
    if (ls.length === 0) return;
    for (const l of ls) {
      if (/ACTION REQUIRED/.test(l)) sawActionRequired = true;
      if (/public host (confirmed|provided)/.test(l)) sawHostConfirmed = true;
      lastLines.push(l);
      if (lastLines.length > LAST_LINES) lastLines.shift();
    }
    deps.emit(ls.map((l) => `  ${l}`).join("\n") + "\n");
    lastNews = now();
  };

  for (;;) {
    if (deps.isCancelled?.()) {
      emitLines(lines.flush());
      return { status: "cancelled" };
    }
    if (now() >= deadline) {
      emitLines(lines.flush());
      return { status: "deadline", minutes: minutes(now() - started) };
    }

    let p: JobProbe;
    try {
      p = parseProbe(await deps.probe(buildProbeCommand(spec, offset)));
      if (!p.complete) throw new Error("the check's answer was cut off");
    } catch (err) {
      failures++;
      lastError = err instanceof Error ? err.message.split("\n")[0] : String(err);
      if (failures >= FOLLOW_TIMING.maxProbeFailures) {
        emitLines(lines.flush());
        return { status: "lost", failures, error: lastError };
      }
      await sleep(FOLLOW_TIMING.pollMs);
      continue;
    }
    failures = 0;

    if (offset >= 0 && p.logFrom !== offset) {
      // The log was replaced or truncated under us: read it from where the server says.
      lines.reset(false);
    }
    emitLines(lines.push(p.logBytes));
    offset = p.logFrom + p.logBytes.length;
    const moreLog = offset < p.logSize;

    if (jobRunning(p) || (p.exitCode === null && p.installerProcs > 0)) {
      goneCount = 0;
      if (!jobRunning(p) && !toldOutside) {
        toldOutside = true;
        say(`The job's process has ended but an installer is still running on the server; following it by its log.`);
      }
      const nowWaiting = p.setup
        ? p.setup.stages.some((s) => s.key === "host" && s.state === "running") && !p.setup.host
        : sawActionRequired && !sawHostConfirmed;
      if (nowWaiting && !waiting) {
        waiting = true;
        waitStarted = now();
        let origin: string | null = null;
        try { origin = (await deps.resolvePublicOrigin?.()) ?? null; } catch { origin = null; }
        say(`Waiting for you to confirm the host at ${confirmUrlText(origin, p.setupCode)}` +
          `${p.setupCode ? ` (setup code ${p.setupCode})` : ""}. The installer waits about an hour for it, ` +
          `and goes on by itself once you confirm, whether this view is open or not.`);
        deps.log?.(`waiting for the host to be confirmed on the setup page`);
      } else if (!nowWaiting && waiting) {
        waiting = false;
        say(`Host confirmed${p.setup?.host ? ` (${p.setup.host})` : ""}: the ${kindWord} goes on.`);
        deps.log?.(`host confirmed`);
      } else if (now() - lastNews >= FOLLOW_TIMING.heartbeatMs) {
        if (waiting) {
          say(`Still waiting for you to confirm the host (${minutes(now() - waitStarted)} min so far).`);
        } else {
          const stage = currentStage(p.setup);
          say(`Still running${stage ? ` (stage: ${stage})` : ""}, ${minutes(now() - started)} min in; no new log lines lately.`);
        }
      }
      if (!moreLog) await sleep(waiting ? FOLLOW_TIMING.waitPollMs : FOLLOW_TIMING.pollMs);
      continue;
    }

    // The job has ended: read what's left of its log before saying how.
    if (moreLog) continue;
    if (p.exitCode === 0) {
      emitLines(lines.flush());
      return { status: "succeeded" };
    }
    if (p.exitCode !== null) {
      emitLines(lines.flush());
      return { status: "failed", exitCode: p.exitCode, reason: p.reason, lastLines: [...lastLines] };
    }
    goneCount++;
    if (goneCount >= FOLLOW_TIMING.goneConfirmations) {
      emitLines(lines.flush());
      return { status: "failed", exitCode: null, reason: p.reason, lastLines: [...lastLines] };
    }
    await sleep(FOLLOW_TIMING.pollMs);
  }
}

/** The closing words for an outcome: the last line is the verdict (the admin
 *  panel shows a failed run's last line in its red strip). */
export function outcomeText(spec: FollowSpec, outcome: FollowOutcome): string {
  const k = spec.kind;
  switch (outcome.status) {
    case "succeeded":
      return `[manager] Done: the ${k} finished successfully (${where(spec)}).\n`;
    case "failed": {
      const why = outcome.reason
        || (outcome.exitCode !== null
          ? `it exited with code ${outcome.exitCode}`
          : "it stopped without an exit status (killed, or the server restarted)");
      const tail = outcome.lastLines.length
        ? `[manager] Last lines of ${spec.log}:\n${outcome.lastLines.map((l) => `  ${l}`).join("\n")}\n`
        : "";
      return `${tail}[manager] The ${k} failed: ${why}. The whole log: sudo less ${spec.log}\n`;
    }
    case "deadline":
      return `[manager] Stopped following after ${outcome.minutes} min: the ${k} is still running on the server ` +
        `(${where(spec)}). Apply the recipe again to follow it, or read its log: sudo tail -f ${spec.log}\n`;
    case "lost":
      return `[manager] Lost contact with the server (${outcome.failures} checks in a row failed: ${outcome.error}), ` +
        `so stopped following. The ${k} keeps running there (${where(spec)}); apply the recipe again to follow it.\n`;
    case "cancelled":
      return `[manager] Stopped following. The ${k} keeps running on the server (${where(spec)})` +
        `${spec.mode === "systemd" ? `; to stop it: sudo systemctl stop ${spec.unit}` : ""}.\n`;
  }
}

export interface ExecFollowResult {
  /** Everything shown: the recipe's own output, then the following. */
  output: string;
  /** False unless the recipe ran and, when it started a job, the job succeeded. */
  ok: boolean;
  /** Why not ok (the verdict, with the log's last lines for a failure). */
  message: string | null;
}

/** Run a recipe command; when it ends by printing the follow line, follow the
 *  job it started (or found running) until that job ends. `start` streams its
 *  own output to the caller; this streams the following through `onData`.
 *  A failing `start` throws as before. */
export async function execAndFollow(opts: {
  start: () => Promise<string>;
  probe: (command: string) => Promise<string>;
  onData: (chunk: string) => void;
  isCancelled?: () => boolean;
  resolvePublicOrigin?: () => Promise<string | null>;
  /** Names the server in the manager's log. */
  label?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<ExecFollowResult> {
  const startOutput = await opts.start();
  const spec = parseFollowMarker(startOutput);
  if (!spec) return { output: startOutput, ok: true, message: null };

  let followed = "";
  const emit = (text: string) => {
    followed += text;
    if (followed.length > OUTPUT_CAP) followed = followed.slice(-OUTPUT_CAP);
    opts.onData(text);
  };
  const tag = `[detached-job] ${opts.label ?? "server"}:`;
  const outcome = await followDetachedJob(spec, {
    probe: opts.probe,
    emit,
    isCancelled: opts.isCancelled,
    resolvePublicOrigin: opts.resolvePublicOrigin,
    log: (m) => console.log(`${tag} ${m}`),
    sleep: opts.sleep,
    now: opts.now,
  });
  const closing = outcomeText(spec, outcome);
  emit(closing);
  console.log(`${tag} ${spec.kind} ${outcome.status}`);
  const ok = outcome.status === "succeeded";
  const output = `${startOutput}${startOutput.endsWith("\n") ? "" : "\n"}${followed}`;
  return {
    output,
    ok,
    message: ok ? null : closing.trimEnd().replace(/^\[manager\] /gm, ""),
  };
}
