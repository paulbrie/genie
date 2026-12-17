// Turns a SendGrid Inbound Parse POST (multipart/form-data) into a ParsedInbound.
//
// Two SendGrid modes are accepted:
//   - raw ("POST the raw, full MIME message", what Genie's setup configures):
//     the whole message is in the `email` field and parsed with postal-mime, so
//     charsets, Message-ID / References and attachments come out right.
//   - parsed (the default when the setting is created by hand): `headers`,
//     `text`, `html` and `attachment1..N` fields. Headers go through postal-mime
//     too; bodies are taken as sent.
// In both modes the real recipients come from `envelope` (RCPT TO), which also
// covers Bcc, rather than from the To header.
//
// Raw mode keeps the mail's bytes exactly as posted (`raw`) for the sender check
// (mail-verify.ts), and postal-mime parses those same bytes, so what's checked
// is what's stored. undici's formData() decodes a field without a filename as
// UTF-8, which replaces every byte of an 8-bit mail that isn't valid UTF-8 and
// breaks its DKIM signature; multipartField() reads the part's bytes instead.

import PostalMime, { type Address, type Email } from "postal-mime";
import { bracketMessageId, normalizeAddress, type MailAddress } from "./mail-format.js";

export interface InboundAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
  contentId: string | null;
}

export interface ParsedInbound {
  /** RCPT TO addresses, lowercased. */
  envelopeTo: string[];
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  replyTo: string | null;
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  text: string;
  html: string | null;
  spamScore: number | null;
  auth: { spf: string | null; dkim: string | null };
  attachments: InboundAttachment[];
  /** The mail exactly as received (raw mode); null in parsed mode, or when the
   *  post's `email` part couldn't be read byte for byte. */
  raw: Uint8Array | null;
  /** The headers as postal-mime read them, keys lowercase, in order. */
  headers: { key: string; value: string }[];
  /** SMTP MAIL FROM: "" for a null sender (a bounce), null when unknown. */
  envelopeFrom: string | null;
}

function flatten(list: Address[] | Address | undefined): MailAddress[] {
  const arr = Array.isArray(list) ? list : list ? [list] : [];
  const out: MailAddress[] = [];
  for (const a of arr) {
    if (a.group) {
      for (const m of a.group) if (m.address) out.push({ name: m.name ?? "", address: normalizeAddress(m.address) });
    } else if (a.address) {
      out.push({ name: a.name ?? "", address: normalizeAddress(a.address) });
    }
  }
  return out;
}

function str(form: FormData, key: string): string | null {
  const v = form.get(key);
  return typeof v === "string" ? v : null;
}

function parseEnvelope(raw: string | null): { to: string[]; from: string | null } {
  if (!raw) return { to: [], from: null };
  try {
    const env = JSON.parse(raw) as { to?: unknown; from?: unknown };
    const to = (Array.isArray(env.to) ? env.to : [env.to])
      .filter((t): t is string => typeof t === "string" && t.includes("@"))
      .map(normalizeAddress);
    // A null sender (bounces) comes as "" or null; anything else unknown.
    const from = typeof env.from === "string" ? env.from : "from" in env && env.from === null ? "" : null;
    return { to: [...new Set(to)], from };
  } catch {
    return { to: [], from: null };
  }
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

/** The bytes of the one part named `name` in a multipart/form-data body, as
 *  sent; null when there isn't exactly one or the body isn't well formed. */
export function multipartField(body: Buffer, contentType: string, name: string): Buffer | null {
  const m = contentType.match(/boundary=(?:"([^"]{1,200})"|([^\s;]{1,200}))/i);
  const boundary = m?.[1] ?? m?.[2];
  if (!boundary) return null;
  const delimiter = Buffer.from(`--${boundary}`);
  const crlfDelimiter = Buffer.from(`\r\n--${boundary}`);
  // The first delimiter starts the body or follows a preamble's line break.
  let pos = body.subarray(0, delimiter.length).equals(delimiter) ? 0 : body.indexOf(crlfDelimiter);
  if (pos < 0) return null;
  if (pos > 0) pos += 2;
  let found: Buffer | null = null;
  let matches = 0;
  for (;;) {
    pos += delimiter.length;
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break; // "--": the closing delimiter
    if (body[pos] !== 0x0d || body[pos + 1] !== 0x0a) return null;
    const headersEnd = body.indexOf("\r\n\r\n", pos + 2);
    if (headersEnd < 0) return null;
    const partHeaders = body.subarray(pos + 2, headersEnd).toString("latin1");
    const next = body.indexOf(crlfDelimiter, headersEnd + 4);
    if (next < 0) return null;
    const disposition = partHeaders.split("\r\n").find((l) => /^content-disposition\s*:/i.test(l)) ?? "";
    const n = disposition.match(/;\s*name\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]+))/i);
    if ((n?.[1] ?? n?.[2]) === name) {
      matches++;
      found = body.subarray(headersEnd + 4, next);
    }
    pos = next + 2;
  }
  return matches === 1 ? found : null;
}

