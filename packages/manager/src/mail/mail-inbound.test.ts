import { describe, it, expect } from "vitest";
import { parseSendgridInbound } from "./mail-inbound.js";

/** Encode a FormData the way SendGrid posts it: multipart body + content-type. */
async function encode(form: FormData): Promise<{ body: Buffer; contentType: string }> {
  const req = new Request("http://x/", { method: "POST", body: form });
  return { body: Buffer.from(await req.arrayBuffer()), contentType: req.headers.get("content-type") ?? "" };
}

const RAW = [
  'From: "Alice Example" <Alice@Example.com>',
  "To: Paul <paul@spiridus.sh>",
  "Cc: team@spiridus.sh",
  "Subject: =?UTF-8?B?SMOpbGxv?=",
  "Message-ID: <abc123@example.com>",
  "In-Reply-To: <prev@spiridus.sh>",
  "References: <root@spiridus.sh> <prev@spiridus.sh>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b1"',
  "",
  "--b1",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hi Paul,",
  "--b1",
  "Content-Type: application/pdf; name=\"doc.pdf\"",
  "Content-Disposition: attachment; filename=\"doc.pdf\"",
  "Content-Transfer-Encoding: base64",
  "",
  Buffer.from("%PDF-1.4 test").toString("base64"),
  "--b1--",
  "",
].join("\r\n");

describe("parseSendgridInbound", () => {
  it("parses raw mode (the full MIME message in `email`)", async () => {
    const form = new FormData();
    form.set("email", RAW);
    form.set("envelope", JSON.stringify({ to: ["Paul@spiridus.sh", "hidden-bcc@spiridus.sh"], from: "alice@example.com" }));
    form.set("spam_score", "1.2");
    form.set("SPF", "pass");
    form.set("dkim", "{@example.com : pass}");
    const { body, contentType } = await encode(form);

    const p = await parseSendgridInbound(body, contentType);
    expect(p.envelopeTo).toEqual(["paul@spiridus.sh", "hidden-bcc@spiridus.sh"]);
    expect(p.from).toEqual({ name: "Alice Example", address: "alice@example.com" });
    expect(p.to).toEqual([{ name: "Paul", address: "paul@spiridus.sh" }]);
    expect(p.cc).toEqual([{ name: "", address: "team@spiridus.sh" }]);
    expect(p.subject).toBe("Héllo");
    expect(p.messageId).toBe("<abc123@example.com>");
    expect(p.inReplyTo).toBe("<prev@spiridus.sh>");
    expect(p.references).toBe("<root@spiridus.sh> <prev@spiridus.sh>");
    expect(p.text.trim()).toBe("Hi Paul,");
    expect(p.spamScore).toBe(1.2);
    expect(p.auth).toEqual({ spf: "pass", dkim: "{@example.com : pass}" });
    expect(p.attachments).toHaveLength(1);
    expect(p.attachments[0].filename).toBe("doc.pdf");
    expect(p.attachments[0].contentType).toBe("application/pdf");
    expect(Buffer.from(p.attachments[0].content).toString()).toBe("%PDF-1.4 test");
  });

  it("parses the default (non-raw) mode with attachment files", async () => {
    const form = new FormData();
    form.set("headers", "From: bob@example.org\nTo: support@spiridus.sh\nSubject: Help\nMessage-ID: <m1@example.org>\n");
    form.set("text", "Please help");
    form.set("html", "<p>Please help</p>");
    form.set("envelope", JSON.stringify({ to: ["support@spiridus.sh"], from: "bob@example.org" }));
    form.set("attachments", "1");
    form.set("attachment-info", JSON.stringify({ attachment1: { filename: "a.txt", type: "text/plain" } }));
    form.set("attachment1", new Blob(["hello"], { type: "text/plain" }), "a.txt");
    const { body, contentType } = await encode(form);

    const p = await parseSendgridInbound(body, contentType);
    expect(p.from.address).toBe("bob@example.org");
    expect(p.subject).toBe("Help");
    expect(p.messageId).toBe("<m1@example.org>");
    expect(p.text).toBe("Please help");
    expect(p.html).toBe("<p>Please help</p>");
    expect(p.envelopeTo).toEqual(["support@spiridus.sh"]);
    expect(p.attachments.map((a) => [a.filename, Buffer.from(a.content).toString()])).toEqual([["a.txt", "hello"]]);
  });

  it("falls back to visible recipients when there is no envelope", async () => {
    const form = new FormData();
    form.set("email", RAW);
    const { body, contentType } = await encode(form);
    const p = await parseSendgridInbound(body, contentType);
    expect(p.envelopeTo).toEqual(["paul@spiridus.sh", "team@spiridus.sh"]);
  });

  it("rejects posts that aren't SendGrid's", async () => {
    await expect(parseSendgridInbound(Buffer.from("{}"), "application/json")).rejects.toThrow("multipart");
    const form = new FormData();
    form.set("foo", "bar");
    const { body, contentType } = await encode(form);
    await expect(parseSendgridInbound(body, contentType)).rejects.toThrow("Neither");
  });
});
