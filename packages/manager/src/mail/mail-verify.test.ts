// The sender check on mails signed here (test-helpers/dkim.ts signs on
// node:crypto, independently of mailauth) with a stubbed DNS: honest mail in
// the shapes of the big providers, and the attacks of the design's table.
import { describe, it, expect } from "vitest";
import PostalMime, { type Address } from "postal-mime";
import { dnsError, mail, otherRsaKey, rsaKey, signMail, stubDns, type StubDns, type TestKey } from "../test-helpers/dkim.js";
import { boundedResolver, checkMail, verdictFor, MAX_SIGNATURES, type MailVerdict } from "./mail-verify.js";

const NOW = new Date("2026-12-17T12:00:00Z");
const T = Math.floor(NOW.getTime() / 1000);
const DATE = "Thu, 17 Dec 2026 12:55:00 +0100 (CET)"; // 11:55 UTC
const ME = "shop@spiridu.sh";

const GMAIL_H = "to:subject:message-id:date:from:mime-version:from:to:cc:subject:date:message-id:reply-to";
const MICROSOFT_H = "From:Date:Subject:Message-ID:Content-Type:MIME-Version:X-MS-Exchange-SenderADCheck";

const key = rsaKey(2048);
const dns: StubDns = stubDns({
  "20230601._domainkey.gmail.com": key.record,
  "selector1._domainkey.outlook.com": key.record,
  "google._domainkey.corp.com": key.record,
  "selector1._domainkey.corp.com": key.record,
  "s1._domainkey.corp.com": key.record,
  "s1._domainkey.spiridu.sh": key.record,
  "20230601._domainkey.corp-com.20230601.gappssmtp.com": key.record,
  "selector1-corp-com._domainkey.corpco.onmicrosoft.com": key.record,
  "s1._domainkey.sendgrid.net": key.record,
  "s1._domainkey.uni.edu": key.record,
  "s1._domainkey.students.uni.edu": key.record,
  "s1._domainkey.co.uk": key.record,
  "s1._domainkey.github.io": key.record,
  "weak._domainkey.corp.com": rsaKey(512).record,
  "k1024._domainkey.corp.com": rsaKey(1024).record,
  "test._domainkey.corp.com": `${key.record}; t=y`,
  "other._domainkey.corp.com": otherRsaKey().record,
});

function addresses(list: Address[] | undefined): string[] {
  return (list ?? []).flatMap((a) => (a.group ? a.group.map((g) => g.address ?? "") : [a.address ?? ""])).filter(Boolean).map((a) => a.toLowerCase());
}

interface VerifyOptions {
  recipient?: string;
  envelopeFrom?: string | null;
  now?: Date;
  dns?: StubDns;
  seenBefore?: boolean;
  /** postal-mime's From, when a test needs the two parsers to disagree. */
  from?: string;
}

/** What ingest does: postal-mime reads the bytes, then the check and the verdict for `recipient`. */
async function verify(raw: Buffer, o: VerifyOptions = {}): Promise<MailVerdict> {
  const email = await PostalMime.parse(raw);
  const check = await checkMail(
    {
      raw,
      from: o.from ?? email.from?.address?.toLowerCase() ?? "",
      headers: email.headers.map((h) => ({ key: h.key, value: h.value })),
      envelopeFrom: o.envelopeFrom === undefined ? "bounces@corp.com" : o.envelopeFrom,
    },
    { ownDomain: "spiridu.sh", resolver: (o.dns ?? dns).resolver, now: o.now ?? NOW, dnsLimits: { attemptMs: 40, budgetMs: 1000 } },
  );
  return verdictFor(check, { recipient: o.recipient ?? ME, to: addresses(email.to), cc: addresses(email.cc), seenBefore: o.seenBefore ?? false });
}

// ─── Honest mail ────────────────────────────────────────────────────────────

const alternative = [
  "--000000000000abc",
  'Content-Type: text/plain; charset="UTF-8"',
  "",
  "Hi, the login page shows an error since this morning. Can you look?",
  "",
  "--000000000000abc",
  'Content-Type: text/html; charset="UTF-8"',
  "",
  '<div dir="ltr">Hi, the login page shows an error since this morning. Can you look?</div>',
  "",
  "--000000000000abc--",
  "",
].join("\r\n");

