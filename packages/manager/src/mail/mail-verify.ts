// The sender check: is a mail really from the address in its From, written to
// this server, by a person, lately? Checked on the raw bytes SendGrid posts,
// with our own DKIM verification (mailauth), never SendGrid's summary of it.
//
// The rule ("known sender"). All of these, or the mail is not verified:
//  1. Raw mode; exactly one From header holding exactly one address; at most
//     one each of Subject, To, Cc, Date, Message-ID and Reply-To; well-formed
//     header lines, so that every parser reads the same From (mailauth's and
//     postal-mime's must agree).
//  2. A passing DKIM signature whose domain is the From domain or a parent of it
//     below the public suffix (never a child: students.uni.edu can't vouch for
//     uni.edu; never co.uk or github.io), without l=, with a key of 1024 bits or
//     more that isn't a test key, rsa-sha256 or ed25519, not expired, covering
//     From, Subject and Date.
//  3. The address the mail was delivered to (+tags aside) is in To or Cc, and
//     that header is signed too. Microsoft's mail never signs To or Cc, so it
//     fails here: a copy of a mail they sent someone else could be passed on to
//     us, and nothing tells the two apart.
//  4. Date within 48 h (at most 1 h ahead), a Message-ID, and the signature not
//     seen before on another message (a replay with its Message-ID changed).
//  5. Not automatic (Auto-Submitted other than "no", a null return path, List-*,
//     Precedence bulk/list/junk, X-Autoreply, X-Autorespond), and not from our
//     own mail domain.
//
// checkMail() does what depends on the message alone (DNS included), once per
// delivery; verdictFor() adds rule 3 and the replay check for each mailbox the
// copy goes to. Neither throws: a check that fails says "couldn't check", and
// anything unclear is not verified. Size, header size, signatures, DNS lookups
// and time are all bounded, so a hostile mail can't hang or exhaust the manager.

import { Resolver } from "node:dns/promises";
import { domainToASCII } from "node:url";
import { dkimVerify } from "mailauth/lib/dkim/verify";
import type { DKIMResult } from "mailauth";

// ─── Limits ─────────────────────────────────────────────────────────────────

/** SendGrid takes mail up to 30 MB. */
export const MAX_RAW_BYTES = 35 * 1024 * 1024;
/** Honest headers are a few to some tens of KB (Microsoft's ~30 KB). */
export const MAX_HEADER_BYTES = 256 * 1024;
/** DKIM-Signature fields checked; a mail with more is refused unchecked. */
export const MAX_SIGNATURES = 10;
export const MAX_AGE_MS = 48 * 3600_000;
export const MAX_AHEAD_MS = 3600_000;
export const MIN_KEY_BITS = 1024;

export interface DnsLimits {
  /** Tries per name on a transient failure (timeout, SERVFAIL). */
  tries: number;
  attemptMs: number;
  /** All lookups of one mail together. */
  budgetMs: number;
  maxLookups: number;
}

export const DNS_LIMITS: DnsLimits = { tries: 3, attemptMs: 2500, budgetMs: 12_000, maxLookups: MAX_SIGNATURES + 2 };
/** Everything for one mail, DNS included (body hashing of 30 MB takes well under this). */
export const CHECK_TIMEOUT_MS = 20_000;

// ─── Types ──────────────────────────────────────────────────────────────────

export type VerdictCode =
  | "verified"
  | "not_raw"
  | "too_large"
  | "malformed"
  | "too_many_signatures"
  | "from_count"
  | "from_addresses"
  | "duplicate_header"
  | "unsigned"
  | "not_aligned"
  | "child_domain"
  | "bad_signature"
  | "expired"
  | "weak_key"
  | "body_length"
  | "headers_unsigned"
  | "test_key"
  | "dns"
  | "own_domain"
  | "automatic"
  | "old"
  | "no_message_id"
  | "not_addressed"
  | "to_unsigned"
  | "replayed"
  | "error";

