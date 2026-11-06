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
    return { to: [...new Set(to)], from: typeof env.from === "string" ? env.from : null };
  } catch {
    return { to: [], from: null };
  }
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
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

  if (rawEmail !== null) {
    const raw = typeof rawEmail === "string" ? rawEmail : new Uint8Array(await rawEmail.arrayBuffer());
    email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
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

  const from = flatten(email.from)[0] ?? { name: "", address: normalizeAddress(envelope.from ?? str(form, "from") ?? "unknown@unknown") };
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
  };
}
