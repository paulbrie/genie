import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import type { VpsProcessInfo, VpsStatsPayload } from "./types.js";

const execFileAsync = promisify(execFile);

function readCpuSample(): { total: number; idle: number } | null {
  const raw = fs.readFileSync("/proc/stat", "utf8");
  const line = raw.split("\n").find((l) => l.startsWith("cpu "));
  if (!line) return null;
  const parts = line.trim().split(/\s+/).slice(1).map(Number);
  if (parts.some((n) => Number.isNaN(n))) return null;
  const total = parts.reduce((a, b) => a + b, 0);
  const idle = parts[3] + parts[4];
  return { total, idle };
}

function cpuPercentFromSamples(
  prev: { total: number; idle: number } | null,
  curr: { total: number; idle: number },
): number {
  if (!prev) return 0;
  const dTotal = curr.total - prev.total;
  const dIdle = curr.idle - prev.idle;
  return dTotal > 0 ? Math.round(((dTotal - dIdle) / dTotal) * 100) : 0;
}

function readMemory(): { memUsedBytes: number; memTotalBytes: number; memPercent: number } {
  const raw = fs.readFileSync("/proc/meminfo", "utf8");
  const totalMatch = raw.match(/MemTotal:\s+(\d+)\s+kB/);
  const availMatch = raw.match(/MemAvailable:\s+(\d+)\s+kB/);
  const memTotalBytes = totalMatch ? parseInt(totalMatch[1], 10) * 1024 : 0;
  const availBytes = availMatch ? parseInt(availMatch[1], 10) * 1024 : 0;
  const memUsedBytes = memTotalBytes - availBytes;
  const memPercent = memTotalBytes > 0 ? Math.round((memUsedBytes / memTotalBytes) * 100) : 0;
  return { memUsedBytes, memTotalBytes, memPercent };
}

async function readDisk(): Promise<{ diskUsedBytes: number; diskTotalBytes: number; diskPercent: number }> {
  try {
    const { stdout } = await execFileAsync("df", ["-B1", "/"], { maxBuffer: 64 * 1024 });
    const line = stdout.trim().split("\n").pop() ?? "";
    const parts = line.split(/\s+/);
    if (parts.length < 4) return { diskUsedBytes: 0, diskTotalBytes: 0, diskPercent: 0 };
    const diskTotalBytes = parseInt(parts[1], 10) || 0;
    const diskUsedBytes = parseInt(parts[2], 10) || 0;
    const diskPercent = diskTotalBytes > 0 ? Math.round((diskUsedBytes / diskTotalBytes) * 100) : 0;
    return { diskUsedBytes, diskTotalBytes, diskPercent };
  } catch {
    return { diskUsedBytes: 0, diskTotalBytes: 0, diskPercent: 0 };
  }
}

/** Warn on stderr (the journal) about one problem, but only when the text
 *  differs from the last one said for that topic: a persistent failure is one
 *  line, not one every tick. Pass null when the problem is gone, so it is said
 *  again if it comes back. Never pass a command's output, only the reason. */
const lastWarned = new Map<string, string>();
function warnOnChange(topic: string, message: string | null): void {
  if (message === null) {
    lastWarned.delete(topic);
    return;
  }
  if (lastWarned.get(topic) === message) return;
  lastWarned.set(topic, message);
  process.stderr.write(`[genie-stats-daemon] ${message}\n`);
}

/** A short reason for a failed child process: its exit code or errno and the
 *  first line of its stderr (error text, not the config it would have printed). */
function failureReason(err: unknown): string {
  const e = err as { code?: unknown; stderr?: unknown; message?: unknown };
  const code = typeof e.code === "string" || typeof e.code === "number" ? String(e.code) : "";
  const stderr = typeof e.stderr === "string" ? (e.stderr.split("\n").find((l) => l.trim()) ?? "").trim() : "";
  const text = stderr || (typeof e.message === "string" ? (e.message.split("\n")[0] ?? "") : "");
  return [code && `exit/errno ${code}`, text.slice(0, 160)].filter(Boolean).join(": ") || "unknown error";
}

