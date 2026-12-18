// Following a recipe's detached job (vps/detached-job.ts): the follow line, the
// check that runs on the server (run for real by sh against stub sudo /
// systemctl / pgrep / curl over a scratch log), and the follower's state
// machine against a fake server whose job moves on between checks.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildProbeCommand,
  confirmUrlText,
  execAndFollow,
  FOLLOW_MARKER,
  FOLLOW_TIMING,
  followDetachedJob,
  jobRunning,
  parseFollowMarker,
  parseProbe,
  type FollowSpec,
} from "./detached-job.js";

const marker = (over: Record<string, unknown> = {}) =>
  FOLLOW_MARKER + JSON.stringify({
    v: 1, unit: "genie-install", jobDir: "/run/genie-install", log: "/var/log/genie-local-install.log",
    kind: "install", attached: false, mode: "systemd", deadlineSec: 6000, setupPort: 3001,
    setupCodeFile: "/opt/project/setup-code.txt", ...over,
  });

const SPEC: FollowSpec = parseFollowMarker(marker())!;

describe("the follow line", () => {
  it("is read when it is the last line, and validated", () => {
    expect(SPEC).toEqual({
      unit: "genie-install", jobDir: "/run/genie-install", log: "/var/log/genie-local-install.log",
      kind: "install", attached: false, mode: "systemd", deadlineSec: 6000, setupPort: 3001,
      setupCodeFile: "/opt/project/setup-code.txt",
    });
    expect(parseFollowMarker(`[10:00:00] Cloning...\n  done\n${marker({ attached: true })}\n\n`)?.attached).toBe(true);
  });

  it("is ignored anywhere but last, or when anything in it is off", () => {
    expect(parseFollowMarker(`${marker()}\nsomething after`)).toBeNull();
    expect(parseFollowMarker("no marker here")).toBeNull();
    expect(parseFollowMarker(`${FOLLOW_MARKER}{not json`)).toBeNull();
    expect(parseFollowMarker(marker({ v: 2 }))).toBeNull();
    expect(parseFollowMarker(marker({ unit: "x; rm -rf /" }))).toBeNull();
    expect(parseFollowMarker(marker({ log: "/var/log/../../etc/shadow" }))).toBeNull();
    expect(parseFollowMarker(marker({ jobDir: "relative/dir" }))).toBeNull();
    expect(parseFollowMarker(marker({ log: "/var/log/x'$(id)" }))).toBeNull();
    expect(parseFollowMarker(marker({ kind: "anything" }))).toBeNull();
    expect(parseFollowMarker(marker({ mode: "nohup" }))).toBeNull();
  });

  it("clamps the deadline and drops a bad port or code file", () => {
    expect(parseFollowMarker(marker({ deadlineSec: 1 }))?.deadlineSec).toBe(60);
    expect(parseFollowMarker(marker({ deadlineSec: 1e9 }))?.deadlineSec).toBe(4 * 3600);
    expect(parseFollowMarker(marker({ setupPort: 0 }))?.setupPort).toBeNull();
    expect(parseFollowMarker(marker({ setupPort: 70000 }))?.setupPort).toBeNull();
    expect(parseFollowMarker(marker({ setupCodeFile: "" }))?.setupCodeFile).toBeNull();
    expect(parseFollowMarker(marker({ unit: "genie-install.service" }))?.unit).toBe("genie-install");
  });
});

