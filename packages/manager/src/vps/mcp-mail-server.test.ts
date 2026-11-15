// genie-mail: how messages are shown to an agent (pure), and the tools against
// the test DB, scoped to the calling server's own mailbox. SendGrid is mocked.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { isTestDbAvailable, setupTestDb, truncateAllTables } from "../test-helpers/db.js";
import { makeProject } from "../test-helpers/fixtures.js";
import type { ParsedInbound } from "../mail/mail-inbound.js";

const { sgSend } = vi.hoisted(() => ({ sgSend: vi.fn(async (_msg: unknown) => [{ statusCode: 202 }]) }));
vi.mock("@sendgrid/mail", () => ({ default: { setApiKey: () => {}, send: sgSend } }));

import * as mail from "../mail/mail-service.js";
import * as projectService from "../projects/project-service.js";
import { formatMessage, handleMailMcpRequest, replyRecipients, UNTRUSTED_NOTE } from "./mcp-mail-server.js";
import { handleMcpRestRequest } from "./mcp-rest-router.js";
import { ensureStatsToken } from "./stats-token-service.js";

function view(over: Partial<mail.MailMessageView> = {}): mail.MailMessageView {
  return {
    id: "0b7e8f5e-0000-4000-8000-000000000001",
    mailboxId: "box",
    direction: "in",
    threadId: "0b7e8f5e-0000-4000-8000-000000000001",
    messageIdHeader: "<m1@gmail.com>",
    fromAddress: "alice@gmail.com",
    fromName: "Alice",
    to: [{ name: "", address: "shop@spiridus.sh" }],
    cc: [],
    mailboxAddress: "shop@spiridus.sh",
    replyTo: null,
    subject: "Hello",
    text: "Hi there",
    html: null,
    isRead: false,
    spamScore: 0.4,
    authResults: { spf: "pass", dkim: "{@gmail.com : pass}" },
    status: "received",
    error: null,
    deleted: false,
    createdAt: "2026-11-14T22:30:05.000Z",
    attachments: [],
    ...over,
  };
}

describe("formatMessage", () => {
  it("says whether the sender is verified, and flags likely spam", () => {
    const ok = formatMessage(view());
    expect(ok).toContain("From: Alice <alice@gmail.com> (sender verified: DKIM pass for gmail.com)");
    expect(ok).toContain("Date: 2026-11-14 22:30 UTC");
    expect(ok).toContain("Spam score: 0.4\n");
    expect(ok).toContain("Message id: 0b7e8f5e-0000-4000-8000-000000000001\n\nHi there");

    const forged = formatMessage(view({ fromAddress: "ceo@bank.com", fromName: "", authResults: { spf: "softfail", dkim: null }, spamScore: 7.5 }));
    expect(forged).toContain("From: ceo@bank.com (sender NOT verified: no DKIM signature from bank.com; SPF softfail; anyone can put this address on a mail)");
    expect(forged).toContain("Spam score: 7.5 (likely spam)");
  });

  it("lists attachments with their ids, shows a failed send's error, and cuts very long text", () => {
    const withFile = formatMessage(view({ attachments: [{ id: "att-1", filename: "invoice.pdf", contentType: "application/pdf", size: 48_000, stored: true }] }));
    expect(withFile).toContain("Attachments: invoice.pdf (application/pdf, 47 KB, id att-1)");

    const failed = formatMessage(view({ direction: "out", fromAddress: "shop@spiridus.sh", status: "failed", error: "quota" }));
    expect(failed).toContain("From: shop@spiridus.sh (sent from this server, FAILED: quota)");

    expect(formatMessage(view({ text: "x".repeat(25_000) }))).toContain("[… 5000 more characters not shown]");
  });
});

