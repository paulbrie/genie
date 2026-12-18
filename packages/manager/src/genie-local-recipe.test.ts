// genie-local's recipe and its detached job (default-recipes.ts), run for real
// by bash against stubs (sudo runs the command as us; systemctl, systemd-run,
// setsid, pgrep, kill, git, apt-get, curl record what they're asked), with
// every path under a scratch root (GENIE_LOCAL_TEST_ROOT). The stub
// systemd-run / setsid start the real job in the background, as the unit
// would, so a run goes recipe → job → the manager's check → the follower.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GENIE_LOCAL_INSTALL_SCRIPT, GENIE_LOCAL_JOB_SCRIPT } from "./default-recipes.js";
import { buildProbeCommand, followDetachedJob, parseFollowMarker, parseProbe, type FollowSpec } from "./vps/detached-job.js";

const STUBS: Record<string, string> = {
  sudo: `while [ "$#" -gt 0 ]; do case "$1" in -n|-H|-E) shift ;; -u) shift 2 ;; *) break ;; esac; done; exec "$@"`,
  systemctl: `echo "systemctl $*" >> "$STUB_DIR/calls"
case "$1" in
  show) cat "$STUB_DIR/unit-state" 2>/dev/null || echo inactive ;;
  is-active) [ -f "$STUB_DIR/admin-down" ] && exit 3; exit 0 ;;
esac
exit 0`,
  // start the job as the unit would (when asked to), return once it is up
  "systemd-run": `echo "systemd-run $*" >> "$STUB_DIR/calls"
for a in "$@"; do last3="$last2"; last2="$last1"; last1="$a"; done
jobdir="$last2"; stat -c '%a' "$jobdir" > "$STUB_DIR/jobdir-mode"; stat -c '%a' "$jobdir/env" > "$STUB_DIR/env-mode"
cp "$jobdir/env" "$STUB_DIR/env-copy"
if [ -f "$STUB_DIR/run-job" ]; then
  /bin/bash "$last3" "$last2" "$last1" &
  i=0; while [ ! -s "$jobdir/pid" ] && [ "$i" -lt 200 ]; do /bin/sleep 0.02; i=$((i+1)); done
elif [ ! -f "$STUB_DIR/no-start" ]; then
  echo 4242 > "$jobdir/pid"
fi
exit 0`,
  setsid: `echo "setsid $*" >> "$STUB_DIR/calls"
[ "$1" = -f ] && shift; [ "$1" = nohup ] && shift
if [ -f "$STUB_DIR/run-job" ]; then "$@" & else echo 4242 > "$4/pid"; fi
exit 0`,
  pgrep: `echo "pgrep $*" >> "$STUB_DIR/calls"
case "$*" in
  *deploy/install*)
    if [ -s "$STUB_DIR/handoff" ]; then n=$(cat "$STUB_DIR/handoff"); echo $((n-1)) > "$STUB_DIR/handoff"; [ "$n" -gt 0 ] && { echo 7777; exit 0; }; fi
    pids=$(cat "$STUB_DIR/installer-pids" 2>/dev/null) ;;
  *setup-server*) pids=$(cat "$STUB_DIR/setup-pids" 2>/dev/null) ;;
esac
case "$1" in -fc) echo "$pids" | grep -c . ;; *) [ -n "$pids" ] && echo "$pids" ;; esac
[ -n "$pids" ]`,
  kill: `echo "kill $*" >> "$STUB_DIR/calls"
[ "$1" = -0 ] && { grep -qx "$2" "$STUB_DIR/alive-pids" 2>/dev/null; exit $?; }
exit 0`,
  git: `echo "git $*" >> "$STUB_DIR/calls"
if [ "$1" = clone ]; then mkdir -p "$3/deploy"; cp "$STUB_DIR/install.sh" "$3/deploy/install.sh"; fi
exit 0`,
  "apt-get": `exit 0`,
  fuser: `exit 1`,
  tee: `cat >> "$STUB_DIR/tee.out"`,
  journalctl: `exit 0`,
  curl: `[ -f "$STUB_DIR/dashboard-down" ] && { printf 000; exit 7; }; printf 200`,
  sleep: `exec /bin/sleep 0.01`,
};

// install.sh as the job runs it: says what it was given (never the secret itself), then exits as told
const FAKE_INSTALL_SH = `#!/bin/bash
printf '\\033[1;34m==>\\033[0m %s\\n' "Preflight checks"
echo "PUBLIC_HOST=\${PUBLIC_HOST:-unset} PASSWORD_OK=$([ "\${ADMIN_PASSWORD:-}" = 's3cr3t pw' ] && echo yes || echo no) TOKEN_OK=$([ "\${GENIE_VPS_TOKEN:-}" = tok-123 ] && echo yes || echo no) DETACHED=\${GENIE_INSTALL_DETACHED:-} HOME=$HOME"
[ -f "$STUB_DIR/handoff-on-exit" ] && echo 2 > "$STUB_DIR/handoff"
[ -f "$STUB_DIR/install-sleeps" ] && /bin/sleep 30
exit "$(cat "$STUB_DIR/install-rc" 2>/dev/null || echo 0)"
`;

