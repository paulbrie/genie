// mail:* is open to every role at the ACL and scoped per mailbox in the
// handler; mail:admin:* is superadmin-only at both layers. Services are mocked.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WebSocket } from "ws";
import type { WsMessage } from "../types.js";
import type { ClientState } from "../ws-server.js";

const svc = vi.hoisted(() => ({
  canAccessMailbox: vi.fn(async (_u: string, role: string, mailboxId: string | null) => role === "superadmin" || mailboxId === "mine"),
  listThreads: vi.fn(async () => []),
  getThread: vi.fn(async () => []),
  markThreadRead: vi.fn(async () => {}),
  mailboxAudience: vi.fn(async () => ["u", "sa"]),
  createMailbox: vi.fn(async () => "new-box"),
  updateMailbox: vi.fn(async () => {}),
  getAttachmentDownload: vi.fn(async () => ({ mailboxId: "theirs", resolve: async () => "https://signed" })),
  sendMail: vi.fn(async () => ({ mailboxId: "mine", message: { id: "m1" } })),
}));
vi.mock("../mail/mail-service.js", () => svc);
vi.mock("../mail/mail-setup.js", () => ({ getSetupStatus: vi.fn(async () => ({})) }));
vi.mock("../db/index.js", () => ({ getDb: () => { throw new Error("no db in this test"); } }));

import { handleMailMessage } from "./mail-handler.js";
import { canSend, canReceive } from "../auth/ws-acl.js";

const ws = {} as WebSocket;
let sent: WsMessage[];
let pushed: { userIds: string[]; message: WsMessage }[];
const send = (_ws: WebSocket, m: WsMessage) => { sent.push(m); };
const broadcastToUsers = (userIds: string[], message: WsMessage) => { pushed.push({ userIds, message }); };
const ask = (role: ClientState["role"], type: string, payload: unknown = {}) =>
  handleMailMessage(ws, { type, payload } as WsMessage, send, { role, userId: "u" } as ClientState, broadcastToUsers);

beforeEach(() => {
  sent = [];
  pushed = [];
  vi.clearAllMocks();
});

describe("mail ACL", () => {
  it("lets every role use mail:*, only superadmins mail:admin:*", () => {
    expect(canSend("user", "mail:threads")).toBe(true);
    expect(canReceive("user", "mail:changed")).toBe(true);
    expect(canSend("admin", "mail:admin:mailbox:create")).toBe(false);
    expect(canReceive("admin", "mail:admin:setup")).toBe(false);
    expect(canSend("superadmin", "mail:admin:mailbox:create")).toBe(true);
  });
});

describe("handleMailMessage", () => {
  it("ignores other namespaces", async () => {
    expect(await ask("user", "knowledge:list")).toBe(false);
  });

  it("serves a member's own mailbox", async () => {
    await ask("user", "mail:threads", { mailboxId: "mine", folder: "sent" });
    expect(svc.listThreads).toHaveBeenCalledWith("mine", "sent");
    expect(sent[0].type).toBe("mail:threads");
  });

  it("refuses another user's mailbox and the catch-all", async () => {
    await ask("user", "mail:thread", { mailboxId: "theirs", threadId: "t" });
    await ask("admin", "mail:threads", { mailboxId: null });
    expect(sent.map((m) => m.type)).toEqual(["mail:error", "mail:error"]);
    expect(svc.getThread).not.toHaveBeenCalled();
    expect(svc.listThreads).not.toHaveBeenCalled();
  });

  it("checks the attachment's mailbox before signing a URL", async () => {
    await ask("user", "mail:attachment", { attachmentId: "a1" });
    expect(sent[0]).toMatchObject({ type: "mail:error" });
    await ask("superadmin", "mail:attachment", { attachmentId: "a1" });
    expect(sent[1]).toMatchObject({ type: "mail:attachment", payload: { url: "https://signed" } });
  });

  it("rejects bad recipients before sending", async () => {
    await ask("user", "mail:send", { reqId: 1, from: "paul@spiridus.sh", to: "not-an-address", subject: "x", text: "x" });
    expect(sent[0]).toMatchObject({ type: "mail:sent", payload: { reqId: 1, error: "Invalid email address: not-an-address" } });
    expect(svc.sendMail).not.toHaveBeenCalled();
  });

  it("notifies the mailbox audience after a send", async () => {
    await ask("user", "mail:send", { reqId: 2, from: "paul@spiridus.sh", to: "a@b.co", subject: "x", text: "x" });
    expect(sent[0]).toMatchObject({ type: "mail:sent", payload: { reqId: 2, mailboxId: "mine" } });
    expect(pushed).toEqual([{ userIds: ["u", "sa"], message: { type: "mail:changed", payload: { mailboxId: "mine" } } }]);
  });

  it("refuses mail:admin:* below superadmin in the handler too", async () => {
    await ask("admin", "mail:admin:mailbox:create", { address: "x" });
    expect(sent).toEqual([{ type: "mail:admin:error", payload: { message: "Not authorized" } }]);
    expect(svc.createMailbox).not.toHaveBeenCalled();
    await ask("superadmin", "mail:admin:mailbox:create", { address: "x", memberIds: ["u", 3] });
    expect(svc.createMailbox).toHaveBeenCalledWith({ address: "x", displayName: "", memberIds: ["u"] }, "u");
  });

  it("renames a mailbox for a superadmin, and tells its audience", async () => {
    await ask("admin", "mail:admin:mailbox:update", { id: "box", address: "shop" });
    expect(svc.updateMailbox).not.toHaveBeenCalled();
    await ask("superadmin", "mail:admin:mailbox:update", { id: "box", address: "shop" });
    expect(svc.updateMailbox).toHaveBeenCalledWith("box", { displayName: undefined, memberIds: undefined, address: "shop" });
    expect(sent).toContainEqual({ type: "mail:admin:mailbox:saved", payload: { id: "box" } });
    expect(pushed.at(-1)).toEqual({ userIds: ["u", "sa"], message: { type: "mail:changed", payload: { mailboxId: "box" } } });
  });
});

describe("audit of mail:send", () => {
  it("keeps attachment names and sizes, not their bytes", async () => {
    const { auditPayload } = await import("../logging/audit-service.js");
    const content = Buffer.from("hello world").toString("base64");
    expect(auditPayload("mail:send", { to: "a@b.co", attachments: [{ filename: "a.txt", contentType: "text/plain", content }] }))
      .toEqual({ to: "a@b.co", attachments: [{ filename: "a.txt", bytes: 12 }] });
    const other = { attachments: [{ content }] };
    expect(auditPayload("chat:send", other)).toBe(other);
  });
});