describe("replyRecipients", () => {
  it("answers the sender, or their Reply-To; reply-all adds the others but never the server", () => {
    const m = view({
      to: [{ name: "", address: "shop+news@spiridus.sh" }, { name: "Bob", address: "bob@x.com" }],
      cc: [{ name: "", address: "carol@y.com" }],
    });
    expect(replyRecipients(m, "shop@spiridus.sh", false)).toEqual({ to: [{ name: "Alice", address: "alice@gmail.com" }], cc: [] });
    expect(replyRecipients(m, "shop@spiridus.sh", true)).toEqual({
      to: [{ name: "Alice", address: "alice@gmail.com" }],
      cc: [{ name: "Bob", address: "bob@x.com" }, { name: "", address: "carol@y.com" }],
    });
    expect(replyRecipients(view({ replyTo: "help@gmail.com" }), "shop@spiridus.sh", false).to).toEqual([{ name: "", address: "help@gmail.com" }]);
  });

  it("follows up on mail the server sent to the same people", () => {
    const sent = view({ direction: "out", fromAddress: "shop@spiridus.sh", to: [{ name: "", address: "a@b.co" }], cc: [{ name: "", address: "c@d.co" }] });
    expect(replyRecipients(sent, "shop@spiridus.sh", false)).toEqual({ to: [{ name: "", address: "a@b.co" }], cc: [] });
    expect(replyRecipients(sent, "shop@spiridus.sh", true).cc).toEqual([{ name: "", address: "c@d.co" }]);
  });
});

function inbound(over: Partial<ParsedInbound> = {}): ParsedInbound {
  return {
    envelopeTo: ["shop-front@spiridus.sh"],
    from: { name: "GitHub", address: "noreply@github.com" },
    to: [{ name: "", address: "shop-front@spiridus.sh" }],
    cc: [],
    replyTo: null,
    subject: "[GitHub] Please verify your email address",
    messageId: `<${Math.random().toString(36).slice(2)}@github.com>`,
    inReplyTo: null,
    references: null,
    text: "Your code is 314159",
    html: null,
    spamScore: 0.1,
    auth: { spf: "pass", dkim: "{@github.com : pass}" },
    attachments: [],
    ...over,
  };
}

