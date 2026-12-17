// Mail service against the test DB: routing to mailboxes / catch-all,
// de-duplication, threading, access, and the outgoing copy. SendGrid is mocked.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { isTestDbAvailable, setupTestDb, truncateAllTables } from "../test-helpers/db.js";
import { makeProject, makeUser } from "../test-helpers/fixtures.js";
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
    raw: null,
    headers: [],
    envelopeFrom: null,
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

describe.skipIf(!isTestDbAvailable())("mail-service: server mailboxes", () => {
  let projectId: string;
  let adminId: string;
  const ref = (over: Partial<mail.ServerRef> = {}): mail.ServerRef => ({
    projectId,
    instanceId: "inst-1",
    projectName: "Shop Front",
    instanceLabel: "production",
    multiple: false,
    ...over,
  });
  const to = [{ name: "", address: "a@b.co" }];

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    sgSend.mockClear();
    process.env.SENDGRID_API_KEY = "SG.test";
    await mail.setMailDomain("spiridus.sh");
    adminId = (await makeUser({ role: "superadmin" })).id;
    projectId = (await makeProject({ name: "Shop Front" })).id;
  });

  afterEach(() => {
    delete process.env.MAIL_SERVER_SENDS_PER_HOUR;
    delete process.env.MAIL_SERVER_MAX_RECIPIENTS;
  });

  it("makes one mailbox per server, named after its project", async () => {
    const box = await mail.ensureServerMailbox(ref());
    expect(box).toMatchObject({ address: "shop-front@spiridus.sh", displayName: "Shop Front", suspended: false });
    expect(await mail.ensureServerMailbox(ref())).toEqual(box);

    // A project's second server has its label in the name; a taken name gets a number.
    expect(await mail.ensureServerMailbox(ref({ instanceId: "inst-2", instanceLabel: "Staging", multiple: true }))).toMatchObject({
      address: "shop-front-staging@spiridus.sh",
      displayName: "Shop Front (Staging)",
    });
    const twin = (await makeProject({ name: "Shop Front" })).id;
    expect((await mail.ensureServerMailbox(ref({ projectId: twin }))).address).toBe("shop-front-2@spiridus.sh");

    // Two first calls at once agree on one mailbox.
    const [a, b] = await Promise.all([mail.ensureServerMailbox(ref({ instanceId: "inst-3" })), mail.ensureServerMailbox(ref({ instanceId: "inst-3" }))]);
    expect(a).toEqual(b);

    const listed = (await mail.listMailboxes(adminId, "superadmin")).find((m) => m.id === box.id);
    expect(listed).toMatchObject({ server: { projectId, projectName: "Shop Front", instanceId: "inst-1" }, suspended: false });
  });

  it("delivers mail for the server's address, +tags included, to its mailbox", async () => {
    const box = await mail.ensureServerMailbox(ref());
    await mail.ingestInbound(inbound({ envelopeTo: ["shop-front+signup@spiridus.sh"] }));
    expect(await mail.listThreads(box.id, "inbox")).toHaveLength(1);
  });

  it("sends from the server's own address only, within its limits", async () => {
    process.env.MAIL_SERVER_SENDS_PER_HOUR = "2";
    process.env.MAIL_SERVER_MAX_RECIPIENTS = "2";
    const box = await mail.ensureServerMailbox(ref());

    const { message } = await mail.sendServerMail(box, { to, cc: [], subject: "Hi", text: "x" });
    expect(message).toMatchObject({ fromAddress: "shop-front@spiridus.sh", mailboxId: box.id, status: "sent" });
    expect(sgSend.mock.calls[0][0]).toMatchObject({ from: { email: "shop-front@spiridus.sh", name: "Shop Front" } });

    const three = ["a@b.co", "c@d.co", "e@f.co"].map((address) => ({ name: "", address }));
    await expect(mail.sendServerMail(box, { to: three, cc: [], subject: "x", text: "x" })).rejects.toThrow("At most 2 recipients");

    await mail.sendServerMail(box, { to, cc: [], subject: "2", text: "x" });
    await expect(mail.sendServerMail(box, { to, cc: [], subject: "3", text: "x" })).rejects.toThrow(/sent 2 messages in the last hour.*in \d+ min/);
    expect(sgSend).toHaveBeenCalledTimes(2);
    const usage = await mail.serverSendUsage(box.id);
    expect(usage).toMatchObject({ lastHour: 2, lastDay: 2 });
    expect(usage.hourFreesIn).toBeGreaterThan(3500);
  });

  it("replies only within its own mailbox, and stops when suspended", async () => {
    const box = await mail.ensureServerMailbox(ref());
    const { stored: [mine] } = await mail.ingestInbound(inbound({ envelopeTo: ["shop-front@spiridus.sh"] }));
    const { stored: [elsewhere] } = await mail.ingestInbound(inbound({ envelopeTo: ["nobody@spiridus.sh"] }));

    await expect(mail.sendServerMail(box, { to, cc: [], subject: "x", text: "x", replyToMessageId: elsewhere.messageId })).rejects.toThrow("No message");
    const { message } = await mail.sendServerMail(box, { to, cc: [], subject: "Re: Hello", text: "x", replyToMessageId: mine.messageId });
    expect(message.threadId).toBe(mine.messageId);

    await mail.setMailboxSuspended(box.id, true);
    const suspended = await mail.ensureServerMailbox(ref());
    expect(suspended.suspended).toBe(true);
    await expect(mail.sendServerMail(suspended, { to, cc: [], subject: "x", text: "x" })).rejects.toThrow("suspended");
    await mail.setMailboxSuspended(box.id, false);
    expect((await mail.ensureServerMailbox(ref())).suspended).toBe(false);

    // People's mailboxes have no server to suspend.
    const paul = await mail.createMailbox({ address: "paul" }, adminId);
    await expect(mail.setMailboxSuspended(paul, true)).rejects.toThrow("Not a server's mailbox");
  });

  it("renames a mailbox: its mail stays, the old address goes to the catch-all, a server keeps the new name", async () => {
    const box = await mail.ensureServerMailbox(ref());
    const { stored: [before] } = await mail.ingestInbound(inbound({ envelopeTo: ["shop-front@spiridus.sh"] }));
    const paul = await mail.createMailbox({ address: "paul" }, adminId);

    await expect(mail.updateMailbox(box.id, { address: "paul" })).rejects.toThrow("paul@spiridus.sh already exists");
    await expect(mail.updateMailbox(box.id, { address: "shop+x" })).rejects.toThrow("can't contain '+'");
    await expect(mail.updateMailbox(box.id, { address: "shop@other.com" })).rejects.toThrow("must be on @spiridus.sh");
    await expect(mail.updateMailbox(box.id, { address: "not valid" })).rejects.toThrow("Invalid address");
    // The same address, bare or full, is no change.
    await mail.updateMailbox(paul, { address: "Paul" });
    await mail.updateMailbox(paul, { address: "paul@spiridus.sh" });

    await mail.updateMailbox(box.id, { address: "Shop" });
    expect(await mail.ensureServerMailbox(ref())).toMatchObject({ id: box.id, address: "shop@spiridus.sh" });
    expect((await mail.getThread(box.id, before.messageId)).map((m) => m.id)).toEqual([before.messageId]);

    await mail.ingestInbound(inbound({ envelopeTo: ["shop+news@spiridus.sh"] }));
    await mail.ingestInbound(inbound({ envelopeTo: ["shop-front@spiridus.sh"] }));
    expect(await mail.listThreads(box.id, "inbox")).toHaveLength(2);
    expect(await mail.listThreads(null, "inbox")).toHaveLength(1);
    const { message } = await mail.sendServerMail(await mail.ensureServerMailbox(ref()), { to, cc: [], subject: "x", text: "x" });
    expect(message.fromAddress).toBe("shop@spiridus.sh");
  });

  it("finds recent mail by sender and subject, and goes with its server", async () => {
    const box = await mail.ensureServerMailbox(ref());
    const rcpt = { envelopeTo: ["shop-front@spiridus.sh"] };
    await mail.ingestInbound(inbound({ ...rcpt, from: { name: "GitHub", address: "noreply@github.com" }, subject: "[GitHub] Verify your email_address" }));
    await mail.ingestInbound(inbound({ ...rcpt, subject: "Verify your emailXaddress" }));
    await mail.ingestInbound(inbound({ ...rcpt, subject: "Lunch?" }));

    expect((await mail.findInbound(box.id, { sinceSeconds: 600, from: "github" })).map((m) => m.subject)).toEqual(["[GitHub] Verify your email_address"]);
    // LIKE wildcards are taken literally.
    expect(await mail.findInbound(box.id, { sinceSeconds: 600, subject: "email_address" })).toHaveLength(1);
    expect(await mail.findInbound(box.id, { sinceSeconds: 600, subject: "%" })).toHaveLength(0);
    expect(await mail.findInbound(box.id, { sinceSeconds: 600 })).toHaveLength(3);

    expect(await mail.removeServerMailbox(projectId, "inst-1")).toBe(box.id);
    expect(await mail.findServerMailbox(projectId, "inst-1")).toBeNull();
    expect(await mail.listThreads(null, "inbox")).toHaveLength(3);
  });
});