export interface SsListeners {
  allPorts: Set<number>;
  externalPorts: Set<number>;
  /** pid -> its listening ports, comma-separated. A socket several processes
   *  share (ss lists every owner) is credited to each of them. */
  pidPorts: Map<number, string>;
  /** Listening sockets, and how many of them ss showed no owner for. */
  sockets: number;
  unowned: number;
}

/** Parse `ss -tlnp` output. */
export function parseSsListeners(ssOut: string): SsListeners {
  const r: SsListeners = {
    allPorts: new Set(),
    externalPorts: new Set(),
    pidPorts: new Map(),
    sockets: 0,
    unowned: 0,
  };
  for (const line of ssOut.trim().split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const localAddr = cols[3];
    const portMatch = localAddr.match(/:(\d+)$/);
    if (!portMatch) continue;
    const port = parseInt(portMatch[1], 10);
    r.sockets++;
    r.allPorts.add(port);
    const isExternal =
      localAddr.startsWith("0.0.0.0:") ||
      localAddr.startsWith("*:") ||
      localAddr.startsWith("[::]:") ||
      localAddr.startsWith(":::");
    if (isExternal) r.externalPorts.add(port);
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((m) => parseInt(m[1], 10));
    if (pids.length === 0) r.unowned++;
    for (const pid of pids) {
      const have = r.pidPorts.get(pid)?.split(",") ?? [];
      if (!have.includes(String(port))) r.pidPorts.set(pid, [...have, String(port)].join(","));
    }
  }
  return r;
}

/** How many of the busiest processes to send, and how many more may be added
 *  because they own a listening port. Together at most ~100 rows (~15 KB), well
 *  inside the manager's 64 KB postback limit. */
export const TOP_PROCESSES = 50;
export const MAX_PORT_PROCESSES = 50;

/** `rows` come sorted by CPU, busiest first: keep the first TOP_PROCESSES, plus
 *  (up to MAX_PORT_PROCESSES, busiest first) the later ones that own a port. */
export function selectProcesses(rows: VpsProcessInfo[]): VpsProcessInfo[] {
  const top = rows.slice(0, TOP_PROCESSES);
  const extra = rows.slice(TOP_PROCESSES).filter((p) => p.port !== "").slice(0, MAX_PORT_PROCESSES);
  return [...top, ...extra];
}

async function readProcessesAndPorts(): Promise<{
  processes: VpsProcessInfo[];
  openPorts: number[];
  externalPorts: number[];
}> {
  let listeners = parseSsListeners("");
  try {
    const { stdout: ssOut } = await execFileAsync("ss", ["-tlnp"], { maxBuffer: 512 * 1024 });
    listeners = parseSsListeners(ssOut);
    // Without root or CAP_SYS_PTRACE (+ CAP_DAC_READ_SEARCH) ss lists only the
    // sockets of this daemon's own user without a Process column for the rest.
    warnOnChange(
      "ss",
      listeners.unowned > 0
        ? "ss -tlnp: some listening sockets show no owner process (needs root, or CAP_SYS_PTRACE and CAP_DAC_READ_SEARCH); their ports are sent without a process"
        : null,
    );
  } catch (err) {
    warnOnChange("ss", `ss -tlnp failed: ${failureReason(err)}; no ports or port owners sent`);
  }

  const rows: VpsProcessInfo[] = [];
  try {
    const { stdout: psOut } = await execFileAsync(
      "ps",
      ["-eo", "pid=,ppid=,user=,pcpu=,rss=,comm=", "--sort=-pcpu"],
      { maxBuffer: 256 * 1024 },
    );
    for (const line of psOut.trim().split("\n")) {
      if (!line.trim()) continue;
      const parts = line.trim().split(/\s+/);
      if (parts.length < 6) continue;
      const pid = parseInt(parts[0], 10);
      if (Number.isNaN(pid)) continue;
      rows.push({
        pid,
        ppid: parseInt(parts[1], 10) || 0,
        user: parts[2],
        cpu: parseFloat(parts[3]) || 0,
        mem: Math.round((parseInt(parts[4], 10) || 0) / 1024 * 10) / 10,
        name: parts.slice(5).join(" "),
        port: listeners.pidPorts.get(pid) || "",
      });
    }
  } catch {
    // ps failure is non-fatal
  }

  return {
    processes: selectProcesses(rows),
    openPorts: [...listeners.allPorts].sort((a, b) => a - b),
    externalPorts: [...listeners.externalPorts].sort((a, b) => a - b),
  };
}