let root: string;
let stub: string;
const put = (p: string, body: string | Buffer = "", mode = 0o644) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, { mode });
};
const env = (extra: Record<string, string> = {}) => ({
  PATH: `${path.join(stub, "bin")}:/usr/bin:/bin`,
  STUB_DIR: stub,
  HOME: stub,
  GENIE_LOCAL_TEST_ROOT: root,
  ...extra,
});
const SECRETS = { GITHUB_PAT: "ghp_test", PUBLIC_HOST: "box.example.com", ADMIN_PASSWORD: "s3cr3t pw", GENIE_VPS_TOKEN: "tok-123" };

/** The recipe as the admin exec runs it: bash -c '<exports>; <script>'. */
function recipe(extraEnv: Record<string, string> = {}) {
  const r = spawnSync("bash", ["-c", GENIE_LOCAL_INSTALL_SCRIPT], { encoding: "utf8", env: env({ ...SECRETS, ...extraEnv }) });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}
const calls = () => (fs.existsSync(path.join(stub, "calls")) ? fs.readFileSync(path.join(stub, "calls"), "utf8") : "");
const jobDir = () => path.join(root, "run/genie-install");
const logFile = () => path.join(root, "var/log/genie-local-install.log");

async function waitFor(p: string, ms = 10_000) {
  const until = Date.now() + ms;
  while (!fs.existsSync(p)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${p}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The manager's check, run by sh on "the server" (the same stubs). */
const probe = async (cmd: string) => execFileSync("sh", ["-c", cmd], { encoding: "utf8", env: env() });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "genie-local-root-"));
  stub = fs.mkdtempSync(path.join(os.tmpdir(), "genie-local-stub-"));
  for (const [name, body] of Object.entries(STUBS)) put(path.join(stub, "bin", name), `#!/bin/sh\n${body}\n`, 0o755);
  put(path.join(stub, "install.sh"), FAKE_INSTALL_SH, 0o755);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(stub, { recursive: true, force: true });
});