describe("the check, run by sh against stubs", () => {
  let dir: string;
  const write = (rel: string, body: string | Buffer, mode = 0o644) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body, { mode });
    return p;
  };
  const STUBS: Record<string, string> = {
    // sudo -n <cmd…>: run it as we are
    sudo: `while [ "$#" -gt 0 ]; do case "$1" in -n|-H|-E) shift ;; -u) shift 2 ;; *) break ;; esac; done; exec "$@"`,
    systemctl: `[ "$1" = show ] && cat "$STUB_DIR/unit-state" 2>/dev/null; exit 0`,
    pgrep: `echo "$*" >> "$STUB_DIR/pgrep.log"; cat "$STUB_DIR/procs" 2>/dev/null || echo 0; exit 0`,
    curl: `cat "$STUB_DIR/status.json" 2>/dev/null || exit 7`,
  };
  let spec: FollowSpec;
  const run = (offset: number) =>
    parseProbe(execFileSync("sh", ["-c", buildProbeCommand(spec, offset)], {
      encoding: "utf8",
      env: { PATH: `${path.join(dir, "bin")}:/usr/bin:/bin`, STUB_DIR: dir },
    }));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "detached-job-"));
    for (const [name, body] of Object.entries(STUBS)) write(`bin/${name}`, `#!/bin/sh\n${body}\n`, 0o755);
    spec = { ...SPEC, jobDir: path.join(dir, "job"), log: path.join(dir, "install.log"), setupCodeFile: path.join(dir, "setup-code.txt") };
    fs.mkdirSync(spec.jobDir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reports a running unit, its pid, the installer, the setup page and code, and the log from an offset", () => {
    write("unit-state", "active\n");
    write("job/pid", `${process.pid}\n`);
    write("procs", "1\n");
    write("status.json", JSON.stringify({ host: "", stages: [{ key: "host", label: "Confirm public host", state: "running" }], ready: false }) + "\n");
    write("setup-code.txt", "0123456789abcdef01234567\n");
    write("install.log", "==> Preflight checks\n  ✓ root, os=ubuntu 24.04\n==> Bringing up the setup UI\n");
    const p = run(0);
    expect(p.complete).toBe(true);
    expect(p.unitState).toBe("active");
    expect(p.pidAlive).toBe(true);
    expect(p.exitCode).toBeNull();
    expect(p.installerProcs).toBe(1);
    expect(p.setup?.stages[0]).toEqual({ key: "host", label: "Confirm public host", state: "running" });
    expect(p.setupCode).toBe("0123456789abcdef01234567");
    expect(p.logFrom).toBe(0);
    expect(p.logBytes.toString()).toBe(fs.readFileSync(spec.log, "utf8"));
    expect(jobRunning(p)).toBe(true);
    // pgrep looks for install.sh run as `bash …/deploy/install.sh` only
    expect(fs.readFileSync(path.join(dir, "pgrep.log"), "utf8")).toContain("-fc ^([^ ]*/)?bash ([^ ]*/)?deploy/install\\.sh( |$)");

    const size = fs.statSync(spec.log).size;
    fs.appendFileSync(spec.log, "==> Ensuring user 'genie'\n");
    const q = run(size);
    expect(q.logFrom).toBe(size);
    expect(q.logBytes.toString()).toBe("==> Ensuring user 'genie'\n");
  });

  it("reads the tail when attaching, starts over when the log shrank, and caps a read at 64 KiB", () => {
    write("install.log", "x".repeat(10_000) + "\nlast line\n");
    const size = fs.statSync(spec.log).size;
    const tail = run(-6000);
    expect(tail.logFrom).toBe(size - 6000);
    expect(tail.logBytes.length).toBe(6000);
    expect(run(size + 500).logFrom).toBe(0);
    write("install.log", "y".repeat(200_000));
    const big = run(0);
    expect(big.logSize).toBe(200_000);
    expect(big.logBytes.length).toBe(64 * 1024);
  });

  it("reports an ended job by its exit status and reason, with no unit or setup page", () => {
    write("job/pid", "999999\n");
    write("job/rc", "1\n");
    write("job/reason", "deploy/install.sh exited with code 1\n");
    const p = run(0);
    expect(p.complete).toBe(true);
    expect(p.unitState).toBe("");
    expect(p.pidAlive).toBe(false);
    expect(p.exitCode).toBe(1);
    expect(p.reason).toBe("deploy/install.sh exited with code 1");
    expect(p.setup).toBeNull();
    expect(p.logSize).toBe(0);
    expect(jobRunning(p)).toBe(false);
  });
});

// ---- the state machine, against a fake server ------------------------------

interface BoxState {
  unit: string;
  pidAlive: boolean;
  rc: number | null;
  reason: string;
  procs: number;
  status: object | null;
  code: string;
}