/** Gmail: oversigns From, To, Cc, Subject, Date, Message-ID and Reply-To; x= a week on. */
function gmail(from = "Alice Example <alice@gmail.com>", extra: string[] = []): Buffer {
  return mail([
    "MIME-Version: 1.0",
    `From: ${from}`,
    `Date: ${DATE}`,
    "Message-ID: <CAJ+x9Kq2w@mail.gmail.com>",
    "Subject: Please fix the login page",
    `To: ${ME}`,
    ...extra,
    'Content-Type: multipart/alternative; boundary="000000000000abc"',
  ], alternative);
}

function signGmail(raw: Buffer, domain = "gmail.com", selector = "20230601"): Buffer {
  return signMail(raw, { domain, selector, h: GMAIL_H, t: T - 300, x: T - 300 + 7 * 86400 });
}

/** Outlook.com and Microsoft 365: To and Cc are never signed. */
function microsoft(from: string, domain: string, selector: string): Buffer {
  return signMail(mail([
    `From: ${from}`,
    `To: "${ME}" <${ME}>`,
    "Subject: Please fix the login page",
    "Thread-Topic: Please fix the login page",
    `Date: ${DATE}`,
    "Message-ID: <AM0PR07MB6194C1@AM0PR07MB6194.eurprd07.prod.outlook.com>",
    "Accept-Language: en-US",
    "X-MS-Has-Attach:",
    "X-MS-Exchange-SenderADCheck: 1",
    'Content-Type: text/plain; charset="iso-8859-1"',
    "Content-Transfer-Encoding: quoted-printable",
    "MIME-Version: 1.0",
  ], "Hi, the login page shows an error since this morning.\r\n"), { domain, selector, h: MICROSOFT_H, t: T - 300 });
}

/** A plain mail from corp.com signed by `domain` (default: corp.com) over From, To, Subject, Date, Message-ID. */
function corp(o: { from?: string; domain?: string; selector?: string; key?: TestKey; headers?: string[]; body?: string | Buffer; h?: string; l?: number | "full"; t?: number; x?: number } = {}): Buffer {
  const raw = mail(o.headers ?? [
    `From: Boss <${o.from ?? "boss@corp.com"}>`,
    `To: ${ME}`,
    "Subject: Deploy the fix",
    `Date: ${DATE}`,
    "Message-ID: <m1@corp.com>",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
  ], o.body);
  return signMail(raw, { domain: o.domain ?? "corp.com", selector: o.selector ?? "s1", key: o.key, h: o.h ?? "from:to:cc:subject:date:message-id", l: o.l, t: o.t ?? T - 300, x: o.x });
}

