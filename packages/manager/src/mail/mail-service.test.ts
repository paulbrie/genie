// Mail service against the test DB: routing to mailboxes / catch-all,
// de-duplication, threading, access, and the outgoing copy. SendGrid is mocked.
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { isTestDbAvailable, setupTestDb, truncateAllTables } from "../test-helpers/db.js";
import { makeUser } from "../test-helpers/fixtures.js";
import type { ParsedInbound } from "./mail-inbound.js";

const { sgSend } = vi.hoisted(() => ({ sgSend: vi.fn(async (_msg: unknown) => [{ statusCode: 202 }]) }));
vi.mock("@sendgrid/mail", () => ({ default: { setApiKey: () => {}, send: sgSend } }));

import * as mail from "./mail-service.js";

function inbound(over: Partial<ParsedInbound> = {}): ParsedInbound {
  return {
    envelopeTo: ["paul@spiridus.sh"],
    from: { name: "Alice", address: "alice@example.com" },
    to: [{ name: "", address: "paul@spiridus.sh" }],
    cc: [],
    replyTo: null,
    subject: "Hello",
    messageId: `<${Math.random().toString(36).slice(2)}@example.com>`,
    inReplyTo: null,
    references: null,
    text: "Hi there",
    html: null,
    spamScore: 0.1,
    auth: { spf: "pass", dkim: "pass" },
    attachments: [],
    ...over,
  };
}

