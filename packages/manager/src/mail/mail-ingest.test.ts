// Receiving mail against the test DB: the sender verdict stored with each
// copy, a message shown only once its attachments are stored, a retry after a
// failure finishing it, and replays. Signed mails, stubbed DNS, mocked storage.
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { getTestDb, isTestDbAvailable, setupTestDb, truncateAllTables } from "../test-helpers/db.js";
import { makeUser } from "../test-helpers/fixtures.js";
import { mail as rawMail, rsaKey, signMail, stubDns } from "../test-helpers/dkim.js";
import { mailMessages } from "../db/schema.js";

const { put } = vi.hoisted(() => ({
  put: vi.fn(async (messageId: string, filename: string, _type: string, _content: Uint8Array): Promise<string | null> => `mail/${messageId}/${filename}`),
}));
vi.mock("./mail-storage.js", () => ({
  putMailAttachment: put,
  mailAttachmentUrl: async (key: string) => `https://bucket.invalid/${key}`,
  deleteMailAttachment: async () => {},
  isMailStorageConfigured: () => true,
}));

import * as mail from "./mail-service.js";
import { parseSendgridInbound, type ParsedInbound } from "./mail-inbound.js";
import { formatMessage } from "../vps/mcp-mail-server.js";

const key = rsaKey(2048);
const dns = stubDns({ "s1._domainkey.corp.com": key.record });