/** What's stored with each received message (mail_messages.verdict). */
export interface MailVerdict {
  v: 1;
  /** All five rules hold: safe to act on as the From address's. */
  verified: boolean;
  code: VerdictCode;
  /** In plain words, for people and agents ("their company's mail isn't signed"). */
  reason: string;
  /** The From domain, proven by a passing signature of it or its parent (rules
   *  1 and 2); null when the From isn't proven. Says nothing about rules 3 to 5. */
  domain: string | null;
  /** An automatic mail (rule 5), whatever else holds. */
  automatic: boolean;
  /** The From address checked (lowercase), when there was exactly one. */
  from: string | null;
  /** sha256 of the proving signature's b= (to spot replays). */
  signature: string | null;
  /** Header names the proving signature covers, lowercase. */
  signed: string[];
  /** Addresses in To and Cc. */
  recipients: number;
  checkedAt: string;
}

/** The per-message part of the check (checkMail). */
export interface MailCheck {
  /** The first rule broken by the message itself (all but 3 and the replay check). */
  failure: { code: VerdictCode; reason: string } | null;
  domain: string | null;
  automatic: boolean;
  from: string | null;
  signature: string | null;
  signed: string[];
  checkedAt: string;
}

export interface CheckInput {
  /** The mail exactly as received; null in SendGrid's parsed mode. */
  raw: Uint8Array | null;
  /** postal-mime's From address for the same bytes (what's stored and shown). */
  from: string;
  /** postal-mime's headers for the same bytes, keys lowercase. */
  headers: { key: string; value: string }[];
  /** SMTP MAIL FROM from SendGrid's envelope: "" for a null sender (a bounce), null when unknown. */
  envelopeFrom: string | null;
}

export type DnsResolver = (name: string, rrtype: string) => Promise<string[][]>;

export interface CheckOptions {
  /** Our mail domain: mail from it isn't acted on (v1). */
  ownDomain: string;
  /** The DNS the keys come from; real DNS when absent. */
  resolver?: DnsResolver;
  dnsLimits?: Partial<DnsLimits>;
  now?: Date;
  timeoutMs?: number;
}

// ─── Small helpers ──────────────────────────────────────────────────────────

/** Lowercase A-label domain without a trailing dot ("" when it isn't one). */
export function normDomain(d: string): string {
  const lower = d.trim().toLowerCase().replace(/\.$/, "");
  return lower ? domainToASCII(lower) : "";
}

function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at < 0 ? "" : normDomain(address.slice(at + 1));
}

/** Text from the mail put into a reason: letters, digits and . - only, short. */
function token(s: string, max = 80): string {
  const t = s.toLowerCase().replace(/[^a-z0-9.-]+/g, "").slice(0, max);
  return t || "?";
}

/** "paul+x@d" → "paul@d", lowercase. */
export function baseOf(address: string): string {
  const a = address.trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at < 0) return a;
  return `${a.slice(0, at).split("+")[0]}@${a.slice(at + 1)}`;
}

function fail(code: VerdictCode, reason: string): { code: VerdictCode; reason: string } {
  return { code, reason };
}

const LABEL: Record<string, string> = { subject: "Subject", to: "To", cc: "Cc", date: "Date", "message-id": "Message-ID", "reply-to": "Reply-To", from: "From" };

// ─── DNS ────────────────────────────────────────────────────────────────────

const TRANSIENT_DNS = new Set(["ETIMEOUT", "ETIMEDOUT", "ESERVFAIL", "ECONNREFUSED", "EREFUSED", "ECANCELLED", "ECONNRESET", "EAI_AGAIN"]);

function dnsError(code: string, name: string): Error {
  return Object.assign(new Error(`DNS ${code} for ${name}`), { code });
}

/** Real DNS: one try per call, the retries are boundedResolver's. */
function systemResolver(attemptMs: number): DnsResolver {
  const r = new Resolver({ timeout: attemptMs, tries: 1 });
  return (name, rrtype) => {
    if (rrtype !== "TXT") return Promise.reject(dnsError("ENOTFOUND", name));
    return r.resolveTxt(name);
  };
}

/** `base` with a few tries on transient failures, a time limit per try and for
 *  the whole mail, and a cap on lookups. Errors keep their c-ares codes, which
 *  mailauth reads (ENOTFOUND: no key; anything else: temperror). */