describe.skipIf(!isTestDbAvailable())("mail-service", () => {
  let paulId: string;
  let otherId: string;
  let paulBox: string;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    sgSend.mockClear();
    process.env.SENDGRID_API_KEY = "SG.test";
    await mail.setMailDomain("spiridus.sh");
    const admin = await makeUser({ role: "superadmin" });
    paulId = (await makeUser()).id;
    otherId = (await makeUser()).id;
    paulBox = await mail.createMailbox({ address: "Paul", displayName: "Paul B", memberIds: [paulId] }, admin.id);
  });

  it("creates mailboxes on the domain only", async () => {
    await expect(mail.createMailbox({ address: "x@other.com" }, paulId)).rejects.toThrow("@spiridus.sh");
    await expect(mail.createMailbox({ address: "paul@spiridus.sh" }, paulId)).rejects.toThrow("already exists");
  });

  it("routes to the mailbox (plus-addressing too) and unknown addresses to the catch-all", async () => {
    const r = await mail.ingestInbound(inbound({ envelopeTo: ["paul+news@spiridus.sh", "nobody@spiridus.sh", "x@elsewhere.com"] }));
    expect(r.stored.map((s) => s.mailboxId).sort()).toEqual([paulBox, null].sort());

    const paulThreads = await mail.listThreads(paulBox, "inbox");
    expect(paulThreads).toHaveLength(1);
    expect(paulThreads[0]).toMatchObject({ subject: "Hello", unread: 1, count: 1, participants: ["Alice"] });
    expect(await mail.listThreads(null, "inbox")).toHaveLength(1);
  });

  it("ignores SendGrid redeliveries of the same Message-ID", async () => {
    const msg = inbound();
    await mail.ingestInbound(msg);
    const again = await mail.ingestInbound(msg);
    expect(again).toEqual({ stored: [], duplicates: 1 });
  });

  it("threads by References, and by Re: subject from the same sender", async () => {
    const first = inbound({ messageId: "<root@example.com>" });
    const { stored: [a] } = await mail.ingestInbound(first);
    const { stored: [b] } = await mail.ingestInbound(inbound({ subject: "Re: Hello", references: "<root@example.com>" }));
    const { stored: [c] } = await mail.ingestInbound(inbound({ subject: "RE: hello" }));
    const { stored: [d] } = await mail.ingestInbound(inbound({ subject: "Hello" })); // no Re: → new thread
    const { stored: [e] } = await mail.ingestInbound(inbound({ subject: "Re: Hello", from: { name: "", address: "eve@example.com" } }));

    const thread = await mail.getThread(paulBox, a.messageId);
    expect(thread.map((m) => m.id)).toEqual([a.messageId, b.messageId, c.messageId]);
    expect((await mail.getThread(paulBox, d.messageId)).map((m) => m.id)).toEqual([d.messageId]);
    expect((await mail.getThread(paulBox, e.messageId)).map((m) => m.id)).toEqual([e.messageId]);
  });

  it("limits access to members, superadmins see everything", async () => {
    expect(await mail.canAccessMailbox(paulId, "user", paulBox)).toBe(true);
    expect(await mail.canAccessMailbox(otherId, "user", paulBox)).toBe(false);
    expect(await mail.canAccessMailbox(paulId, "admin", null)).toBe(false);
    expect(await mail.canAccessMailbox(otherId, "superadmin", null)).toBe(true);

    expect((await mail.listMailboxes(paulId, "user")).map((b) => b.address)).toEqual(["paul@spiridus.sh"]);
    expect(await mail.listMailboxes(otherId, "user")).toEqual([]);
    const all = await mail.listMailboxes(otherId, "superadmin");
    expect(all.map((b) => b.id)).toEqual([paulBox, null]);
    expect(all[0].members?.map((m) => m.userId)).toEqual([paulId]);
  });

  it("replies in-thread with In-Reply-To/References and keeps a sent copy", async () => {
    const { stored: [a] } = await mail.ingestInbound(inbound({ messageId: "<root@example.com>", references: "<older@example.com>" }));
    const { message } = await mail.sendMail(
      { from: "paul@spiridus.sh", to: [{ name: "", address: "alice@example.com" }], cc: [], subject: "Re: Hello", text: "Thanks!", replyToMessageId: a.messageId },
      { userId: paulId, role: "user" },
    );
    expect(message.status).toBe("sent");
    expect(message.threadId).toBe(a.messageId);
    const sent = sgSend.mock.calls[0][0] as { from: { email: string; name: string }; headers: Record<string, string> };
    expect(sent.from).toEqual({ email: "paul@spiridus.sh", name: "Paul B" });
    expect(sent.headers["In-Reply-To"]).toBe("<root@example.com>");
    expect(sent.headers.References).toBe("<older@example.com> <root@example.com>");
    expect(sent.headers["Message-ID"]).toMatch(/^<[0-9a-f-]+@spiridus\.sh>$/);

    // Replying marks the thread read; the thread shows up in Sent.
    expect((await mail.listThreads(paulBox, "inbox"))[0].unread).toBe(0);
    expect((await mail.listThreads(paulBox, "sent")).map((t) => t.threadId)).toEqual([a.messageId]);
    // Our reply (to the bare address) and her mail (with a name) are one participant.
    expect((await mail.listThreads(paulBox, "inbox"))[0].participants).toEqual(["Alice"]);

    // The other side's answer threads onto our outgoing Message-ID.
    const { stored: [c] } = await mail.ingestInbound(inbound({ subject: "Re: Hello", inReplyTo: message.messageIdHeader }));
    expect((await mail.getThread(paulBox, a.messageId)).map((m) => m.id)).toContain(c.messageId);
  });

  it("refuses to send as someone else's mailbox, records SendGrid failures", async () => {
    await expect(mail.sendMail(
      { from: "paul@spiridus.sh", to: [{ name: "", address: "a@b.co" }], cc: [], subject: "x", text: "x" },
      { userId: otherId, role: "user" },
    )).rejects.toThrow("can't send as");

    sgSend.mockRejectedValueOnce({ response: { body: { errors: [{ message: "The from address does not match a verified Sender Identity" }] } } });
    const { message } = await mail.sendMail(
      { from: "paul@spiridus.sh", to: [{ name: "", address: "a@b.co" }], cc: [], subject: "x", text: "x" },
      { userId: paulId, role: "user" },
    );
    expect(message).toMatchObject({ status: "failed", error: "The from address does not match a verified Sender Identity" });
  });

  it("trashes, restores and purges a thread", async () => {
    const { stored: [a] } = await mail.ingestInbound(inbound());
    await mail.trashThread(paulBox, a.messageId, true);
    expect(await mail.listThreads(paulBox, "inbox")).toEqual([]);
    expect(await mail.listThreads(paulBox, "trash")).toHaveLength(1);
    await mail.trashThread(paulBox, a.messageId, false);
    expect(await mail.listThreads(paulBox, "inbox")).toHaveLength(1);
    await mail.trashThread(paulBox, a.messageId, true);
    await mail.purgeThread(paulBox, a.messageId);
    expect(await mail.getThread(paulBox, a.messageId)).toEqual([]);
  });

  it("moves a deleted mailbox's mail to the catch-all", async () => {
    await mail.ingestInbound(inbound());
    await mail.deleteMailbox(paulBox);
    expect(await mail.listThreads(null, "inbox")).toHaveLength(1);
  });
});