/** A mail from boss@corp.com signed by corp.com, with two attachments. */
function signedMail(o: { to?: string; messageId?: string; h?: string } = {}): Buffer {
  const body = [
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Please deploy the fix, screenshots attached.",
    "--b1",
    'Content-Type: image/png; name="one.png"',
    'Content-Disposition: attachment; filename="one.png"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("png-one").toString("base64"),
    "--b1",
    'Content-Type: image/png; name="two.png"',
    'Content-Disposition: attachment; filename="two.png"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("png-two").toString("base64"),
    "--b1--",
    "",
  ].join("\r\n");
  return signMail(rawMail([
    "From: Boss <boss@corp.com>",
    `To: ${o.to ?? "shop@spiridu.sh"}`,
    "Subject: Deploy the fix",
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${o.messageId ?? "<fix-1@corp.com>"}`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b1"',
  ], body), { domain: "corp.com", key, h: o.h ?? "from:to:cc:subject:date:message-id" });
}

/** What SendGrid posts for `raw`, parsed as the route does. */
async function delivered(raw: Buffer, envelopeTo: string[] = ["shop@spiridu.sh"]): Promise<ParsedInbound> {
  const form = new FormData();
  form.set("email", new Blob([new Uint8Array(raw)]), "email.eml");
  form.set("envelope", JSON.stringify({ to: envelopeTo, from: "boss@corp.com" }));
  const req = new Request("http://x/", { method: "POST", body: form });
  return parseSendgridInbound(Buffer.from(await req.arrayBuffer()), req.headers.get("content-type") ?? "");
}

describe.skipIf(!isTestDbAvailable())("receiving mail: verdict and readiness", () => {
  let shop: string;
  let paul: string;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    put.mockClear();
    put.mockImplementation(async (messageId: string, filename: string) => `mail/${messageId}/${filename}`);
    await mail.setMailDomain("spiridu.sh");
    const admin = await makeUser({ role: "superadmin" });
    shop = await mail.createMailbox({ address: "shop" }, admin.id);
    paul = await mail.createMailbox({ address: "paul" }, admin.id);
  });

  it("stores each copy's verdict: verified where the mail was addressed, not where it came as a Bcc", async () => {
    const r = await mail.ingestInbound(await delivered(signedMail(), ["shop@spiridu.sh", "paul@spiridu.sh"]), { resolver: dns.resolver });
    expect(r.stored.map((s) => [s.mailboxId, s.verdict.code]).sort()).toEqual([[paul, "not_addressed"], [shop, "verified"]].sort());

    const [thread] = await mail.listThreads(shop, "inbox");
    const [m] = await mail.getThread(shop, thread.threadId);
    expect(m.verdict).toMatchObject({ verified: true, domain: "corp.com", from: "boss@corp.com" });
    expect(m.attachments.map((a) => [a.filename, a.stored])).toEqual([["one.png", true], ["two.png", true]]);
    expect(formatMessage(m, "t0k3n")).toContain("Sender: verified: signed by corp.com and sent to this address.");
  });

  it("a mail whose attachments fail halfway isn't shown, and SendGrid's retry finishes it instead of counting a duplicate", async () => {
    put.mockImplementation(async (messageId: string, filename: string) => {
      if (filename === "two.png") throw new Error("bucket unavailable");
      return `mail/${messageId}/${filename}`;
    });
    const parsed = await delivered(signedMail());
    await expect(mail.ingestInbound(parsed, { resolver: dns.resolver })).rejects.toThrow("attachment 2 of 2 couldn't be stored (bucket unavailable)");
    expect(await mail.listThreads(shop, "inbox")).toEqual([]);
    expect((await mail.listMailboxes((await makeUser({ role: "superadmin" })).id, "superadmin")).find((b) => b.id === shop)?.unread).toBe(0);
    expect(await mail.findInbound(shop, { sinceSeconds: 600 })).toEqual([]);

    put.mockImplementation(async (messageId: string, filename: string) => `mail/${messageId}/${filename}`);
    const retry = await mail.ingestInbound(await delivered(signedMail()), { resolver: dns.resolver });
    expect(retry).toMatchObject({ duplicates: 0, stored: [{ mailboxId: shop, verdict: { code: "verified" } }] });
    // one.png isn't uploaded twice.
    expect(put.mock.calls.map((c) => c[1])).toEqual(["one.png", "two.png", "two.png"]);

    const threads = await mail.listThreads(shop, "inbox");
    expect(threads).toHaveLength(1);
    const [m] = await mail.getThread(shop, threads[0].threadId);
    expect(m.attachments.map((a) => a.filename)).toEqual(["one.png", "two.png"]);
    // A third delivery is a duplicate.
    expect(await mail.ingestInbound(await delivered(signedMail()), { resolver: dns.resolver })).toEqual({ stored: [], duplicates: 1 });
  });

  it("after an hour of failures the file is given up and the mail shown", async () => {
    put.mockImplementation(async (messageId: string, filename: string) => {
      if (filename === "two.png") throw new Error("object too large");
      return `mail/${messageId}/${filename}`;
    });
    await expect(mail.ingestInbound(await delivered(signedMail()), { resolver: dns.resolver })).rejects.toThrow();
    await getTestDb().execute(sql`UPDATE mail_messages SET created_at = created_at - interval '2 hours'`);
    await mail.ingestInbound(await delivered(signedMail()), { resolver: dns.resolver });
    const [t] = await mail.listThreads(shop, "inbox");
    const [m] = await mail.getThread(shop, t.threadId);
    expect(m.attachments.map((a) => [a.filename, a.stored])).toEqual([["one.png", true], ["two.png", false]]);
  });

  it("a check that couldn't run is run again when a retry finishes the message", async () => {
    put.mockImplementationOnce(async () => {
      throw new Error("bucket unavailable");
    });
    const down = stubDns({ "s1._domainkey.corp.com": async () => Promise.reject(Object.assign(new Error("x"), { code: "ESERVFAIL" })) });
    await expect(mail.ingestInbound(await delivered(signedMail()), { resolver: down.resolver })).rejects.toThrow();
    const [row] = await getTestDb().select({ verdict: mailMessages.verdict }).from(mailMessages);
    expect(row.verdict).toMatchObject({ code: "dns" });
    const r = await mail.ingestInbound(await delivered(signedMail()), { resolver: dns.resolver });
    expect(r.stored[0].verdict).toMatchObject({ code: "verified" });
  });

  it("a copy of a mail received before, with its Message-ID changed, is a replay", async () => {
    // corp.com doesn't sign Message-ID here, so a copy can change it without breaking the signature.
    const first = signedMail({ h: "from:to:cc:subject:date" });
    await mail.ingestInbound(await delivered(first), { resolver: dns.resolver });
    const copy = Buffer.from(first.toString("latin1").replace("<fix-1@corp.com>", "<fix-1-again@corp.com>"), "latin1");
    const r = await mail.ingestInbound(await delivered(copy), { resolver: dns.resolver });
    expect(r.stored[0].verdict).toMatchObject({ verified: false, code: "replayed", domain: "corp.com" });
  });

  it("two deliveries of one mail at once store it once", async () => {
    const [a, b] = await Promise.all([
      mail.ingestInbound(await delivered(signedMail()), { resolver: dns.resolver }),
      mail.ingestInbound(await delivered(signedMail()), { resolver: dns.resolver }),
    ]);
    expect(a.stored.length + b.stored.length).toBe(1);
    expect(a.duplicates + b.duplicates).toBe(1);
  });

  it("mail from before the check (no verdict, no ready_at) is shown and counts as not verified", async () => {
    await getTestDb().insert(mailMessages).values({
      mailboxId: shop,
      direction: "in",
      threadId: "0b7e8f5e-0000-4000-8000-000000000009",
      fromAddress: "old@corp.com",
      mailboxAddress: "shop@spiridu.sh",
      subject: "Older mail",
      authResults: { spf: "pass", dkim: "{@corp.com : pass}" },
      status: "received",
    });
    const [t] = await mail.listThreads(shop, "inbox");
    expect(t.subject).toBe("Older mail");
    const [m] = await mail.getThread(shop, t.threadId);
    expect(m.verdict).toBeNull();
    expect(formatMessage(m, "t0k3n")).toContain("Sender: NOT verified: it came before Genie checked senders itself.");
  });
});