export function boundedResolver(base: DnsResolver, limits: DnsLimits): DnsResolver {
  const deadline = Date.now() + limits.budgetMs;
  let lookups = 0;
  return async (name, rrtype) => {
    if (++lookups > limits.maxLookups) throw dnsError("ELIMIT", name);
    for (let attempt = 1; ; attempt++) {
      const left = deadline - Date.now();
      if (left <= 0) throw dnsError("ETIMEOUT", name);
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          base(name, rrtype),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(dnsError("ETIMEOUT", name)), Math.min(limits.attemptMs, left));
          }),
        ]);
      } catch (err: unknown) {
        const code = (err as { code?: string }).code ?? "";
        if (!TRANSIENT_DNS.has(code) || attempt >= limits.tries) throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

// ─── Header scan (our own, before any parser) ───────────────────────────────

/** End of the header block (index of the blank line's first byte), or -1. */
function headerEnd(raw: Uint8Array, limit: number): number {
  // A mail starting with a blank line has no header.
  if (raw[0] === 0x0a || (raw[0] === 0x0d && raw[1] === 0x0a)) return 0;
  const n = Math.min(raw.length, limit + 4);
  for (let i = 0; i < n; i++) {
    if (raw[i] !== 0x0a) continue;
    // A line break followed by "\n" or "\r\n": the blank line.
    if (raw[i + 1] === 0x0a || (raw[i + 1] === 0x0d && raw[i + 2] === 0x0a)) return i + 1;
  }
  return -1;
}

const FIELD_NAME_COLON = /^[\x21-\x39\x3b-\x7e]+:/;

/** Lines that every parser reads the same way: "Name:" at the start of a field
 *  (no space before the colon), folds starting with a space or tab, no NUL, no
 *  CR that doesn't end a line. Returns why not, or null. */
function headerProblem(header: string): string | null {
  if (header.includes("\0")) return "its header holds a NUL byte";
  if (/\r(?!\n)/.test(header)) return "its header holds a stray line break";
  const lines = header.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]/.test(line)) {
      if (i === 0) return "its header starts with a folded line";
      continue;
    }
    if (!FIELD_NAME_COLON.test(line)) return "its header lines are malformed, so programs could read them differently";
  }
  return null;
}

// ─── Automatic mail (rule 5) ────────────────────────────────────────────────