describe.skipIf(!isTestDbAvailable())("genie-mail tools", () => {
  let server: mail.ServerRef;
  const changed: string[] = [];

  async function call(name: string, args: Record<string, unknown> = {}, as: mail.ServerRef = server) {
    const res = (await handleMailMcpRequest(
      { id: 1, method: "tools/call", params: { name, arguments: args } },
      { server: as, onMailChanged: (id) => changed.push(id) },
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: res.result.content[0].text, isError: res.result.isError === true };
  }

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    sgSend.mockClear();
    changed.length = 0;
    process.env.SENDGRID_API_KEY = "SG.test";
    await mail.setMailDomain("spiridus.sh");
    const project = await makeProject({ name: "Shop Front" });
    server = { projectId: project.id, instanceId: "inst-1", projectName: "Shop Front", instanceLabel: "production", multiple: false };
  });

  it("lists the tools, and gives a server its address on first use", async () => {
    const list = (await handleMailMcpRequest({ id: 1, method: "tools/list" }, { server, onMailChanged: () => {} })) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(["mail_address", "mail_list", "mail_read", "mail_wait", "mail_send", "mail_reply", "mail_mark", "mail_attachment"]);

    const { text } = await call("mail_address");
    expect(text).toContain("This server's address: Shop Front <shop-front@spiridus.sh>");
    expect(text).toContain("shop-front+anything@spiridus.sh arrives here too");
    expect(text).toContain("20 of 20 messages left this hour, 100 of 100 today");
  });

  it("waits for a verification mail, reads it with its sender verified, and replies in the thread", async () => {
    await call("mail_address");
    await mail.ingestInbound(inbound());

    const waited = await call("mail_wait", { from: "github", subject: "verify", timeout_seconds: 0 });
    expect(waited.text.startsWith(UNTRUSTED_NOTE)).toBe(true);
    expect(waited.text).toContain("(sender verified: DKIM pass for github.com)");
    expect(waited.text).toContain("Your code is 314159");

    const none = await call("mail_wait", { from: "stripe", timeout_seconds: 0 });
    expect(none.text).toContain("Nothing matching arrived in shop-front@spiridus.sh");

    const listed = await call("mail_list");
    const threadId = listed.text.match(/thread ([0-9a-f-]{36})/)![1];
    const read = await call("mail_read", { thread_id: threadId });
    const messageId = read.text.match(/Message id: ([0-9a-f-]{36})/)![1];

    const replied = await call("mail_reply", { message_id: messageId, text: "Thanks" });
    expect(replied.text).toContain("Replied to GitHub <noreply@github.com>");
    expect(sgSend.mock.calls[0][0]).toMatchObject({ from: { email: "shop-front@spiridus.sh" }, subject: "Re: [GitHub] Please verify your email address" });
    expect((await call("mail_read", { thread_id: threadId })).text).toContain("(sent from this server)");
    expect(changed.length).toBeGreaterThan(0);
  });

  it("keeps each server to its own mailbox", async () => {
    await call("mail_address");
    const other: mail.ServerRef = { ...server, instanceId: "inst-2", instanceLabel: "staging", multiple: true };
    await call("mail_address", {}, other);
    const { stored: [msg] } = await mail.ingestInbound(inbound());

    expect((await call("mail_read", { thread_id: msg.messageId }, other))).toMatchObject({ isError: true, text: `No thread ${msg.messageId} in shop-front-staging@spiridus.sh` });
    expect((await call("mail_reply", { message_id: msg.messageId, text: "x" }, other)).isError).toBe(true);
    expect((await call("mail_mark", { thread_id: msg.messageId, action: "trash" }, other)).isError).toBe(true);
    expect((await call("mail_list", {}, other)).text).toContain("No mail in inbox.");
    expect((await call("mail_read", { thread_id: "not-an-id" })).text).toBe("thread_id must be an id as given by the other mail tools");
    expect(sgSend).not.toHaveBeenCalled();
  });

  it("sends within limits and says why it won't", async () => {
    const sent = await call("mail_send", { to: "Bob <bob@x.com>", subject: "Hi", text: "Hello" });
    expect(sent).toMatchObject({ isError: false });
    expect(sent.text).toContain("Sent from shop-front@spiridus.sh to Bob <bob@x.com>");
    expect(await call("mail_send", { to: "not an address", subject: "x", text: "x" })).toMatchObject({ isError: true, text: "Invalid email address: not an address" });

    const box = await mail.ensureServerMailbox(server);
    await mail.setMailboxSuspended(box.id, true);
    expect(await call("mail_send", { to: "bob@x.com", subject: "x", text: "x" })).toMatchObject({ isError: true, text: "Sending from shop-front@spiridus.sh is suspended by a Genie superadmin" });
    expect((await call("mail_address")).text).toContain("SUSPENDED");
  });

  it("answers POST /api/vps/mcp/mail for the token's own server, until it leaves its project", async () => {
    const instance = (id: string, label: string) => ({
      id,
      label,
      connection: { host: `10.0.0.${id.slice(-1)}`, port: 22, username: "root", privateKeyPath: "" },
      services: [],
    });
    const project = await makeProject({ name: "Shop Front", vps: [instance("inst-1", "production"), instance("inst-2", "Staging")] });
    const token = await ensureStatsToken(project.id, "inst-2");
    const deps = { broadcastChatMessage: () => {}, onIssueUpdated: () => {}, onMailChanged: () => {} };
    const srv = http.createServer((req, res) => void handleMcpRestRequest(req, res, "mail", deps));
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/vps/mcp/mail`;
    const post = (auth: string) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: auth },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mail_address", arguments: {} } }),
      });
    try {
      expect((await post("Bearer not-a-token")).status).toBe(401);
      const body = (await (await post(`Bearer ${token}`)).json()) as { result: { content: { text: string }[] } };
      expect(body.result.content[0].text).toContain("Shop Front (Staging) <shop-front-staging@spiridus.sh>");

      await projectService.removeVpsInstance(project.id, "inst-2");
      expect(await mail.findServerMailbox(project.id, "inst-2")).toBeNull();
      expect((await post(`Bearer ${token}`)).status).toBe(401);
    } finally {
      srv.close();
    }
  });
});