/** A server whose job moves on at each check: `steps[n]` runs before check n+1. */
class FakeBox {
  log = Buffer.alloc(0);
  s: BoxState = { unit: "active", pidAlive: true, rc: null, reason: "", procs: 1, status: null, code: "" };
  commands: string[] = [];
  failNext = 0;
  constructor(private steps: ((box: FakeBox) => void)[] = []) {}
  append(text: string) { this.log = Buffer.concat([this.log, Buffer.from(text)]); }
  end(rc: number | null, reason = "") { Object.assign(this.s, { unit: "inactive", pidAlive: false, rc, reason, procs: 0 }); }
  probe = async (cmd: string): Promise<string> => {
    this.commands.push(cmd);
    this.steps[this.commands.length - 1]?.(this);
    if (this.failNext > 0) { this.failNext--; throw new Error("SSH connection closed"); }
    let o = Number(/ O=(-?\d+)/.exec(cmd)![1]);
    const size = this.log.length;
    if (o < 0) o = Math.max(0, size + o);
    if (o > size) o = 0;
    const n = Math.min(size - o, 64 * 1024);
    return [
      `GF_UNIT=${this.s.unit}`,
      `GF_PID=${this.s.pidAlive ? "alive" : "gone"}`,
      `GF_RC=${this.s.rc ?? ""}`,
      `GF_REASON=${this.s.reason}`,
      `GF_PROCS=${this.s.procs}`,
      `GF_SIZE=${size}`,
      `GF_FROM=${o}`,
      `GF_STATUS=${this.s.status ? JSON.stringify(this.s.status) : ""}`,
      `GF_CODE=${this.s.code}`,
      `GF_LOG=${this.log.subarray(o, o + n).toString("base64")}`,
      "GF_END",
    ].join("\n");
  };
}

const hostStage = (state: string, host = "") => ({ host, stages: [{ key: "host", label: "Confirm public host", state }, { key: "deps", label: "Install dependencies", state: "pending" }], ready: false });

function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => { t += ms; }, advance: (ms: number) => { t += ms; } };
}

async function follow(box: FakeBox, spec: FollowSpec = SPEC, extra: { isCancelled?: () => boolean; origin?: string | null } = {}) {
  const c = clock();
  let out = "";
  const outcome = await followDetachedJob(spec, {
    probe: box.probe,
    emit: (t) => { out += t; },
    isCancelled: extra.isCancelled,
    resolvePublicOrigin: async () => extra.origin ?? null,
    sleep: c.sleep,
    now: c.now,
  });
  return { outcome, out, elapsed: c.now() - 1_000_000 };
}