/** undici's view of the `email` field and ours agree: the same bytes, or for a
 *  text field the same text once our bytes are read as UTF-8 the way it does. */
function sameField(ours: Buffer, theirs: string | Uint8Array): boolean {
  if (typeof theirs !== "string") return ours.equals(Buffer.from(theirs.buffer, theirs.byteOffset, theirs.byteLength));
  return new TextDecoder().decode(ours) === theirs;
}

/** Parse a multipart body. Throws on anything that isn't a usable SendGrid post. */
export async function parseSendgridInbound(body: Buffer, contentType: string): Promise<ParsedInbound> {
  if (!/multipart\/form-data/i.test(contentType)) throw new Error("Expected multipart/form-data");
  // undici's multipart parser (the one behind fetch) — no extra dependency.
  const form = await new Request("http://inbound.local/", {
    method: "POST",
    headers: { "content-type": contentType },
    body: new Uint8Array(body),
  }).formData();

  const envelope = parseEnvelope(str(form, "envelope"));
  const spamRaw = str(form, "spam_score");
  const spamScore = spamRaw !== null && spamRaw.trim() !== "" && Number.isFinite(Number(spamRaw)) ? Number(spamRaw) : null;
  const auth = { spf: str(form, "SPF"), dkim: str(form, "dkim") };

  const rawEmail = form.get("email");
  let email: Email;
  let text: string;
  let html: string | null;
  let attachments: InboundAttachment[];
  let raw: Uint8Array | null = null;

  if (rawEmail !== null) {
    const theirs = typeof rawEmail === "string" ? rawEmail : new Uint8Array(await rawEmail.arrayBuffer());
    const ours = multipartField(body, contentType, "email");
    if (ours && form.getAll("email").length === 1 && sameField(ours, theirs)) {
      raw = new Uint8Array(ours);
    } else {
      console.warn("[mail] inbound: the raw mail couldn't be read byte for byte; its sender can't be checked");
    }
    // The exact bytes when we have them; undici's text (as before) otherwise.
    email = await PostalMime.parse(raw ?? theirs, { attachmentEncoding: "arraybuffer" });
    text = email.text ?? "";
    html = email.html ?? null;
    attachments = (email.attachments ?? []).map((a, i) => ({
      filename: a.filename || `attachment-${i + 1}`,
      contentType: a.mimeType || "application/octet-stream",
      content: toBytes(a.content),
      contentId: a.contentId ?? null,
    }));
  } else {
    const headers = str(form, "headers");
    if (!headers) throw new Error("Neither `email` (raw mode) nor `headers` (parsed mode) present");
    email = await PostalMime.parse(`${headers.replace(/\s+$/, "")}\r\n\r\n`);
    text = str(form, "text") ?? "";
    html = str(form, "html");
    attachments = [];
    let info: Record<string, { filename?: string; type?: string; "content-id"?: string }> = {};
    try { info = JSON.parse(str(form, "attachment-info") ?? "{}"); } catch { /* names fall back to the part's */ }
    for (const [key, value] of form.entries()) {
      if (!/^attachment\d+$/.test(key) || typeof value === "string") continue;
      const meta = info[key] ?? {};
      attachments.push({
        filename: meta.filename || value.name || key,
        contentType: meta.type || value.type || "application/octet-stream",
        content: new Uint8Array(await value.arrayBuffer()),
        contentId: meta["content-id"] ? bracketMessageId(meta["content-id"]) : null,
      });
    }
  }

  const from = flatten(email.from)[0] ?? { name: "", address: normalizeAddress(envelope.from || str(form, "from") || "unknown@unknown") };
  const to = flatten(email.to);
  const cc = flatten(email.cc);
  // No envelope (shouldn't happen with SendGrid) → fall back to the visible recipients.
  const envelopeTo = envelope.to.length > 0 ? envelope.to : [...to, ...cc].map((a) => a.address);

  return {
    envelopeTo,
    from,
    to,
    cc,
    replyTo: flatten(email.replyTo)[0]?.address ?? null,
    subject: email.subject ?? str(form, "subject") ?? "",
    messageId: bracketMessageId(email.messageId),
    inReplyTo: email.inReplyTo?.trim() || null,
    references: email.references?.trim() || null,
    text,
    html,
    spamScore,
    auth,
    attachments,
    raw,
    headers: (email.headers ?? []).map((h) => ({ key: h.key.toLowerCase(), value: h.value })),
    envelopeFrom: envelope.from,
  };
}
