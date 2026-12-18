// vps:recipe:run with a recipe that starts its work as a job on the server
// (genie-local's install): the manager follows the job with short checks and
// is not done until the job is. The steps that assume a finished install (the
// SSH user re-probe, the stats sync, "done") run only after it ended well, and
// not at all when it failed. SSH, the project store and the stats sync are mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { WsMessage } from "../types.js";

const h = vi.hoisted(() => ({
  events: [] as string[],
  execCached: vi.fn(),
  pickWorkingSshUser: vi.fn(),
  syncGenieStatsOnVm: vi.fn(),
}));
vi.mock("../vps/ssh-session-cache.js", () => ({ execCached: h.execCached, evictSession: vi.fn() }));
vi.mock("../vps/ssh-client.js", () => ({ connectSsh: vi.fn(), pickWorkingSshUser: h.pickWorkingSshUser }));
vi.mock("../vps/ensure-vps-stats.js", () => ({ GENIE_STANDARD_RECIPE_SLUG: "genie-standard", syncGenieStatsOnVm: h.syncGenieStatsOnVm }));
vi.mock("../vps/connection-resolver.js", () => ({ getVpsConnection: vi.fn(async () => ({ host: "203.0.113.7" })) }));
vi.mock("./handler-auth.js", () => ({ canAccessProject: vi.fn(async () => true) }));
vi.mock("../logging/analytics-service.js", () => ({ recordEvent: vi.fn(async () => {}) }));
vi.mock("../ws-server.js", () => ({ broadcastProjectList: vi.fn(async () => {}) }));
vi.mock("../projects/project-service.js", () => ({
  getById: vi.fn(async () => ({
    vpsInstances: [{ id: "i1", domain: "box.example.com", connection: { host: "203.0.113.7", port: 22, username: "root", privateKeyPath: "/k" } }],
  })),
  updateVpsInstance: vi.fn(async () => {}),
}));

import { handleVpsRuntimeMessage } from "./vps-runtime-handler.js";
import { FOLLOW_MARKER, FOLLOW_TIMING } from "../vps/detached-job.js";

const FOLLOW = FOLLOW_MARKER + JSON.stringify({
  v: 1, unit: "genie-install", jobDir: "/run/genie-install", log: "/var/log/genie-local-install.log",
  kind: "install", attached: false, mode: "systemd", deadlineSec: 6000, setupPort: 3001, setupCodeFile: "/opt/project/setup-code.txt",
});

/** A check's answer: the job running (rc null) or ended, with `log` as all of its log so far. */
function checkAnswer(rc: number | null, log: string, from: number, extra: { status?: object; code?: string; reason?: string } = {}) {
  const bytes = Buffer.from(log).subarray(from);
  return [
    `GF_UNIT=${rc === null ? "active" : "inactive"}`, `GF_PID=${rc === null ? "alive" : "gone"}`, `GF_RC=${rc ?? ""}`,
    `GF_REASON=${extra.reason ?? ""}`, `GF_PROCS=${rc === null ? 1 : 0}`, `GF_SIZE=${Buffer.byteLength(log)}`, `GF_FROM=${from}`,
    `GF_STATUS=${extra.status ? JSON.stringify(extra.status) : ""}`, `GF_CODE=${extra.code ?? ""}`,
    `GF_LOG=${bytes.toString("base64")}`, "GF_END",
  ].join("\n");
}

/** The server: the recipe's start, then the job's checks in turn. */
function server(checks: ((from: number) => string)[]) {
  let n = 0;
  h.execCached.mockImplementation(async (_conn: unknown, cmd: string, onData?: (c: string) => void) => {
    if (cmd.startsWith("cat << 'GENIE_RECIPE_EOF'")) {
      h.events.push("start");
      onData?.("[22:00:00] Started the install as unit genie-install, on its own\n");
      return `[22:00:00] Started the install as unit genie-install, on its own\n${FOLLOW}\n`;
    }
    const from = Number(/ O=(-?\d+)/.exec(cmd)![1]);
    h.events.push(`check ${n + 1}`);
    return checks[Math.min(n++, checks.length - 1)](from);
  });
}

let sent: WsMessage[];
const ws = { readyState: 1 } as unknown as WebSocket;
const send = (_ws: WebSocket, m: WsMessage) => { sent.push(m); h.events.push(`sent ${m.type}`); };
const run = () => handleVpsRuntimeMessage(ws, {
  type: "vps:recipe:run", payload: { projectId: "p1", instanceId: "i1", recipeId: "genie-standard", script: "echo hi" },
} as WsMessage, send, "u1", "admin");
const timing = { ...FOLLOW_TIMING };