describe("following the job", () => {
  it("follows a job it started from the log's first byte, line by line, until it succeeds", async () => {
    const box = new FakeBox([
      (b) => b.append("\x1b[1;34m==>\x1b[0m Preflight checks\n  ✓ root\n==> Installing base pack"),
      (b) => b.append("ages (apt)\n"),
      (b) => { b.append("==> Setup complete.\n[10:20:00] genie-local ready.\n"); b.end(0); },
    ]);
    const { outcome, out } = await follow(box);
    expect(outcome).toEqual({ status: "succeeded" });
    expect(box.commands[0]).toContain(" O=0\n");
    expect(out).toContain("[manager] Following the install (unit genie-install)");
    // ANSI stripped, indented, a line cut between two checks shown whole
    expect(out).toContain("\n  ==> Preflight checks\n    ✓ root\n");
    expect(out).toContain("  ==> Installing base packages (apt)\n");
    expect(out).toContain("  [10:20:00] genie-local ready.\n");
  });

  it("attaches to a running job from the end of its log, dropping the cut first line", async () => {
    const box = new FakeBox([(b) => b.end(0)]);
    box.append("a".repeat(7000) + " cut line\nwhole line\n");
    const { outcome, out } = await follow(box, { ...SPEC, attached: true });
    expect(outcome.status).toBe("succeeded");
    expect(box.commands[0]).toContain(" O=-6000\n");
    expect(out).toContain("An install is already running on this server (unit genie-install): following it");
    expect(out).not.toContain("cut line");
    expect(out).toContain("  whole line\n");
  });

  it("surfaces a failure with its reason and the log's last lines", async () => {
    const box = new FakeBox([
      (b) => b.append("==> Building admin for production (.next-prod)\n  ! next build failed\n"),
      (b) => b.end(1, "deploy/install.sh exited with code 1"),
    ]);
    const { outcome } = await follow(box);
    expect(outcome).toEqual({
      status: "failed", exitCode: 1, reason: "deploy/install.sh exited with code 1",
      lastLines: ["==> Building admin for production (.next-prod)", "  ! next build failed"],
    });
  });

  it("says where to confirm the host while the installer waits, then that it was confirmed", async () => {
    const steps: ((b: FakeBox) => void)[] = [
      (b) => { b.append("  ! ACTION REQUIRED: open this box's public URL in a browser and confirm the host.\n"); b.s.status = hostStage("running"); b.s.code = "c0ffee"; },
    ];
    // ten minutes of waiting, ten seconds a check: two reminders, five minutes apart
    for (let i = 0; i < 60; i++) steps.push(() => {});
    steps.push((b) => { b.s.status = hostStage("done", "box.example.com"); b.append("  ✓ public host confirmed: box.example.com (admin user: admin)\n"); });
    steps.push((b) => b.end(0));
    const box = new FakeBox(steps);
    const { outcome, out } = await follow(box, SPEC, { origin: "https://box.example.com" });
    expect(outcome.status).toBe("succeeded");
    expect(out).toContain("[manager] Waiting for you to confirm the host at https://box.example.com/?token=c0ffee (setup code c0ffee).");
    expect(out.match(/Still waiting for you to confirm the host/g)?.length).toBe(2);
    expect(out).toContain("[manager] Host confirmed (box.example.com): the install goes on.");
    // the checks slow down to one every 10 s while nothing can move
    expect(box.commands.length).toBe(63);
  });

  it("knows the wait from the log when the setup page doesn't answer, and describes the URL it can't name", async () => {
    const box = new FakeBox([
      (b) => b.append("  ! ACTION REQUIRED: open this box's public URL in a browser and confirm the host.\n"),
      (b) => b.append("  ✓ public host confirmed: x.example (admin user: admin)\n"),
      (b) => b.end(0),
    ]);
    const { out } = await follow(box);
    expect(out).toContain("[manager] Waiting for you to confirm the host at this server's public URL (the domain routed to its port 3000).");
    expect(out).toContain("[manager] Host confirmed: the install goes on.");
    expect(confirmUrlText(null, "ab12")).toBe("this server's public URL (the domain routed to its port 3000), adding ?token=ab12");
  });

  it("stops following at the deadline, the job still running", async () => {
    const box = new FakeBox();
    const { outcome, elapsed } = await follow(box, { ...SPEC, deadlineSec: 600 });
    expect(outcome).toEqual({ status: "deadline", minutes: 10 });
    expect(elapsed).toBe(600_000);
  });

  it("gives up after six failed checks in a row, not before", async () => {
    const box = new FakeBox([(b) => { b.failNext = 5; }, () => {}, () => {}, () => {}, () => {}, () => {}, (b) => b.end(0)]);
    expect((await follow(box)).outcome.status).toBe("succeeded");
    const lost = new FakeBox([(b) => { b.failNext = 99; }]);
    expect((await follow(lost)).outcome).toEqual({ status: "lost", failures: 6, error: "SSH connection closed" });
  });

  it("stops following when asked, leaving the job alone", async () => {
    const box = new FakeBox();
    let checks = 0;
    const { outcome } = await follow(box, SPEC, { isCancelled: () => ++checks > 3 });
    expect(outcome).toEqual({ status: "cancelled" });
    expect(box.commands.length).toBe(3);
  });

  it("calls a job that vanished without an exit status a failure, on the second look", async () => {
    const box = new FakeBox([(b) => b.end(null)]);
    const { outcome } = await follow(box);
    expect(outcome).toMatchObject({ status: "failed", exitCode: null });
    expect(box.commands.length).toBe(2);
  });

  it("keeps following an installer still running outside the job", async () => {
    const box = new FakeBox([
      (b) => { b.end(null); b.s.procs = 1; },
      () => {},
      (b) => { b.s.rc = 0; b.s.procs = 0; },
    ]);
    const { outcome, out } = await follow(box);
    expect(outcome.status).toBe("succeeded");
    expect(out).toContain("an installer is still running on the server; following it by its log");
  });

  it("reads all of a long log before saying how the job ended", async () => {
    const box = new FakeBox([(b) => { for (let i = 0; i < 3000; i++) b.append(`line ${i} ${"z".repeat(40)}\n`); b.end(0); }]);
    const { outcome, out } = await follow(box);
    expect(outcome.status).toBe("succeeded");
    expect(box.commands.length).toBeGreaterThan(2);
    expect(out).toContain("  line 2999 ");
  });
});