function automaticWhy(headers: { key: string; value: string }[], envelopeFrom: string | null): string | null {
  for (const { key, value } of headers) {
    const v = value.trim().toLowerCase();
    if (key === "auto-submitted" && v.split(/[;\s(]/)[0] !== "no") return `an automatic mail (Auto-Submitted: ${token(v.split(/[;\s(]/)[0], 30)})`;
    if (key.startsWith("list-")) return `mailing-list mail (${token(key, 30)})`;
    const precedence = key === "precedence" ? /^(bulk|list|junk)\b/.exec(v) : null;
    if (precedence) return `bulk mail (Precedence: ${precedence[1]})`;
    if (key === "x-autoreply" || key === "x-autorespond") return `an automatic reply (${token(key, 30)})`;
    if (key === "return-path" && /^<\s*>$/.test(v.replace(/\s+/g, ""))) return "a bounce (empty return path)";
  }
  if (envelopeFrom !== null && /^<?\s*>?$/.test(envelopeFrom.trim())) return "a bounce (empty return path)";
  return null;
}

// ─── Signatures (rule 2) ────────────────────────────────────────────────────

type Relation = "same" | "parent" | "child" | "suffix" | "other";

/** How signing domain `d` stands to the From domain. The PSL decides where an
 *  organisation stops (mailauth's `aligned`: the two share an organizational
 *  domain), so co.uk or github.io never vouch for what's under them. */
function relation(d: string, from: string, sameOrganisation: boolean): Relation {
  if (d === from) return "same";
  if (from.endsWith(`.${d}`)) return sameOrganisation ? "parent" : "suffix";
  if (d.endsWith(`.${from}`)) return "child";
  return "other";
}

/** Well-known signers of companies that never set up their own DKIM. */
function unsignedCompany(d: string): string | null {
  if (/\.gappssmtp\.com$/.test(d)) return "Google Workspace without its own DKIM key";
  if (/\.onmicrosoft\.com$/.test(d)) return "Microsoft 365 without its own DKIM key";
  return null;
}

const REQUIRED_SIGNED = ["from", "subject", "date"] as const;

function signedNames(r: DKIMResult): string[] {
  const keys = (r.signingHeaders?.keys ?? "").split(":").map((k) => k.trim().toLowerCase()).filter(Boolean);
  return [...new Set(keys)];
}

/** mailauth's comments on a key it couldn't use (a fixed set, safe to show). */
const KEY_COMMENTS = new Set(["unknown key version", "unknown key type", "invalid public key", "inappropriate hash algorithm", "key not for email", "inappropriate key algorithm", "domain mismatch"]);

/** Why an aligned signature doesn't prove the From, or null when it does. */
function signatureProblem(r: DKIMResult, d: string, now: Date, headerCount: (name: string) => number): { code: VerdictCode; reason: string } | null {
  const s = r.status;
  const comment = String(s.comment ?? "");
  if (s.result === "temperror") return fail("dns", `couldn't check: ${d}'s DNS didn't answer`);
  if (s.result === "policy") {
    if (s.policy?.["dkim-rules"] === "weak-key") return fail("weak_key", `${d} signs with a weak key (under ${MIN_KEY_BITS} bits)`);
    return fail("weak_key", `${d} signs with the outdated rsa-sha1`);
  }
  if (s.result !== "pass") {
    if (comment === "expired") return fail("expired", `the signature from ${d} has expired`);
    if (comment === "no key") return fail("bad_signature", `${d} doesn't publish the key it signed with`);
    if (KEY_COMMENTS.has(comment)) return fail("bad_signature", `${d}'s signing key can't be used (${comment})`);
    if (comment === "body hash did not verify") return fail("bad_signature", `the text doesn't match the signature from ${d} (changed on the way, or forged)`);
    return fail("bad_signature", `the signature from ${d} doesn't match the mail (changed on the way, or forged)`);
  }
  if (r.canonBodyLengthLimited) return fail("body_length", `the signature from ${d} covers only the start of the text (l=), so text could have been added`);
  if (typeof r.modulusLength === "number" && r.modulusLength < MIN_KEY_BITS) return fail("weak_key", `${d} signs with a weak key (${r.modulusLength} bits)`);
  if (s.testing) return fail("test_key", `${d}'s signing key is marked as a test key`);
  // mailauth fails an x= in the past itself; a t= ahead is only flagged, and a
  // sender's clock a few minutes fast is common, so allow up to an hour.
  const signed = r.signTime ? Date.parse(r.signTime) : NaN;
  if (Number.isFinite(signed) && signed > now.getTime() + MAX_AHEAD_MS) return fail("expired", `the signature from ${d} is dated in the future`);
  const names = signedNames(r);
  for (const name of REQUIRED_SIGNED) {
    if (headerCount(name) === 0) return fail("headers_unsigned", `it has no ${LABEL[name]} line`);
    if (!names.includes(name)) return fail("headers_unsigned", `the signature from ${d} doesn't cover the ${LABEL[name]} line`);
  }
  return null;
}

const PROBLEM_RANK: VerdictCode[] = ["dns", "expired", "body_length", "weak_key", "test_key", "headers_unsigned", "bad_signature"];

// ─── The check ──────────────────────────────────────────────────────────────

function count(list: { key: string }[], key: string): number {
  let n = 0;
  for (const h of list) if (h.key === key) n++;
  return n;
}

const SINGLE = ["subject", "to", "cc", "date", "message-id", "reply-to"] as const;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("took too long"), { code: "ECHECKTIMEOUT" })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function utc(d: Date): string {
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Rules 1, 2, 4 (all but the replay check) and 5 for one delivered mail. Never throws. */
export async function checkMail(input: CheckInput, opts: CheckOptions): Promise<MailCheck> {
  const now = opts.now ?? new Date();
  const result: MailCheck = { failure: null, domain: null, automatic: false, from: null, signature: null, signed: [], checkedAt: now.toISOString() };
  const auto = automaticWhy(input.headers, input.envelopeFrom);
  result.automatic = auto !== null;
  try {
    return await runChecks(input, opts, now, result, auto);
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    result.domain = null;
    result.signature = null;
    result.signed = [];
    result.failure = code === "ECHECKTIMEOUT"
      ? fail("error", "couldn't check: it took too long")
      : fail("error", "couldn't check: the check itself failed");
    if (code !== "ECHECKTIMEOUT") console.warn("[mail] sender check failed:", err instanceof Error ? err.message : String(err));
    return result;
  }
}

async function runChecks(input: CheckInput, opts: CheckOptions, now: Date, result: MailCheck, auto: string | null): Promise<MailCheck> {
  const setFailure = (f: { code: VerdictCode; reason: string }) => {
    result.failure = f;
    return result;
  };
  const raw = input.raw;
  if (!raw) return setFailure(fail("not_raw", "couldn't check: the mail came without its raw form (SendGrid's parsed mode)"));
  if (raw.length > MAX_RAW_BYTES) return setFailure(fail("too_large", `couldn't check: the mail is too large (${Math.round(raw.length / 1024 / 1024)} MB)`));

  // Rule 1, before any parser: a header we can bound, in lines every parser reads alike.
  const end = headerEnd(raw, MAX_HEADER_BYTES);
  if (end < 0 && raw.length > MAX_HEADER_BYTES) return setFailure(fail("too_large", "couldn't check: its header is too large"));
  const header = Buffer.from(raw.buffer, raw.byteOffset, end < 0 ? raw.length : end).toString("latin1");
  const problem = headerProblem(header);
  if (problem) return setFailure(fail("malformed", problem));
  const signatureFields = (header.match(/^dkim-signature[ \t]*:/gim) ?? []).length;
  if (signatureFields > MAX_SIGNATURES) {
    return setFailure(fail("too_many_signatures", `it carries ${signatureFields} signatures, more than any honest mail (at most ${MAX_SIGNATURES} are checked)`));
  }

  const limits = { ...DNS_LIMITS, ...opts.dnsLimits };
  const resolver = boundedResolver(opts.resolver ?? systemResolver(limits.attemptMs), limits);
  const dkim = await withTimeout(
    dkimVerify(Buffer.from(raw.buffer, raw.byteOffset, raw.length), {
      resolver,
      minBitLength: MIN_KEY_BITS,
      rejectRsaSha1: true,
      maxSignatures: MAX_SIGNATURES,
      curTime: now,
    }),
    opts.timeoutMs ?? CHECK_TIMEOUT_MS,
  );
  const parsed = (dkim.headers?.parsed ?? []).map((h) => ({ key: String(h.key ?? "") }));
  const theirs = input.headers;

  // Rule 1: one From with one address, read the same by mailauth and postal-mime.
  const froms = count(parsed, "from");
  if (froms !== 1 || count(theirs, "from") !== froms) {
    return setFailure(fail("from_count", froms === 0 ? "it has no From line" : `it has ${Math.max(froms, count(theirs, "from"))} From lines`));
  }
  if (dkim.headerFrom.length !== 1) return setFailure(fail("from_addresses", dkim.headerFrom.length === 0 ? "its From line holds no address" : `its From line holds ${dkim.headerFrom.length} addresses`));
  if (dkim.fromSyntax !== "valid") return setFailure(fail("from_addresses", "its From line is malformed"));
  const from = dkim.headerFrom[0].toLowerCase();
  const fromDomain = domainOf(from);
  if (!fromDomain || from !== input.from.trim().toLowerCase()) return setFailure(fail("malformed", "its From line can be read two ways"));
  result.from = from;
  for (const key of SINGLE) {
    const n = count(parsed, key);
    if (n !== count(theirs, key)) return setFailure(fail("malformed", `its ${LABEL[key]} lines can be read two ways`));
    if (n > 1) return setFailure(fail("duplicate_header", `it has ${n} ${LABEL[key]} lines`));
  }

  // Rule 2: a signature by the From domain or a parent of it that proves From, Subject and Date.
  const results = dkim.results.filter((r) => r.signingDomain);
  const headerCount = (name: string) => count(parsed, name);
  let best: { code: VerdictCode; reason: string } | null = null;
  let childOrSuffix: { code: VerdictCode; reason: string } | null = null;
  const others: string[] = [];
  for (const r of results) {
    const d = normDomain(String(r.signingDomain));
    const rel = relation(d, fromDomain, !!r.status.aligned);
    if (rel === "child") {
      childOrSuffix ??= fail("child_domain", `signed by ${token(d)}, which can't vouch for ${fromDomain} (a sub-domain can't sign for its parent)`);
      continue;
    }
    if (rel === "suffix") {
      childOrSuffix ??= fail("not_aligned", `signed by ${token(d)}, a public suffix, which can't vouch for ${fromDomain}`);
      continue;
    }
    if (rel === "other") {
      if (r.status.result === "pass") others.push(d);
      continue;
    }
    const p = signatureProblem(r, d, now, headerCount);
    if (!p) {
      result.domain = fromDomain;
      result.signature = r.id ?? null;
      result.signed = signedNames(r);
      break;
    }
    if (!best || PROBLEM_RANK.indexOf(p.code) < PROBLEM_RANK.indexOf(best.code)) best = p;
  }
  if (!result.domain) {
    if (best) return setFailure(best);
    if (childOrSuffix) return setFailure(childOrSuffix);
    const company = others.map(unsignedCompany).find(Boolean);
    if (company) return setFailure(fail("not_aligned", `their company's mail isn't signed (${company})`));
    if (others.length > 0) return setFailure(fail("not_aligned", `signed by ${others.slice(0, 3).map((d) => token(d)).join(", ")}, not by ${fromDomain}`));
    return setFailure(fail("unsigned", `it isn't signed by ${fromDomain}, so anyone could have written it`));
  }

  // Rule 5.
  const own = normDomain(opts.ownDomain);
  if (own && (fromDomain === own || fromDomain.endsWith(`.${own}`))) return setFailure(fail("own_domain", `it's from this Genie's own mail domain (${own})`));
  if (auto) return setFailure(fail("automatic", auto));

  // Rule 4 (the replay check is verdictFor's).
  const dateHeader = dkim.headers?.parsed.find((h) => h.key === "date");
  const dateValue = dateHeader ? dateHeader.line.toString("latin1").replace(/^[^:]*:/, "").replace(/\r?\n/g, "").trim() : "";
  const date = new Date(dateValue);
  if (!dateValue || Number.isNaN(date.getTime())) return setFailure(fail("old", "its Date can't be read"));
  if (date.getTime() < now.getTime() - MAX_AGE_MS) return setFailure(fail("old", `written more than 48 hours ago (${utc(date)})`));
  if (date.getTime() > now.getTime() + MAX_AHEAD_MS) return setFailure(fail("old", `dated in the future (${utc(date)})`));
  if (count(parsed, "message-id") === 0) return setFailure(fail("no_message_id", "it has no Message-ID"));
  return result;
}

/** The verdict for the copy delivered to `recipient`: the message's own check,
 *  then rule 3 (this address in a signed To or Cc) and the replay check. */
export function verdictFor(
  check: MailCheck,
  copy: { recipient: string; to: string[]; cc: string[]; seenBefore: boolean },
): MailVerdict {
  const base: Omit<MailVerdict, "verified" | "code" | "reason"> = {
    v: 1,
    domain: check.domain,
    automatic: check.automatic,
    from: check.from,
    signature: check.signature,
    signed: check.signed,
    recipients: copy.to.length + copy.cc.length,
    checkedAt: check.checkedAt,
  };
  const no = (code: VerdictCode, reason: string): MailVerdict => ({ ...base, verified: false, code, reason });
  if (check.failure) return no(check.failure.code, check.failure.reason);

  const me = baseOf(copy.recipient);
  const inTo = copy.to.some((a) => baseOf(a) === me);
  const inCc = copy.cc.some((a) => baseOf(a) === me);
  const d = check.domain ?? "?";
  if (!inTo && !inCc) return no("not_addressed", `not addressed to ${me.replace(/[^a-z0-9.@_+-]/g, "")}: it came as a Bcc, a forward or a copy of mail sent to others`);
  if (!(inTo && check.signed.includes("to")) && !(inCc && check.signed.includes("cc"))) {
    return no("to_unsigned", `${d}'s signature doesn't cover the ${inTo ? "To" : "Cc"} line, so this could be a copy of a mail they sent to someone else (Microsoft's mail is signed this way)`);
  }
  if (copy.seenBefore) return no("replayed", "a copy of a mail received before, with its Message-ID changed");
  return { ...base, verified: true, code: "verified", reason: `signed by ${d} and sent to this address` };
}

/** The verdict when the check couldn't even be set up (never thrown to the sender). */
export function uncheckedVerdict(reason: string, recipients: number, now = new Date()): MailVerdict {
  return { v: 1, verified: false, code: "error", reason, domain: null, automatic: false, from: null, signature: null, signed: [], recipients, checkedAt: now.toISOString() };
}
