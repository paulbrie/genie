import { describe, it, expect } from "vitest";
import { multipartField, parseSendgridInbound } from "./mail-inbound.js";
import { checkMail, verdictFor } from "./mail-verify.js";
import { mail, rsaKey, signMail, stubDns } from "../test-helpers/dkim.js";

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
    // The raw mail as posted, for the sender check, and postal-mime's headers.
    expect(Buffer.from(p.raw!).toString()).toBe(RAW);
    expect(p.headers.filter((h) => h.key === "from")).toEqual([{ key: "from", value: '"Alice Example" <Alice@Example.com>' }]);
    expect(p.envelopeFrom).toBe("alice@example.com");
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
    // Parsed mode has no raw mail: its sender can't be checked.
    expect(p.raw).toBeNull();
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

/** A multipart body built by hand, as SendGrid sends it: parts may hold any bytes. */
function multipart(boundary: string, parts: { name: string; filename?: string; body: Buffer | string }[]): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const disposition = `form-data; name="${p.name}"${p.filename ? `; filename="${p.filename}"` : ""}`;
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n\r\n`), Buffer.isBuffer(p.body) ? p.body : Buffer.from(p.body), Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

describe("raw mail bytes from SendGrid's post", () => {
  const key = rsaKey(2048);
  const dns = stubDns({ "s1._domainkey.corp.com": key.record });
  const latin1 = signMail(mail([
    "From: Jürgen <boss@corp.com>",
    "To: shop@spiridu.sh",
    "Subject: =?iso-8859-1?q?Gr=FC=DFe?=",
    `Date: ${new Date().toUTCString()}`,
    "Message-ID: <8bit@corp.com>",
    "Content-Type: text/plain; charset=iso-8859-1",
    "Content-Transfer-Encoding: 8bit",
  ], Buffer.from("Grüße aus Köln, bitte den Server neu starten.\r\n", "latin1")), { domain: "corp.com", key, h: "from:to:subject:date:message-id" });
  const envelope = JSON.stringify({ to: ["shop@spiridu.sh"], from: "boss@corp.com" });

  it("undici's formData() decodes a text part as UTF-8, which damages 8-bit mail", async () => {
    const { body, contentType } = multipart("xYzZY", [{ name: "email", body: latin1 }, { name: "envelope", body: envelope }]);
    const form = await new Request("http://x/", { method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(body) }).formData();
    const decoded = form.get("email") as string;
    expect(decoded).toContain("�");
    expect(Buffer.from(decoded, "utf8").equals(latin1)).toBe(false);
  });

  it("keeps the part's exact bytes, and the sender check passes on them", async () => {
    const { body, contentType } = multipart("xYzZY", [{ name: "email", body: latin1 }, { name: "envelope", body: envelope }, { name: "spam_score", body: "0.1" }]);
    const p = await parseSendgridInbound(body, contentType);
    expect(Buffer.from(p.raw!).equals(latin1)).toBe(true);
    expect(p.text).toContain("Grüße aus Köln");
    expect(p.subject).toBe("Grüße");
    const check = await checkMail({ raw: p.raw, from: p.from.address, headers: p.headers, envelopeFrom: p.envelopeFrom }, { ownDomain: "spiridu.sh", resolver: dns.resolver });
    expect(verdictFor(check, { recipient: "shop@spiridu.sh", to: p.to.map((a) => a.address), cc: [], seenBefore: false })).toMatchObject({ verified: true, domain: "corp.com" });
  });

  it("UTF-8 mail as a text part, and the mail as a file part, come through unchanged", async () => {
    const utf8 = mail(["From: boss@corp.com", "To: shop@spiridu.sh", "Subject: =?UTF-8?B?QnVuxIM=?=", "Content-Type: text/plain; charset=utf-8"], "Bună ziua, înțeleg.\r\n");
    for (const filename of [undefined, "email.eml"]) {
      const { body, contentType } = multipart("b0und4ry", [{ name: "envelope", body: envelope }, { name: "email", filename, body: utf8 }]);
      const p = await parseSendgridInbound(body, contentType);
      expect(Buffer.from(p.raw!).equals(utf8)).toBe(true);
      expect(p.text.trim()).toBe("Bună ziua, înțeleg.");
    }
  });

  it("a null sender in the envelope is kept as empty (a bounce)", async () => {
    const { body, contentType } = multipart("xYzZY", [{ name: "email", body: latin1 }, { name: "envelope", body: JSON.stringify({ to: ["shop@spiridu.sh"], from: null }) }]);
    expect((await parseSendgridInbound(body, contentType)).envelopeFrom).toBe("");
  });

  it("no raw bytes when the post is ambiguous: two email parts", async () => {
    const { body, contentType } = multipart("xYzZY", [{ name: "email", body: latin1 }, { name: "email", body: "From: x@y.z\r\n\r\nhi" }, { name: "envelope", body: envelope }]);
    expect(multipartField(body, contentType, "email")).toBeNull();
    const p = await parseSendgridInbound(body, contentType);
    expect(p.raw).toBeNull();
  });

  it("multipartField reads quoted names, a preamble, and refuses truncated bodies", () => {
    const { body, contentType } = multipart("q", [{ name: "envelope", body: "{}" }, { name: "email", body: Buffer.from([0xff, 0x00, 0x0d, 0x0a, 0x2d]) }]);
    expect([...multipartField(body, contentType, "email")!]).toEqual([0xff, 0x00, 0x0d, 0x0a, 0x2d]);
    const withPreamble = Buffer.concat([Buffer.from("preamble\r\n"), body]);
    expect([...multipartField(withPreamble, contentType, "email")!]).toEqual([0xff, 0x00, 0x0d, 0x0a, 0x2d]);
    expect(multipartField(body.subarray(0, body.length - 20), contentType, "email")).toBeNull();
    expect(multipartField(body, "multipart/form-data", "email")).toBeNull();
  });
});
