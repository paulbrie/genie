// collect.ts: parsing `ss -tlnp`, which processes are sent, and the one-line
// stderr warnings when sshd -T or ss's owner column is unavailable. The child
// processes are faked; nothing here needs root.
import { promisify } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  run: (_cmd: string, _args: string[]): { stdout: string } => ({ stdout: "" }),
}));

vi.mock("node:child_process", () => {
  const execFile = () => {
    throw new Error("use promisify");
  };
  (execFile as unknown as Record<symbol, unknown>)[promisify.custom] = async (cmd: string, args: string[]) =>
    fake.run(cmd, args);
  return { execFile };
});

const { parseSsListeners, selectProcesses, TOP_PROCESSES, MAX_PORT_PROCESSES } = await import(
  "./collect.js"
);

const SS = [
  "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
  'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=800,fd=3),("sshd",pid=801,fd=3))',
  'LISTEN 0 128 [::]:22 [::]:* users:(("sshd",pid=800,fd=4))',
  'LISTEN 0 244 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=900,fd=5))',
  "LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*",
].join("\n");

describe("parseSsListeners", () => {
  it("collects ports, external ones, owners (every pid of a shared socket, port once) and the unowned count", () => {
    const r = parseSsListeners(SS);
    expect([...r.allPorts].sort((a, b) => a - b)).toEqual([22, 53, 5432]);
    expect([...r.externalPorts]).toEqual([22]);
    expect(r.pidPorts.get(800)).toBe("22");
    expect(r.pidPorts.get(801)).toBe("22");
    expect(r.pidPorts.get(900)).toBe("5432");
    expect(r.sockets).toBe(4);
    expect(r.unowned).toBe(1);
  });
});

describe("selectProcesses", () => {
  const row = (pid: number, port = "") => ({ pid, ppid: 1, name: "p", cpu: 0, mem: 0, user: "u", port });
  it("keeps the top 50 and adds later port owners, bounded", () => {
    const rows = Array.from({ length: 300 }, (_, i) => row(i + 1, i >= 100 && i < 190 ? String(1000 + i) : ""));
    const out = selectProcesses(rows);
    expect(out.slice(0, TOP_PROCESSES).map((p) => p.pid)).toEqual(rows.slice(0, TOP_PROCESSES).map((p) => p.pid));
    expect(out).toHaveLength(TOP_PROCESSES + MAX_PORT_PROCESSES);
    expect(out.slice(TOP_PROCESSES).every((p) => p.port !== "")).toBe(true);
    expect(out[TOP_PROCESSES].pid).toBe(101); // busiest of the port owners first
  });
  it("sends only 50 when nobody past the top owns a port", () => {
    expect(selectProcesses(Array.from({ length: 80 }, (_, i) => row(i)))).toHaveLength(TOP_PROCESSES);
  });
});

describe("warnings", () => {
  let lines: string[];
  beforeEach(() => {
    lines = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => {
      lines.push(String(s));
      return true;
    }) as never);
  });

  const SECRET_CONFIG = "maxstartups 10:30:100\nclientaliveinterval 300\nclientalivecountmax 3\nSECRETLINE";
  function setup(sshd: "ok" | "denied" | "missing", ss: string) {
    fake.run = (cmd, args) => {
      if (cmd.endsWith("sshd")) {
        if (sshd === "ok") return { stdout: SECRET_CONFIG };
        const err = Object.assign(new Error("Command failed: sshd -T\n" + SECRET_CONFIG), {
          code: sshd === "missing" ? "ENOENT" : 255,
          stderr: sshd === "missing" ? "" : "/etc/ssh/sshd_config.d/60.conf: Permission denied\nmore",
        });
        throw err;
      }
      if (cmd === "ss" && args[0] === "-tlnp") return { stdout: ss };
      if (cmd === "ps") return { stdout: "  1 0 root 0.0 100 init\n 900 1 postgres 0.0 100 postgres\n" };
      return { stdout: "" };
    };
  }

  it("sshd -T denied: nulls, one line with the reason and no config, not repeated, said again if it changes", async () => {
    vi.resetModules();
    const mod = await import("./collect.js");
    setup("denied", SS);
    const a = await mod.collectStats({ warmCpu: false });
    expect(a.stats.sshMaxStartups).toBeNull();
    expect(a.stats.sshClientAliveInterval).toBeNull();
    expect(a.stats.sshClientAliveCountMax).toBeNull();
    const sshdLines = lines.filter((l) => l.includes("sshd -T"));
    expect(sshdLines).toHaveLength(1);
    expect(sshdLines[0]).toContain("Permission denied");
    expect(lines.join("")).not.toContain("SECRETLINE");
    expect(lines.join("")).not.toContain("10:30:100");
    await mod.collectStats({ warmCpu: false });
    expect(lines.filter((l) => l.includes("sshd -T"))).toHaveLength(1);
  });

  it("ss without owners: ports still sent, no owner invented, one line", async () => {
    vi.resetModules();
    const mod = await import("./collect.js");
    setup("ok", SS);
    const a = await mod.collectStats({ warmCpu: false });
    expect(a.stats.openPorts).toEqual([22, 53, 5432]);
    expect(a.stats.processes.find((p) => p.pid === 900)?.port).toBe("5432");
    expect(a.stats.sshMaxStartups).toBe("10:30:100");
    await mod.collectStats({ warmCpu: false });
    expect(lines.filter((l) => l.includes("no owner"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("sshd -T"))).toHaveLength(0);
  });

  it("all owned: no warning, and it is said again after a recovery", async () => {
    vi.resetModules();
    const mod = await import("./collect.js");
    setup("ok", SS.split("\n").slice(0, 4).join("\n"));
    await mod.collectStats({ warmCpu: false });
    expect(lines.filter((l) => l.includes("no owner"))).toHaveLength(0);
    setup("ok", SS);
    await mod.collectStats({ warmCpu: false });
    expect(lines.filter((l) => l.includes("no owner"))).toHaveLength(1);
  });
});
