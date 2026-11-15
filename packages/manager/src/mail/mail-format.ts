// Pure helpers for the mail feature: address normalization, threading keys,
// snippets. No IO, unit-tested in mail-format.test.ts.

export interface MailAddress {
  name: string;
  address: string;
}

/** Loose but sane: one @, no whitespace / angle brackets, a dotted domain. */
const ADDRESS_RE = /^[^\s@<>()",;:]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

export function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function isValidAddress(address: string): boolean {
  return ADDRESS_RE.test(address.trim());
}

/** Lowercase domain, no leading "@" or trailing dot; null when it doesn't look like one. */
export function normalizeDomain(domain: string): string | null {
  const d = domain.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : null;
}

export function addressDomain(address: string): string {
  return normalizeAddress(address).split("@")[1] ?? "";
}

/** Split a user-typed recipient list ("a@x.com, Bob <b@y.com>; c@z.com") into
 *  addresses. Throws on the first invalid entry so the composer can say which. */
export function parseRecipientList(input: string | string[] | undefined | null): MailAddress[] {
  const parts = Array.isArray(input) ? input : (input ?? "").split(/[,;\n]/);
  const out: MailAddress[] = [];
  const seen = new Set<string>();
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    const m = part.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
    const name = m ? m[1].trim() : "";
    const address = normalizeAddress(m ? m[2] : part);
    if (!isValidAddress(address)) throw new Error(`Invalid email address: ${part}`);
    if (seen.has(address)) continue;
    seen.add(address);
    out.push({ name, address });
  }
  return out;
}

/** "Re: Fwd: AW: Hello" → "hello". Used to thread replies whose client dropped
 *  In-Reply-To/References. */
export function normalizeSubject(subject: string | null | undefined): string {
  let s = (subject ?? "").trim();
  const prefix = /^(re|fwd?|aw|sv|wg|tr|antw)\s*(\[\d+\])?\s*:\s*/i;
  while (prefix.test(s)) s = s.replace(prefix, "");
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Subject for a reply: one "Re: " prefix, never stacked. */
export function replySubject(subject: string): string {
  const s = subject.trim();
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`;
}

/** Every <message-id> token in In-Reply-To / References headers, in order. */
export function extractMessageIds(...headers: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const h of headers) {
    if (!h) continue;
    for (const m of h.matchAll(/<[^<>\s]+>/g)) {
      if (!out.includes(m[0])) out.push(m[0]);
    }
  }
  return out;
}

/** Ensure a Message-ID is wrapped in angle brackets. */
export function bracketMessageId(id: string | null | undefined): string | null {
  const v = (id ?? "").trim();
  if (!v) return null;
  return v.startsWith("<") ? v : `<${v}>`;
}

/** References header for a reply: the parent's references + the parent's id,
 *  capped so a long thread doesn't grow the header forever. */
export function buildReferences(parentReferences: string | null, parentMessageId: string | null): string | null {
  const ids = extractMessageIds(parentReferences, parentMessageId);
  if (ids.length === 0) return null;
  return ids.slice(-20).join(" ");
}

/** Crude HTML → text for snippets and for HTML-only mail. Not a renderer. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** First ~160 chars of the body, quoted lines dropped, whitespace collapsed. */
export function makeSnippet(text: string, max = 160): string {
  const body = text
    .split("\n")
    .filter((l) => !l.trimStart().startsWith(">"))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return body.length > max ? `${body.slice(0, max - 1)}…` : body;
}

/** Plain text → minimal HTML (escaped, line breaks kept) for outgoing mail. */
export function textToHtml(text: string): string {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<div style="font-family:sans-serif;white-space:pre-wrap">${escaped.replace(/\n/g, "<br/>")}</div>`;
}

/** Filename safe for an S3 key segment. */
export function safeFilename(name: string): string {
  const cleaned = name.replace(/[^\w.\-]+/g, "_").replace(/^[._]+/, "").replace(/_+$/, "");
  return (cleaned || "attachment").slice(0, 120);
}

export interface SenderCheck {
  /** The From address is really the sender's. */
  verified: boolean;
  /** "DKIM pass for gmail.com", or why it isn't verified. */
  detail: string;
}

/** Is the From address really the sender's? SendGrid reports DKIM as
 *  "{@gmail.com : pass, @sendgrid.info : pass}". A passing signature from the
 *  From domain, or a parent or sub-domain of it (DMARC's relaxed alignment),
 *  proves it. SPF alone doesn't: it checks the envelope sender, not From. */
export function checkSender(fromAddress: string, auth: { spf: string | null; dkim: string | null } | null): SenderCheck {
  const from = addressDomain(fromAddress);
  const signatures = [...(auth?.dkim ?? "").matchAll(/@([a-z0-9.-]+)\s*:\s*([a-z]+)/gi)]
    .map((m) => ({ domain: m[1].toLowerCase().replace(/\.$/, ""), result: m[2].toLowerCase() }));
  const aligned = (d: string) => !!from && (d === from || from.endsWith(`.${d}`) || d.endsWith(`.${from}`));
  const pass = signatures.find((s) => s.result === "pass" && aligned(s.domain));
  if (pass) return { verified: true, detail: `DKIM pass for ${pass.domain}` };
  const signedBy = signatures.filter((s) => s.result === "pass").map((s) => s.domain);
  const why = signedBy.length > 0
    ? `signed by ${signedBy.join(", ")}, not by ${from || "the From domain"}`
    : `no DKIM signature from ${from || "the From domain"}`;
  return { verified: false, detail: `${why}; SPF ${auth?.spf?.trim().toLowerCase() || "none"}` };
}

/** Local parts kept for people and the domain's own roles, never given to a server. */
const RESERVED_LOCAL_PARTS = new Set([
  "abuse", "admin", "administrator", "billing", "contact", "hello", "help", "hostmaster", "info",
  "mailer-daemon", "no-reply", "noreply", "postmaster", "root", "sales", "security", "support", "team", "webmaster",
]);

/** Lowercase ASCII slug for an address: "Shop Front V2" → "shop-front-v2". */
export function addressSlug(s: string, max = 30): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
}

/** The local part a server's mailbox gets: its project's name, plus the
 *  instance's label when the project has more than one server ("shop-staging").
 *  The caller adds -2, -3… when the address is taken. */
export function serverLocalPart(projectName: string, instanceLabel: string, withLabel: boolean): string {
  const base = addressSlug(projectName) || "server";
  const label = withLabel ? addressSlug(instanceLabel) : "";
  const local = label && label !== base ? `${base}-${label}` : base;
  return RESERVED_LOCAL_PARTS.has(local) ? `${local}-server` : local;
}