interface SshdConfigSnapshot {
  maxStartups: string | null;
  clientAliveInterval: number | null;
  clientAliveCountMax: number | null;
}

// sshd config changes rarely, and `sshd -T` forks a process, so don't read it
// every 5s tick. But a permanent cache would freeze a drift/fix for the daemon's
// whole lifetime (genie-stats doesn't restart when sshd reloads), defeating the
// point of reporting it — so cache with a coarse TTL instead.
const SSHD_CONFIG_TTL_MS = 5 * 60_000;
let cachedSshdConfig: SshdConfigSnapshot | null = null;
let cachedSshdConfigAt = 0;

/** Read effective sshd settings from `sshd -T` (authoritative — folds in the
 *  built-in defaults). One fork covers MaxStartups + ClientAlive*. Best-effort;
 *  needs to read /etc/ssh (root-only drop-ins) and the host keys, which the
 *  daemon (User=genie) gets from CAP_DAC_READ_SEARCH in its unit; without it
 *  the three values are null and the reason is logged. */
async function readSshdConfig(): Promise<SshdConfigSnapshot> {
  if (cachedSshdConfig && Date.now() - cachedSshdConfigAt < SSHD_CONFIG_TTL_MS) {
    return cachedSshdConfig;
  }
  const empty: SshdConfigSnapshot = { maxStartups: null, clientAliveInterval: null, clientAliveCountMax: null };
  const reasons: string[] = [];
  for (const bin of ["/usr/sbin/sshd", "sshd"]) {
    try {
      const { stdout } = await execFileAsync(bin, ["-T"], { maxBuffer: 256 * 1024 });
      const valueOf = (key: string): string | null => {
        const line = stdout.split("\n").find((l) => l.toLowerCase().startsWith(`${key} `));
        return line ? (line.trim().split(/\s+/)[1] ?? null) : null;
      };
      const numOf = (key: string): number | null => {
        const v = valueOf(key);
        if (v == null) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      cachedSshdConfig = {
        maxStartups: valueOf("maxstartups"),
        clientAliveInterval: numOf("clientaliveinterval"),
        clientAliveCountMax: numOf("clientalivecountmax"),
      };
      cachedSshdConfigAt = Date.now();
      warnOnChange("sshd", null);
      return cachedSshdConfig;
    } catch (err) {
      // try next candidate; a missing binary is the less telling reason
      const reason = failureReason(err);
      if ((err as { code?: unknown }).code === "ENOENT") reasons.push(reason);
      else reasons.unshift(reason);
    }
  }
  warnOnChange(
    "sshd",
    `sshd -T failed (${reasons[0] ?? "unknown error"}); sshd MaxStartups/ClientAlive values are sent as null ` +
      "(needs root, or CAP_DAC_READ_SEARCH to read the root-only config and host keys)",
  );
  // Couldn't read sshd at all — cache the empty result under the same TTL so we
  // don't fork a doomed `sshd -T` every tick on a VM where it isn't available.
  cachedSshdConfig = empty;
  cachedSshdConfigAt = Date.now();
  return cachedSshdConfig;
}

/** Count "past MaxStartups" connection-drop log lines in the journal window
 *  `(sinceSec, untilSec]`. Bounded to the interval so the scan stays cheap.
 *  Returns 0 on the first tick (no baseline) or if journalctl is unavailable.
 *
 *  Deliberately NOT scoped to `-u ssh`/`-u sshd`: depending on the distro sshd
 *  runs as `ssh.service`, `sshd.service`, or socket-activated per-connection
 *  `ssh@.service` units, so a unit filter silently under-counts (a false zero).
 *  `past MaxStartups` is an unmistakable sshd string, so a journal-wide grep is
 *  both safe (no false positives) and robust across all those modes. The daemon
 *  runs as genie, so it sees the system journal only through CAP_DAC_READ_SEARCH
 *  (or the adm / systemd-journal group); otherwise this counts 0. */
async function readMaxStartupsDrops(sinceSec: number | null, untilSec: number): Promise<number> {
  if (sinceSec == null) return 0;
  try {
    const { stdout } = await execFileAsync(
      "journalctl",
      ["--since", `@${sinceSec}`, "--until", `@${untilSec}`, "-g", "past MaxStartups", "-o", "cat", "--no-pager"],
      { maxBuffer: 256 * 1024 },
    );
    return stdout.split("\n").filter((l) => l.includes("MaxStartups")).length;
  } catch {
    return 0;
  }
}

/** Count interactive SSH login sessions via `who` (one line per pty login).
 *  Counts only login shells — the manager's non-pty exec/tunnel SSH channels
 *  don't create utmp entries, so this reflects open terminals, not every
 *  established :22 socket. */
async function readSshSessions(): Promise<number> {
  try {
    const { stdout } = await execFileAsync("who", [], { maxBuffer: 64 * 1024 });
    return stdout.split("\n").filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

/** Count established TCP connections terminating on the VM's sshd (local port
 *  22). Counts the real transport count — every manager exec/tunnel channel, not
 *  just pty logins — so orphaned connections that `who` can't see still show up.
 *  No `sport = :22` ss filter (its argv syntax varies across iproute2 versions);
 *  parse `ss -Htn` and match the local-address column ending in :22 instead. */
async function readSshEstablished(): Promise<number> {
  try {
    const { stdout } = await execFileAsync("ss", ["-Htn", "state", "established"], { maxBuffer: 512 * 1024 });
    let count = 0;
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      const cols = line.trim().split(/\s+/);
      // `ss -Htn state established` omits the State column: Recv-Q Send-Q Local Peer.
      // Local address is cols[2]; match its trailing :port so [::]:22 / IPv6 work too.
      if (/:22$/.test(cols[2] ?? "")) count++;
    }
    return count;
  } catch {
    return 0;
  }
}

export interface CollectStatsOptions {
  /** Previous /proc/stat sample for CPU delta (omit on first tick). */
  prevCpu?: { total: number; idle: number } | null;
  /** Wait 1s and read a second CPU sample when no prevCpu is available. */
  warmCpu?: boolean;
  /** Epoch seconds of the previous sample, so MaxStartups drops are counted for
   *  exactly the interval since then (null on the first tick → reports 0). */
  prevDropCheckSec?: number | null;
}

export async function collectStats(opts: CollectStatsOptions = {}): Promise<{
  stats: VpsStatsPayload;
  cpuSample: { total: number; idle: number };
  /** Pass back as `prevDropCheckSec` next tick to bound the drops window. */
  dropCheckSec: number;
}> {
  let prev = opts.prevCpu ?? null;
  if (!prev && opts.warmCpu !== false) {
    const first = readCpuSample();
    if (first) {
      await new Promise((r) => setTimeout(r, 1000));
      prev = first;
    }
  }

  const cpuEnd = readCpuSample();
  const cpuPercent = cpuEnd ? cpuPercentFromSamples(prev, cpuEnd) : 0;
  const cpuSample = cpuEnd ?? { total: 0, idle: 0 };

  const { memUsedBytes, memTotalBytes, memPercent } = readMemory();
  const { diskUsedBytes, diskTotalBytes, diskPercent } = await readDisk();
  const { processes, openPorts, externalPorts } = await readProcessesAndPorts();
  const sshSessions = await readSshSessions();
  // Bound the drops window to [prev, now] so the next tick starts exactly here.
  const dropCheckSec = Math.floor(Date.now() / 1000);
  const [sshEstablished, sshdConfig, sshMaxStartupsDrops] = await Promise.all([
    readSshEstablished(),
    readSshdConfig(),
    readMaxStartupsDrops(opts.prevDropCheckSec ?? null, dropCheckSec),
  ]);

  return {
    stats: {
      cpuPercent,
      memUsedBytes,
      memTotalBytes,
      memPercent,
      diskUsedBytes,
      diskTotalBytes,
      diskPercent,
      processes,
      openPorts,
      externalPorts,
      sshSessions,
      sshEstablished,
      sshMaxStartups: sshdConfig.maxStartups,
      sshMaxStartupsDrops,
      sshClientAliveInterval: sshdConfig.clientAliveInterval,
      sshClientAliveCountMax: sshdConfig.clientAliveCountMax,
    },
    cpuSample,
    dropCheckSec,
  };
}