describe("the genie-local recipe starts its install detached", () => {
  it("clones, starts the install as unit genie-install (secrets only in a 0600 file) and returns with the follow line", async () => {
    fs.mkdirSync(path.join(root, "run/systemd/system"), { recursive: true });
    put(logFile(), "the previous attempt's log\n");
    const { code, out } = recipe();
    expect(code).toBe(0);
    const spec = parseFollowMarker(out)!;
    expect(spec).toMatchObject({ unit: "genie-install", kind: "install", attached: false, mode: "systemd", jobDir: jobDir(), log: logFile(), setupPort: 3001, deadlineSec: 6000 });
    expect(out).toContain("Started the install as unit genie-install, on its own");

    const c = calls();
    expect(c).toContain(`git clone https://x-access-token:ghp_test@github.com/paulbrie/genie-local.git ${root}/tmp/genie-local-src`);
    const run = c.split("\n").find((l) => l.startsWith("systemd-run "))!;
    expect(run).toContain("--unit=genie-install --collect --quiet");
    expect(run).toContain("--property=KillMode=control-group");
    expect(run.endsWith(`/bin/bash ${jobDir()}/run.sh ${jobDir()} ${logFile()}`)).toBe(true);
    // never a secret on a command line or in the unit's properties
    for (const secret of [SECRETS.ADMIN_PASSWORD, SECRETS.GENIE_VPS_TOKEN, "s3cr3t"]) expect(c).not.toContain(secret);
    expect(fs.readFileSync(path.join(stub, "env-mode"), "utf8").trim()).toBe("600");
    expect(fs.readFileSync(path.join(stub, "jobdir-mode"), "utf8").trim()).toBe("700");
    expect(fs.readFileSync(path.join(stub, "env-copy"), "utf8")).toContain("ADMIN_PASSWORD=s3cr3t\\ pw");
    // the previous attempt's log kept as .1, a new one for this run, root and adm only
    expect(fs.readFileSync(`${logFile()}.1`, "utf8")).toBe("the previous attempt's log\n");
    expect((fs.statSync(logFile()).mode & 0o777).toString(8)).toBe("640");
  });

  it("runs end to end: the job installs, checks the dashboard, and the manager's checks follow it to success", async () => {
    fs.mkdirSync(path.join(root, "run/systemd/system"), { recursive: true });
    put(path.join(stub, "run-job"));
    const { code, out } = recipe();
    expect(code).toBe(0);
    const spec = parseFollowMarker(out)!;
    await waitFor(path.join(jobDir(), "rc"));
    expect(fs.readFileSync(path.join(jobDir(), "rc"), "utf8").trim()).toBe("0");
    expect(fs.existsSync(path.join(jobDir(), "env"))).toBe(false);
    expect(fs.existsSync(path.join(root, "tmp/genie-local-src"))).toBe(false);
    const log = fs.readFileSync(logFile(), "utf8");
    expect(log).toContain("PUBLIC_HOST=box.example.com PASSWORD_OK=yes TOKEN_OK=yes DETACHED=1 HOME=");
    expect(log).toContain("Dashboard healthy: HTTP 200 on /admin/login.");
    expect(log).toContain("genie-local ready.");
    expect(log).not.toContain("s3cr3t");

    let shown = "";
    const outcome = await followDetachedJob(spec, { probe, emit: (t) => { shown += t; }, sleep: async () => {} });
    expect(outcome).toEqual({ status: "succeeded" });
    expect(shown).toContain("  ==> Preflight checks\n");
    expect(shown).toContain("genie-local ready.");
  });

  it("surfaces a failed install.sh: exit status, reason, and the log's last lines", async () => {
    fs.mkdirSync(path.join(root, "run/systemd/system"), { recursive: true });
    put(path.join(stub, "run-job"));
    put(path.join(stub, "install-rc"), "3");
    const spec = parseFollowMarker(recipe().out)!;
    await waitFor(path.join(jobDir(), "rc"));
    const outcome = await followDetachedJob(spec, { probe, emit: () => {}, sleep: async () => {} });
    expect(outcome).toMatchObject({ status: "failed", exitCode: 1, reason: "deploy/install.sh exited with code 3" });
    expect(outcome.status === "failed" && outcome.lastLines.join("\n")).toContain("ERROR: deploy/install.sh exited with code 3");
    // a failed install leaves its clone, and no health check ran
    expect(fs.readFileSync(logFile(), "utf8")).not.toContain("Verifying admin.service");
  });

  it("fails on a dashboard that doesn't answer, after install.sh succeeded", async () => {
    fs.mkdirSync(path.join(root, "run/systemd/system"), { recursive: true });
    put(path.join(stub, "run-job"));
    put(path.join(stub, "dashboard-down"));
    recipe();
    await waitFor(path.join(jobDir(), "rc"));
    expect(fs.readFileSync(path.join(jobDir(), "rc"), "utf8").trim()).toBe("1");
    expect(fs.readFileSync(path.join(jobDir(), "reason"), "utf8").trim()).toBe("the dashboard did not answer on :3000 (last HTTP status: 000)");
  });

  it("lasts until an install.sh that handed itself to another process is done too", async () => {
    fs.mkdirSync(path.join(root, "run/systemd/system"), { recursive: true });
    put(path.join(stub, "run-job"));
    put(path.join(stub, "handoff-on-exit"));
    recipe();
    await waitFor(path.join(jobDir(), "rc"));
    const log = fs.readFileSync(logFile(), "utf8");
    expect(log).toContain("install.sh handed the install to another process (pid 7777): waiting for it to end.");
    expect(log.indexOf("waiting for it to end")).toBeLessThan(log.indexOf("Verifying admin.service"));
    expect(fs.readFileSync(path.join(jobDir(), "rc"), "utf8").trim()).toBe("0");
  });

  it("falls back to setsid without systemd", async () => {
    put(path.join(stub, "run-job"));
    const { code, out } = recipe();
    expect(code).toBe(0);
    expect(parseFollowMarker(out)).toMatchObject({ mode: "setsid", attached: false });
    expect(calls()).toContain(`setsid -f nohup /bin/bash ${jobDir()}/run.sh ${jobDir()} ${logFile()}`);
    expect(calls()).not.toContain("systemd-run");
    await waitFor(path.join(jobDir(), "rc"));
  });

  it("says so and stops when the job doesn't start", () => {
    fs.mkdirSync(path.join(root, "run/systemd/system"), { recursive: true });
    put(path.join(stub, "no-start"));
    const { code, out } = recipe();
    expect(code).toBe(1);
    expect(out).toContain("ERROR: the install did not start (unit genie-install)");
    expect(parseFollowMarker(out)).toBeNull();
  });
});