beforeEach(() => {
  sent = [];
  h.events.length = 0;
  vi.clearAllMocks();
  Object.assign(FOLLOW_TIMING, { pollMs: 1, waitPollMs: 1 });
  h.pickWorkingSshUser.mockImplementation(async () => { h.events.push("re-probe user"); return "root"; });
  h.syncGenieStatsOnVm.mockImplementation(async () => { h.events.push("stats sync"); });
});
afterEach(() => { Object.assign(FOLLOW_TIMING, timing); });

describe("vps:recipe:run following a detached install", () => {
  it("is done only once the job ended well, and only then runs the steps after it", async () => {
    const log1 = "==> Preflight checks\n  ! ACTION REQUIRED: open this box's public URL in a browser and confirm the host.\n";
    const log2 = `${log1}  ✓ public host confirmed: box.example.com (admin user: admin)\n==> Setup complete.\n`;
    server([
      (o) => checkAnswer(null, log1, o, { status: { host: "", stages: [{ key: "host", label: "Confirm public host", state: "running" }] }, code: "c0de" }),
      (o) => checkAnswer(null, log1, o, { status: { host: "", stages: [{ key: "host", label: "Confirm public host", state: "running" }] }, code: "c0de" }),
      (o) => checkAnswer(null, log2, o, { status: { host: "box.example.com", stages: [{ key: "host", label: "Confirm public host", state: "done" }] } }),
      (o) => checkAnswer(0, log2, o),
    ]);
    await run();

    const types = sent.map((m) => m.type);
    expect(types.filter((t) => t === "vps:recipe:done")).toHaveLength(1);
    expect(types).not.toContain("vps:recipe:error");
    // nothing after the install before its last check
    const lastCheck = h.events.lastIndexOf("check 4");
    expect(h.events.indexOf("re-probe user")).toBeGreaterThan(lastCheck);
    expect(h.events.indexOf("stats sync")).toBeGreaterThan(lastCheck);
    expect(h.events.indexOf("sent vps:recipe:done")).toBeGreaterThan(h.events.indexOf("stats sync"));

    const lines = sent.filter((m) => m.type === "vps:recipe:progress").map((m) => (m.payload as { message: string }).message);
    expect(lines).toContain("[manager] Waiting for you to confirm the host at https://box.example.com/?token=c0de (setup code c0de). The installer waits about an hour for it, and goes on by itself once you confirm, whether this view is open or not.");
    expect(lines).toContain("[manager] Host confirmed (box.example.com): the install goes on.");
    expect(lines.join("\n")).toContain("\n  ==> Setup complete.");
    expect(lines.at(-1)).toBe("[manager] Done: the install finished successfully (unit genie-install).");
  });

  it("reports a failed install with its reason and last lines, and runs none of the steps after it", async () => {
    const log = "==> Configuring PostgreSQL\nERROR: could not create role\n";
    server([(o) => checkAnswer(null, log, o), (o) => checkAnswer(1, log, o, { reason: "deploy/install.sh exited with code 1" })]);
    await run();

    expect(sent.map((m) => m.type)).not.toContain("vps:recipe:done");
    const err = sent.find((m) => m.type === "vps:recipe:error")!.payload as { message: string };
    expect(err.message).toContain("The install failed: deploy/install.sh exited with code 1.");
    expect(err.message).toContain("Last lines of /var/log/genie-local-install.log:\n  ==> Configuring PostgreSQL\n  ERROR: could not create role");
    expect(h.pickWorkingSshUser).not.toHaveBeenCalled();
    expect(h.syncGenieStatsOnVm).not.toHaveBeenCalled();
  });

  it("stops following when the browser that asked is gone, without saying done", async () => {
    server([(o) => checkAnswer(null, "", o)]);
    const gone = { readyState: 3 } as unknown as WebSocket;
    await handleVpsRuntimeMessage(gone, {
      type: "vps:recipe:run", payload: { projectId: "p1", instanceId: "i1", recipeId: "genie-standard", script: "echo hi" },
    } as WsMessage, send, "u1", "admin");
    expect(sent.map((m) => m.type)).not.toContain("vps:recipe:done");
    expect((sent.find((m) => m.type === "vps:recipe:error")!.payload as { message: string }).message)
      .toContain("Stopped following. The install keeps running on the server (unit genie-install)");
    expect(h.syncGenieStatsOnVm).not.toHaveBeenCalled();
  });

  it("runs a recipe without a job as before: done right after it", async () => {
    h.execCached.mockImplementation(async () => { h.events.push("start"); return "ok\n"; });
    await run();
    expect(h.execCached).toHaveBeenCalledTimes(1);
    expect(h.execCached.mock.calls[0][3]).toEqual({ timeoutMs: 600_000, idleTimeoutMs: 120_000, idleIsError: true });
    expect(sent.map((m) => m.type).at(-1)).toBe("vps:recipe:done");
  });
});