describe("execAndFollow", () => {
  const timing = { ...FOLLOW_TIMING };
  afterEach(() => Object.assign(FOLLOW_TIMING, timing));

  it("returns a plain command's output as it was, without a check", async () => {
    let checks = 0;
    const r = await execAndFollow({ start: async () => "INSTALLED\n", probe: async () => { checks++; return ""; }, onData: () => {} });
    expect(r).toEqual({ output: "INSTALLED\n", ok: true, message: null });
    expect(checks).toBe(0);
  });

  it("is not done until the job is: success after the last check, with everything streamed", async () => {
    const c = clock();
    const box = new FakeBox([(b) => b.append("step 1\n"), () => {}, (b) => { b.append("step 2\n"); b.end(0); }]);
    let streamed = "";
    const r = await execAndFollow({
      start: async () => `[10:00:00] Started the install as unit genie-install\n${marker()}\n`,
      probe: box.probe, onData: (t) => { streamed += t; }, sleep: c.sleep, now: c.now,
    });
    expect(r.ok).toBe(true);
    expect(box.commands.length).toBe(3);
    expect(r.output.startsWith("[10:00:00] Started the install")).toBe(true);
    expect(r.output).toContain("  step 2\n");
    expect(r.output.trimEnd().split("\n").pop()).toBe("[manager] Done: the install finished successfully (unit genie-install).");
    expect(r.output.endsWith(streamed)).toBe(true);
  });

  it("fails with the verdict last and the log's last lines in the message", async () => {
    const c = clock();
    const box = new FakeBox([(b) => { b.append("==> Configuring PostgreSQL\nERROR: role failed\n"); b.end(1, "deploy/install.sh exited with code 1"); }]);
    const r = await execAndFollow({ start: async () => marker(), probe: box.probe, onData: () => {}, sleep: c.sleep, now: c.now });
    expect(r.ok).toBe(false);
    expect(r.output.trimEnd().split("\n").pop()).toBe(
      "[manager] The install failed: deploy/install.sh exited with code 1. The whole log: sudo less /var/log/genie-local-install.log");
    expect(r.message).toContain("The install failed: deploy/install.sh exited with code 1.");
    expect(r.message).toContain("Last lines of /var/log/genie-local-install.log:\n  ==> Configuring PostgreSQL\n  ERROR: role failed");
  });

  it("is not ok when it stops following before the end (cancelled, deadline), and says the job goes on", async () => {
    const c = clock();
    const r = await execAndFollow({
      start: async () => marker({ attached: true }), probe: new FakeBox().probe, onData: () => {},
      isCancelled: () => true, sleep: c.sleep, now: c.now,
    });
    expect(r.ok).toBe(false);
    expect(r.message).toBe("Stopped following. The install keeps running on the server (unit genie-install); to stop it: sudo systemctl stop genie-install.");
  });

  it("lets a failing start throw as before", async () => {
    await expect(execAndFollow({ start: async () => { throw new Error("Command exited with code 1"); }, probe: async () => "", onData: () => {} }))
      .rejects.toThrow("Command exited with code 1");
  });
});