describe("a re-apply while a job runs, or after one", () => {
  it("follows the running unit instead of starting another: no clone, no new unit", () => {
    put(path.join(stub, "unit-state"), "active\n");
    put(path.join(jobDir(), "kind"), "upgrade\n");
    put(path.join(jobDir(), "mode"), "systemd\n");
    const { code, out } = recipe();
    expect(code).toBe(0);
    expect(parseFollowMarker(out)).toMatchObject({ attached: true, kind: "upgrade", mode: "systemd" });
    expect(out).toContain("An upgrade is already running on this server (unit genie-install): following it instead of starting another.");
    expect(calls()).not.toMatch(/git clone|systemd-run|setsid/);
  });

  it("follows a running setsid job by its pid", () => {
    put(path.join(jobDir(), "pid"), "4242\n");
    put(path.join(stub, "alive-pids"), "4242\n");
    put(path.join(jobDir(), "mode"), "setsid\n");
    expect(parseFollowMarker(recipe().out)).toMatchObject({ attached: true, kind: "install", mode: "setsid" });
  });

  it("refuses to start beside an install.sh it didn't start", () => {
    put(path.join(stub, "installer-pids"), "5555\n");
    const { code, out } = recipe();
    expect(code).toBe(1);
    expect(out).toContain("ERROR: deploy/install.sh is already running on this server (pid 5555), not as this recipe's job");
    expect(calls()).not.toMatch(/git clone|systemd-run/);
  });

  it("starts again cleanly after a failed attempt: a fresh install, the old setup page stopped", () => {
    fs.mkdirSync(path.join(root, "run/systemd/system"), { recursive: true });
    // the tree and the unit file are there, but the last install on this box failed
    put(path.join(root, "opt/project/admin/package.json"), "{}");
    fs.mkdirSync(path.join(root, "opt/project/.git"));
    put(path.join(root, "etc/systemd/system/admin.service"));
    put(path.join(jobDir(), "kind"), "install\n");
    put(path.join(jobDir(), "rc"), "1\n");
    put(path.join(jobDir(), "reason"), "deploy/install.sh exited with code 1\n");
    put(path.join(jobDir(), "pid"), "4242\n");
    put(path.join(stub, "setup-pids"), "6666\n");
    const { code, out } = recipe();
    expect(code).toBe(0);
    expect(parseFollowMarker(out)).toMatchObject({ kind: "install", attached: false });
    expect(out).toContain("Stopping a setup page left by an earlier attempt (pid 6666)");
    expect(calls()).toContain("kill 6666");
    expect(calls()).toContain("systemctl reset-failed genie-install.service");
    // the previous run's status is gone before the new one starts
    expect(fs.existsSync(path.join(jobDir(), "rc"))).toBe(false);
    expect(fs.existsSync(path.join(jobDir(), "reason"))).toBe(false);
  });

  it("upgrades an installed box, and reinstalls one whose install never got to its services", () => {
    fs.mkdirSync(path.join(root, "run/systemd/system"), { recursive: true });
    put(path.join(root, "opt/project/admin/package.json"), "{}");
    fs.mkdirSync(path.join(root, "opt/project/.git"));
    expect(parseFollowMarker(recipe().out)).toMatchObject({ kind: "install" });
    // that install ended well and left its services: the next apply upgrades
    put(path.join(jobDir(), "rc"), "0\n");
    put(path.join(root, "etc/systemd/system/admin.service"));
    const { out } = recipe();
    expect(parseFollowMarker(out)).toMatchObject({ kind: "upgrade", setupPort: null, deadlineSec: 2400 });
    expect(fs.readFileSync(path.join(stub, "env-copy"), "utf8")).not.toContain("ADMIN_PASSWORD");
  });
});

describe("the job", () => {
  it("leaves exit status 143 behind when it is stopped", async () => {
    fs.mkdirSync(jobDir(), { recursive: true });
    put(path.join(jobDir(), "run.sh"), GENIE_LOCAL_JOB_SCRIPT, 0o755);
    put(path.join(jobDir(), "env"), `GL_KIND=install\nSRC=${root}/src\nGL_INSTALL_DIR=${root}/opt/project\n`, 0o600);
    put(path.join(root, "src/deploy/install.sh"), FAKE_INSTALL_SH, 0o755);
    put(path.join(stub, "install-sleeps"));
    put(logFile());
    const child = spawn("/bin/bash", [path.join(jobDir(), "run.sh"), jobDir(), logFile()], { env: env(), detached: true, stdio: "ignore" });
    await waitFor(path.join(jobDir(), "pid"));
    await new Promise((r) => setTimeout(r, 200));
    process.kill(-child.pid!, "SIGTERM"); // the whole group, as systemctl stop does the unit's cgroup
    await waitFor(path.join(jobDir(), "rc"));
    expect(fs.readFileSync(path.join(jobDir(), "rc"), "utf8").trim()).toBe("143");
    const p = parseProbe(await probe(buildProbeCommand({ ...(parseFollowMarker(`GENIE_FOLLOW {"v":1,"unit":"genie-install","jobDir":"${jobDir()}","log":"${logFile()}","kind":"install","attached":false,"mode":"setsid","deadlineSec":60}`) as FollowSpec) }, 0)));
    expect(p.exitCode).toBe(143);
  });
});