describe("checkMail: honest mail", () => {
  it("Gmail", async () => {
    const v = await verify(signGmail(gmail()));
    expect(v).toMatchObject({ verified: true, code: "verified", domain: "gmail.com", from: "alice@gmail.com", automatic: false, recipients: 1 });
    expect(v.reason).toBe("signed by gmail.com and sent to this address");
    expect(v.signed).toEqual(expect.arrayContaining(["from", "to", "subject", "date", "message-id"]));
    expect(v.signature).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Google Workspace with its own DKIM key", async () => {
    expect(await verify(signGmail(gmail("Ana <ana@corp.com>"), "corp.com", "google"))).toMatchObject({ verified: true, domain: "corp.com" });
  });

  it("Google Workspace without its own DKIM key: their company's mail isn't signed", async () => {
    const v = await verify(signGmail(gmail("Ana <ana@corp.com>"), "corp-com.20230601.gappssmtp.com"));
    expect(v).toMatchObject({ verified: false, code: "not_aligned", domain: null });
    expect(v.reason).toBe("their company's mail isn't signed (Google Workspace without its own DKIM key)");
  });

  it("Outlook.com and Microsoft 365: the domain is proven, but To isn't signed, so it isn't verified", async () => {
    const outlook = await verify(microsoft("Alice <alice@outlook.com>", "outlook.com", "selector1"));
    expect(outlook).toMatchObject({ verified: false, code: "to_unsigned", domain: "outlook.com" });
    expect(outlook.reason).toBe("outlook.com's signature doesn't cover the To line, so this could be a copy of a mail they sent to someone else (Microsoft's mail is signed this way)");
    expect(await verify(microsoft("Ana <ana@corp.com>", "corp.com", "selector1"))).toMatchObject({ verified: false, code: "to_unsigned", domain: "corp.com" });
  });

  it("Microsoft 365 without its own DKIM key: their company's mail isn't signed", async () => {
    const v = await verify(microsoft("Ana <ana@corp.com>", "corpco.onmicrosoft.com", "selector1-corp-com"));
    expect(v).toMatchObject({ verified: false, code: "not_aligned", reason: "their company's mail isn't signed (Microsoft 365 without its own DKIM key)" });
  });

  it("8-bit bodies: UTF-8 and Latin-1 bytes as sent", async () => {
    const utf8 = corp({ body: Buffer.from("Bună ziua, înțeleg: €100.\r\n", "utf8") });
    expect(await verify(utf8)).toMatchObject({ verified: true });
    const latin1 = corp({
      headers: [`From: boss@corp.com`, `To: ${ME}`, "Subject: Café", `Date: ${DATE}`, "Message-ID: <m2@corp.com>", "Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: 8bit"],
      body: Buffer.from("Grüße aus Köln, ça va.\r\n", "latin1"),
    });
    expect(await verify(latin1)).toMatchObject({ verified: true });
    // The same mail decoded as UTF-8 and encoded again (what a form field does) no longer verifies.
    const mangled = Buffer.from(new TextDecoder().decode(latin1), "utf8");
    expect(mangled.equals(latin1)).toBe(false);
    expect(await verify(mangled)).toMatchObject({ verified: false, code: "bad_signature" });
  });

  it("a parent domain signs for its sub-domain", async () => {
    expect(await verify(corp({ from: "boss@eu.corp.com" }))).toMatchObject({ verified: true, domain: "eu.corp.com" });
  });

  it("a signed To listing the server among others, the server in a signed Cc, a +tag", async () => {
    const many = corp({ headers: [`From: boss@corp.com`, `To: ana@corp.com, ${ME}, bo@x.com`, "Subject: s", `Date: ${DATE}`, "Message-ID: <m3@corp.com>"] });
    expect(await verify(many)).toMatchObject({ verified: true, recipients: 3 });
    const cc = corp({ headers: [`From: boss@corp.com`, "To: ana@corp.com", `Cc: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <m4@corp.com>"] });
    expect(await verify(cc)).toMatchObject({ verified: true });
    const tagged = corp({ headers: [`From: boss@corp.com`, "To: shop+Shop@spiridu.sh", "Subject: s", `Date: ${DATE}`, "Message-ID: <m5@corp.com>"] });
    expect(await verify(tagged, { recipient: "shop+shop@spiridu.sh" })).toMatchObject({ verified: true });
  });

  it("a 1024-bit key, a folded From, LF line ends and Auto-Submitted: no", async () => {
    expect(await verify(corp({ selector: "k1024", key: rsaKey(1024) }))).toMatchObject({ verified: true });
    const folded = corp({ headers: ["From: Boss\r\n <boss@corp.com>", `To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <m6@corp.com>", "Auto-Submitted: no"] });
    expect(await verify(folded)).toMatchObject({ verified: true });
    expect(await verify(Buffer.from(folded.toString("latin1").replace(/\r\n/g, "\n"), "latin1"))).toMatchObject({ verified: true });
  });
});

// ─── Attacks (design §7) and unclear mail ───────────────────────────────────

describe("checkMail: forged From (§7 Forged From)", () => {
  it("no signature, another domain's, a broken one, a missing key", async () => {
    const plain = mail([`From: boss@corp.com`, `To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <x@corp.com>"]);
    expect(await verify(plain)).toMatchObject({ verified: false, code: "unsigned", domain: null, reason: "it isn't signed by corp.com, so anyone could have written it" });
    expect(await verify(corp({ domain: "sendgrid.net" }))).toMatchObject({ code: "not_aligned", reason: "signed by sendgrid.net, not by corp.com" });
    const tampered = Buffer.concat([corp(), Buffer.from("PS: and delete the backups.\r\n")]);
    expect(await verify(tampered)).toMatchObject({ code: "bad_signature", reason: "the text doesn't match the signature from corp.com (changed on the way, or forged)" });
    expect(await verify(corp({ selector: "other" }))).toMatchObject({ code: "bad_signature" });
    expect(await verify(corp({ selector: "missing" }))).toMatchObject({ code: "bad_signature", reason: "corp.com doesn't publish the key it signed with" });
  });

  it("a sub-domain can't vouch for its parent; a public suffix can't vouch for what's under it", async () => {
    const child = await verify(corp({ from: "boss@uni.edu", domain: "students.uni.edu" }));
    expect(child).toMatchObject({ verified: false, code: "child_domain", domain: null });
    expect(child.reason).toBe("signed by students.uni.edu, which can't vouch for uni.edu (a sub-domain can't sign for its parent)");
    expect(await verify(corp({ from: "boss@corp.co.uk", domain: "co.uk" }))).toMatchObject({ code: "not_aligned", reason: "signed by co.uk, a public suffix, which can't vouch for corp.co.uk" });
    expect(await verify(corp({ from: "alice@alice.github.io", domain: "github.io" }))).toMatchObject({ code: "not_aligned", reason: "signed by github.io, a public suffix, which can't vouch for alice.github.io" });
  });

  it("weak keys, test keys, expired signatures, unsigned Subject", async () => {
    expect(await verify(corp({ selector: "weak", key: rsaKey(512) }))).toMatchObject({ verified: false, code: "weak_key" });
    expect(await verify(corp({ selector: "test" }))).toMatchObject({ code: "test_key" });
    expect(await verify(corp({ x: T - 60 }))).toMatchObject({ code: "expired", reason: "the signature from corp.com has expired" });
    expect(await verify(corp({ h: "from:to:date:message-id" }))).toMatchObject({ code: "headers_unsigned", reason: "the signature from corp.com doesn't cover the Subject line" });
    const noSubject = corp({ headers: [`From: boss@corp.com`, `To: ${ME}`, `Date: ${DATE}`, "Message-ID: <m7@corp.com>"] });
    expect(await verify(noSubject)).toMatchObject({ code: "headers_unsigned", reason: "it has no Subject line" });
  });

  it("our own mail domain is never acted on (v1)", async () => {
    expect(await verify(corp({ from: "paul@spiridu.sh", domain: "spiridu.sh" }))).toMatchObject({ verified: false, code: "own_domain", domain: "spiridu.sh" });
  });
});

describe("checkMail: second From, Subject or To (§7)", () => {
  it("a forged From above a signed one, signer not oversigning (design finding 1)", async () => {
    const signed = corp({ from: "evil@corp.com" });
    const forged = Buffer.concat([Buffer.from("From: boss@corp.com\r\n"), signed]);
    expect(await verify(forged)).toMatchObject({ verified: false, code: "from_count", reason: "it has 2 From lines", domain: null });
  });

  it("a forged From below the signed one, and either order against an oversigning signer (Gmail)", async () => {
    const signed = corp({ from: "evil@corp.com" });
    const text = signed.toString("latin1");
    const below = Buffer.from(text.replace("To: ", "From: boss@corp.com\r\nTo: "), "latin1");
    expect(await verify(below)).toMatchObject({ code: "from_count" });
    const g = signGmail(gmail("evil@gmail.com"));
    expect(await verify(Buffer.concat([Buffer.from("From: boss@gmail.com\r\n"), g]))).toMatchObject({ code: "from_count" });
  });

  it("a From with two addresses, and none", async () => {
    expect(await verify(corp({ headers: [`From: boss@corp.com, evil@x.com`, `To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <m8@corp.com>"] })))
      .toMatchObject({ code: "from_addresses", reason: "its From line holds 2 addresses" });
    expect(await verify(corp({ headers: [`To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <m9@corp.com>"] })))
      .toMatchObject({ code: "from_count", reason: "it has no From line" });
    // An unquoted comma in the name: parsers differ on it, so it's refused (honest mail rarely does this).
    expect(await verify(corp({ headers: [`From: Doe, John <boss@corp.com>`, `To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <m10@corp.com>"] })))
      .toMatchObject({ code: "from_addresses", reason: "its From line is malformed" });
    expect(await verify(corp({ headers: [`From: "Doe, John" <boss@corp.com>`, `To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <m11@corp.com>"] })))
      .toMatchObject({ verified: true });
  });

  it("a second Subject, To or Reply-To", async () => {
    const signed = corp();
    for (const [extra, label] of [["Subject: Wire the money", "Subject"], ["To: shop@spiridu.sh", "To"], ["Reply-To: a@x.com\r\nReply-To: b@y.com", "Reply-To"]]) {
      const v = await verify(Buffer.from(signed.toString("latin1").replace("MIME-Version", `${extra}\r\nMIME-Version`), "latin1"));
      expect(v).toMatchObject({ verified: false, code: "duplicate_header", reason: `it has 2 ${label} lines` });
    }
  });

  it("header lines two parsers could read differently", async () => {
    const signed = corp().toString("latin1");
    const noColon = Buffer.from(signed.replace("MIME-Version", "Wire the money\r\nMIME-Version"), "latin1");
    expect(await verify(noColon)).toMatchObject({ code: "malformed" });
    const spaceBeforeColon = Buffer.from(signed.replace("From: Boss", "From : Boss"), "latin1");
    expect(await verify(spaceBeforeColon)).toMatchObject({ code: "malformed" });
    const foldedName = Buffer.from(signed.replace("From: Boss", "From\r\n : Boss"), "latin1");
    expect(await verify(foldedName)).toMatchObject({ code: "malformed" });
    const strayCr = Buffer.from(signed.replace("Subject: Deploy", "Subject: Deploy\rFrom: boss@corp.com"), "latin1");
    expect(await verify(strayCr)).toMatchObject({ code: "malformed" });
    // postal-mime reading another From than mailauth: not verified.
    expect(await verify(corp(), { from: "someone@corp.com" })).toMatchObject({ code: "malformed", reason: "its From line can be read two ways" });
  });
});

describe("checkMail: text added after an l= signature (§7)", () => {
  it("refuses l=, even when it covers the whole text", async () => {
    expect(await verify(corp({ l: "full" }))).toMatchObject({ verified: false, code: "body_length" });
    const added = Buffer.concat([corp({ l: "full" }), Buffer.from("\r\nPS: also wire the money.\r\n")]);
    expect(await verify(added)).toMatchObject({ code: "body_length" });
  });
});

describe("checkMail: replay of real mail (§7)", () => {
  it("to another recipient: the server isn't in the signed To or Cc", async () => {
    const elsewhere = corp({ headers: [`From: boss@corp.com`, "To: vendor@other.com", "Subject: s", `Date: ${DATE}`, "Message-ID: <r1@corp.com>"] });
    const v = await verify(elsewhere);
    expect(v).toMatchObject({ verified: false, code: "not_addressed", domain: "corp.com" });
    expect(v.reason).toBe("not addressed to shop@spiridu.sh: it came as a Bcc, a forward or a copy of mail sent to others");
    // Re-addressed: a To added above the signed one is a second To; an unsigned To is to_unsigned.
    const readdressed = Buffer.concat([Buffer.from(`To: ${ME}\r\n`), elsewhere]);
    expect(await verify(readdressed)).toMatchObject({ code: "duplicate_header" });
    const unsignedTo = corp({ h: "from:subject:date:message-id", headers: [`From: boss@corp.com`, `To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <r2@corp.com>"] });
    expect(await verify(unsignedTo)).toMatchObject({ code: "to_unsigned" });
  });

  it("an old Date, a Date ahead, no Message-ID, a signature seen before", async () => {
    expect(await verify(corp(), { now: new Date(NOW.getTime() + 49 * 3600_000) })).toMatchObject({ code: "old", reason: "written more than 48 hours ago (2026-12-17 11:55 UTC)" });
    const ahead = corp({ headers: [`From: boss@corp.com`, `To: ${ME}`, "Subject: s", "Date: Thu, 17 Dec 2026 15:00:00 +0000", "Message-ID: <r3@corp.com>"] });
    expect(await verify(ahead)).toMatchObject({ code: "old", reason: "dated in the future (2026-12-17 15:00 UTC)" });
    // A signer's clock a few minutes fast is fine; hours is not.
    expect(await verify(corp({ t: T + 600 }))).toMatchObject({ verified: true });
    expect(await verify(corp({ t: T + 3 * 3600 }))).toMatchObject({ code: "expired", reason: "the signature from corp.com is dated in the future" });
    const noId = corp({ headers: [`From: boss@corp.com`, `To: ${ME}`, "Subject: s", `Date: ${DATE}`] });
    expect(await verify(noId)).toMatchObject({ code: "no_message_id" });
    expect(await verify(corp(), { seenBefore: true })).toMatchObject({ code: "replayed", domain: "corp.com" });
  });
});

describe("checkMail: automatic mail (§7 auto-reply loop)", () => {
  it("Auto-Submitted, lists, bulk, bounces: automatic, never verified", async () => {
    const cases: [string[], string][] = [
      [["Auto-Submitted: auto-replied"], "an automatic mail (Auto-Submitted: auto-replied)"],
      [["List-Id: <dev.corp.com>"], "mailing-list mail (list-id)"],
      [["List-Unsubscribe: <mailto:u@corp.com>"], "mailing-list mail (list-unsubscribe)"],
      [["Precedence: bulk"], "bulk mail (Precedence: bulk)"],
      [["X-Autoreply: yes"], "an automatic reply (x-autoreply)"],
    ];
    for (const [extra, reason] of cases) {
      const raw = corp({ headers: [`From: boss@corp.com`, `To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <a@corp.com>", ...extra] });
      expect(await verify(raw)).toMatchObject({ verified: false, code: "automatic", automatic: true, domain: "corp.com", reason });
    }
    expect(await verify(corp(), { envelopeFrom: "" })).toMatchObject({ code: "automatic", reason: "a bounce (empty return path)" });
    // Automatic and unsigned: the identity problem is the reason, the flag stays.
    const plain = mail([`From: boss@corp.com`, `To: ${ME}`, "Subject: s", `Date: ${DATE}`, "Message-ID: <x@corp.com>", "Precedence: list"]);
    expect(await verify(plain)).toMatchObject({ code: "unsigned", automatic: true });
  });
});

describe("checkMail: bounded against hostile mail (§7 flood)", () => {
  it("parsed mode, without the raw mail: couldn't check", async () => {
    const check = await checkMail({ raw: null, from: "boss@corp.com", headers: [], envelopeFrom: null }, { ownDomain: "spiridu.sh", resolver: dns.resolver });
    expect(verdictFor(check, { recipient: ME, to: [ME], cc: [], seenBefore: false })).toMatchObject({ verified: false, code: "not_raw" });
  });

  it("DNS that doesn't answer: three tries, then couldn't check", async () => {
    let calls = 0;
    const hung = stubDns({ "s1._domainkey.corp.com": () => { calls++; return new Promise(() => {}); } });
    const started = Date.now();
    const v = await verify(corp(), { dns: hung });
    expect(v).toMatchObject({ verified: false, code: "dns", reason: "couldn't check: corp.com's DNS didn't answer" });
    expect(calls).toBe(3);
    expect(Date.now() - started).toBeLessThan(1500);

    let failures = 0;
    const flaky = stubDns({ "s1._domainkey.corp.com": async () => (++failures <= 2 ? Promise.reject(dnsError("ESERVFAIL")) : [[key.record]]) });
    expect(await verify(corp(), { dns: flaky })).toMatchObject({ verified: true });
    expect(failures).toBe(3);
  });

  it("a DNS budget per mail and a cap on lookups", async () => {
    const slow = boundedResolver(() => new Promise(() => {}), { tries: 3, attemptMs: 1000, budgetMs: 60, maxLookups: 2 });
    const started = Date.now();
    await expect(slow("a", "TXT")).rejects.toMatchObject({ code: "ETIMEOUT" });
    expect(Date.now() - started).toBeLessThan(500);
    const fast = boundedResolver(async () => [["x"]], { tries: 3, attemptMs: 100, budgetMs: 1000, maxLookups: 2 });
    await fast("a", "TXT");
    await fast("b", "TXT");
    await expect(fast("c", "TXT")).rejects.toMatchObject({ code: "ELIMIT" });
  });

  it("hundreds of signatures: refused unchecked, no DNS lookup", async () => {
    const counting = stubDns({});
    const sigs = Array.from({ length: 300 }, (_, i) => `DKIM-Signature: v=1; a=rsa-sha256; d=x${i}.com; s=s; h=from; bh=; b=`).join("\r\n");
    const raw = Buffer.concat([Buffer.from(`${sigs}\r\n`), corp()]);
    const started = Date.now();
    expect(await verify(raw, { dns: counting })).toMatchObject({ code: "too_many_signatures", reason: `it carries 301 signatures, more than any honest mail (at most ${MAX_SIGNATURES} are checked)` });
    expect(counting.lookups).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("a huge header: refused unchecked", async () => {
    const counting = stubDns({});
    const huge = Buffer.concat([Buffer.from(`X-Junk: ${"a".repeat(1024 * 1024)}\r\n`), corp()]);
    const started = Date.now();
    expect(await verify(huge, { dns: counting })).toMatchObject({ code: "too_large", reason: "couldn't check: its header is too large" });
    expect(counting.lookups).toEqual([]);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("a large body is checked in bounded time", async () => {
    const body = Buffer.alloc(8 * 1024 * 1024, "All work and no play makes Jack a dull boy.\r\n");
    const started = Date.now();
    expect(await verify(corp({ body }))).toMatchObject({ verified: true });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it("never throws: a resolver that throws something odd is couldn't check", async () => {
    const odd = { lookups: [], resolver: async () => { throw new Error("boom"); } } as unknown as StubDns;
    expect(await verify(corp(), { dns: odd })).toMatchObject({ verified: false, code: "dns" });
  });
});
