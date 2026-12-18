// The server inbox, for a server's admin (requests by email): mail_inbox lists
// the mail a server's mailbox received, after a cursor, with the sender verdict
// stored when it arrived (mail-verify.ts), and mail_respond answers a message's
// verified sender in its thread. Both reach only the calling server's own
// mailbox (vps/mcp-mail-server.ts: the genie-mail token), mark nothing read and
// move nothing, so the agents' tools (mail_list, mail_read, mail_wait) show the
// same as before.
//
// The cursor. A message joins the inbox once it is complete (ready_at), and the
// first mail_inbox call after that gives it a place: the mailbox's next number
// (mail_mailboxes.inbox_seq, which only grows), in the order messages became
// ready. A place is written once and never changed, and the cursor is the last
// place listed. Places are given only with the mailbox's row locked, and the
// lock is let go only once they're committed, so places become visible in
// order: a call can't list place n+1 while n is still being written, and a
// purged message never frees its number. Nothing depends on clocks or on the
// database's transaction ids (a restored database keeps its counters): mail
// arriving in the same millisecond, attachments stored late and concurrent
// callers neither skip nor repeat. Mail received before the inbox existed has
// places 1, 2… from the migration (migrate.ts mail_inbox).
//
// The answer. mail_respond sends to one address only: the From address the
// manager's own check verified (verdict.from), never Reply-To, Cc or anything
// named in the text; the caller must name it too. Refused unless the verdict is
// verified, for automatic senders and our own addresses (loops), over the
// server's sending limits or while it's suspended, and over 3 answers a message
// or 6 an hour a recipient. Each call carries an idempotency key: the claim is
// written before sending, so a call retried with the same key never sends
// twice; a claim found still "sending" may have gone and isn't sent again.

import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { mailAttachments, mailMessages, mailResponses } from "../db/schema.js";
import { addressDomain, normalizeAddress, replySubject, type MailAddress } from "./mail-format.js";
import {
  deliver,
  getMailSettings,
  overLimit,
  readyCond,
  serverSendLimits,
  serverSendUsage,
  type MessageRow,
  type ServerMailbox,
} from "./mail-service.js";
import type { MailSignature } from "./mail-signature.js";
import type { MailVerdict } from "./mail-verify.js";

// ─── Cursor (pure) ──────────────────────────────────────────────────────────

/** Before every place. */
export const START = 0;

const CURSOR_RE = /^i1\.(0|[1-9]\d{0,14})$/;

/** The cursor for "after place `seq`". */
export function encodeCursor(seq: number): string {
  return `i1.${seq}`;
}

/** The place in a cursor mail_inbox gave, or null. */
export function decodeCursor(s: string): number | null {
  const m = CURSOR_RE.exec(s);
  return m ? Number(m[1]) : null;
}

// ─── Inbox ──────────────────────────────────────────────────────────────────

export interface InboxAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  /** Its bytes are stored (mail_attachment gives a link). */
  stored: boolean;
  /** It has a Content-ID: shown inside the text (logos, signatures). */
  inline: boolean;
}

export interface InboxMessage {
  id: string;
  threadId: string;
  /** The Message-ID header. */
  messageIdHeader: string | null;
  readyAt: string;
  receivedAt: string;
  from: MailAddress;
  /** The address on our domain this copy was delivered to, +tag kept (lowercase). */
  envelopeTo: string;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  text: string;
  /** What the sender wrote is only in the HTML: the text was made from it (or is blank). */
  htmlOnly: boolean;
  /** The sender check stored when it arrived; null for mail from before the check (not verified). */
  verdict: MailVerdict | null;
  attachments: InboxAttachment[];
}

export interface InboxPage {
  messages: InboxMessage[];
  /** Where the next call starts: the last place listed (or the one it was given). */
  next: number;
  /** More messages are listable now: call again with `next` at once. */
  more: boolean;
}

/** Give the mailbox's received messages that are complete but have no place
 *  yet the next places, in the order they became ready. With the mailbox's row
 *  locked (FOR NO KEY UPDATE: mail still arrives meanwhile, its foreign key
 *  only shares the row) until the places are committed; the UPDATE runs after
 *  the lock is granted, so it sees every place given before. Returns the
 *  mailbox's last place. */
async function placeReady(mailboxId: string): Promise<number> {
  return getDb().transaction(async (tx) => {
    const locked = (await tx.execute<{ seq: string }>(sql`SELECT inbox_seq::text AS seq FROM mail_mailboxes WHERE id = ${mailboxId} FOR NO KEY UPDATE`)) as unknown as { seq: string }[];
    if (locked.length === 0) return START;
    const base = Number(locked[0].seq);
    const placed = (await tx.execute<{ seq: string }>(sql`
      UPDATE mail_messages m SET inbox_seq = ${base}::bigint + t.pos
      FROM (
        SELECT id, row_number() OVER (ORDER BY ready_at, created_at, id) AS pos
        FROM mail_messages
        WHERE mailbox_id = ${mailboxId} AND direction = 'in' AND inbox_seq IS NULL AND ready_at IS NOT NULL
      ) t
      WHERE m.id = t.id
      RETURNING m.inbox_seq::text AS seq`)) as unknown as { seq: string }[];
    if (placed.length === 0) return base;
    const top = placed.reduce((n, r) => Math.max(n, Number(r.seq)), base);
    await tx.execute(sql`UPDATE mail_mailboxes SET inbox_seq = ${top}::bigint WHERE id = ${mailboxId}`);
    return top;
  });
}

/** Received mail of `mailboxId` after place `after` (START for all of it), at
 *  most `limit`, in inbox order, trash included. `startNow` lists nothing and
 *  gives the place after which mail arriving from now on comes. */
export async function listInbox(
  mailboxId: string,
  opts: { after: number | null; limit: number; startNow?: boolean },
): Promise<InboxPage> {
  const after = opts.after ?? START;
  const last = await placeReady(mailboxId);
  if (opts.startNow) return { messages: [], next: Math.max(after, last), more: false };

  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit)));
  const rows = await getDb()
    .select()
    .from(mailMessages)
    .where(and(
      eq(mailMessages.mailboxId, mailboxId),
      eq(mailMessages.direction, "in"),
      isNotNull(mailMessages.inboxSeq),
      sql`${mailMessages.inboxSeq} > ${after}::bigint`,
    ))
    .orderBy(asc(mailMessages.inboxSeq))
    .limit(limit + 1);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const next = page.length > 0 ? Number(page[page.length - 1].inboxSeq) : after;
  return { messages: await inboxMessages(page), next, more };
}

async function inboxMessages(rows: MessageRow[]): Promise<InboxMessage[]> {
  if (rows.length === 0) return [];
  const atts = await getDb()
    .select()
    .from(mailAttachments)
    .where(inArray(mailAttachments.messageId, rows.map((r) => r.id)))
    .orderBy(asc(mailAttachments.createdAt), asc(mailAttachments.id));
  const byMessage = new Map<string, InboxAttachment[]>();
  for (const a of atts) {
    const list = byMessage.get(a.messageId) ?? [];
    list.push({ id: a.id, filename: a.filename, contentType: a.contentType, size: a.size, stored: !!a.storageKey, inline: !!a.contentId });
    byMessage.set(a.messageId, list);
  }
  return rows.map((r) => ({
    id: r.id,
    threadId: r.threadId,
    messageIdHeader: r.messageIdHeader,
    readyAt: (r.readyAt ?? r.createdAt).toISOString(),
    receivedAt: r.createdAt.toISOString(),
    from: { name: r.fromName, address: r.fromAddress },
    envelopeTo: r.mailboxAddress,
    to: r.toAddresses as MailAddress[],
    cc: r.ccAddresses as MailAddress[],
    subject: r.subject,
    text: r.textBody,
    // Mail from before the column: any HTML may be where the words are.
    htmlOnly: r.htmlBody !== null && ((r.textFromHtml ?? true) || r.textBody.trim() === ""),
    verdict: (r.verdict as MailVerdict | null) ?? null,
    attachments: byMessage.get(r.id) ?? [],
  }));
}

// ─── Respond ────────────────────────────────────────────────────────────────

/** Answers to one message, whoever asks: received, started, done. */
export const RESPONSES_PER_MESSAGE = 3;
/** Answers to one address in an hour, all messages together. */
export const RESPONSES_PER_RECIPIENT_HOUR = 6;
/** RFC 3834: an automatic answer, which other responders don't answer; Exchange's
 *  out-of-office replies are turned off too. */
export const RESPONSE_HEADERS: Readonly<Record<string, string>> = { "Auto-Submitted": "auto-replied", "X-Auto-Response-Suppress": "All" };

export type RespondRefusal =
  | "not_configured"
  | "not_found"
  | "not_received"
  | "not_verified"
  | "wrong_recipient"
  | "automatic"
  | "own_address"
  | "suspended"
  | "limit"
  | "message_limit"
  | "recipient_limit"
  | "key_reused"
  | "in_doubt"
  | "send_failed";

export type RespondOutcome =
  | { sent: true; repeated: boolean; messageId: string | null; threadId: string | null; to: string }
  | { sent: false; refused: RespondRefusal; reason: string; messageId?: string | null };

export interface RespondInput {
  /** The received message (its id in the inbox). */
  messageId: string;
  /** Who the caller means to answer: must be the message's verified sender. */
  to: string;
  text: string;
  /** The caller's key for this answer: the same key never sends twice. */
  key: string;
  /** The manager's signature under the text (mail-signature.ts), or none. */
  signature?: MailSignature | null;
}

/** Addresses that answer by themselves or never read: bounces, lists, no-reply (RFC 3834 section 2). */
export function automaticAddress(address: string): boolean {
  const local = normalizeAddress(address).split("@")[0].split("+")[0];
  return /^(mailer-daemon|postmaster|listserv|majordomo|bounces?|no[-_.]?reply|do[-_.]?not[-_.]?reply)$/.test(local)
    || /^owner-/.test(local)
    || /-(request|owner|bounces?)$/.test(local);
}

/** On our mail domain, or under it. */
function ownAddress(address: string, domain: string): boolean {
  const d = addressDomain(address);
  return !!domain && (d === domain || d.endsWith(`.${domain}`));
}

/** One line, no control characters, for a subject sent back. */
function oneLine(s: string, max: number): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** What a key stands for: the message, the address, the text, and who signs
 *  (only when someone does, so a key claimed before signatures still matches). */
export function fingerprint(input: Pick<RespondInput, "messageId" | "to" | "text" | "signature">): string {
  const parts = [input.messageId.toLowerCase(), normalizeAddress(input.to), input.text];
  if (input.signature) parts.push(`signed:${input.signature.kind}`);
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const refuse = (refused: RespondRefusal, reason: string, messageId?: string | null): RespondOutcome => ({ sent: false, refused, reason, ...(messageId !== undefined ? { messageId } : {}) });

type Claim = typeof mailResponses.$inferSelect;

/** What an earlier call with the same key did. */
function earlier(claim: Claim, print: string): RespondOutcome {
  if (claim.fingerprint !== print) {
    return refuse("key_reused", "This idempotency_key was used for another answer (another message, recipient or text): nothing sent. Use a new key for a new answer.");
  }
  if (claim.state === "sent") {
    // Its stored copy may have been purged since (messageId null): it went all the same.
    return { sent: true, repeated: true, messageId: claim.sentMessageId, threadId: claim.threadId, to: claim.recipient };
  }
  if (claim.state === "failed") {
    return refuse("send_failed", `Not sent: an earlier call with this key failed (${claim.error ?? "unknown error"}). It isn't tried again with the same key.`, claim.sentMessageId);
  }
  return refuse("in_doubt", "An earlier call with this key is sending, or stopped midway: the answer may have gone. It isn't sent again with this key.");
}

async function findClaim(mailboxId: string, key: string): Promise<Claim | null> {
  const [row] = await getDb()
    .select()
    .from(mailResponses)
    .where(and(eq(mailResponses.mailboxId, mailboxId), eq(mailResponses.idemKey, key)))
    .limit(1);
  return row ?? null;
}

/** Answer `input.messageId`'s verified sender, in its thread, from the server's
 *  own mailbox. Never throws for a refusal: says which and why. */
export async function respondToSender(box: ServerMailbox, input: RespondInput): Promise<RespondOutcome> {
  const db = getDb();
  const print = fingerprint(input);
  const known = await findClaim(box.id, input.key);
  if (known) return earlier(known, print);

  const { domain } = await getMailSettings();
  if (!domain) return refuse("not_configured", "The mail domain isn't configured");

  const [parent] = await db
    .select()
    .from(mailMessages)
    .where(and(eq(mailMessages.id, input.messageId), eq(mailMessages.mailboxId, box.id), readyCond()))
    .limit(1);
  if (!parent) return refuse("not_found", `No message ${input.messageId} in ${box.address}`);
  if (parent.direction !== "in") return refuse("not_received", "That message was sent from this server: only mail it received can be answered");

  // Who: the From address the manager's check proved, and nobody else.
  const v = parent.verdict as MailVerdict | null;
  if (!v) return refuse("not_verified", "Its sender isn't verified: it came before Genie checked senders itself");
  if (v.verified !== true || v.code !== "verified" || !v.from) return refuse("not_verified", `Its sender isn't verified: ${v.reason}`);
  if (v.automatic) return refuse("automatic", "It's an automatic mail: answering it could start a loop");
  const recipient = normalizeAddress(v.from);
  if (normalizeAddress(parent.fromAddress) !== recipient) return refuse("not_verified", "Its From doesn't match the address that was checked");
  if (normalizeAddress(input.to) !== recipient) {
    return refuse("wrong_recipient", `mail_respond answers only the message's verified sender, ${recipient}, not ${normalizeAddress(input.to)}`);
  }
  if (ownAddress(recipient, domain)) return refuse("own_address", `${recipient} is on this Genie's own mail domain: answering it could start a loop`);
  if (automaticAddress(recipient)) return refuse("automatic", `${recipient} is an automatic address (bounces, lists, no-reply): answering it could start a loop`);

  // The limits and the claim, one call at a time per mailbox (its row locked;
  // mail still arrives meanwhile), so concurrent calls can't all pass the counts.
  const claimed = await db.transaction(async (tx): Promise<RespondOutcome | { claimId: string | null }> => {
    const locked = await tx.execute<{ suspended: boolean }>(sql`SELECT suspended_at IS NOT NULL AS suspended FROM mail_mailboxes WHERE id = ${box.id} FOR NO KEY UPDATE`);
    const row = (locked as unknown as { suspended: boolean }[])[0];
    if (!row) return refuse("not_found", `No mailbox ${box.address}`);
    if (row.suspended) return refuse("suspended", `Sending from ${box.address} is suspended by a Genie superadmin`);

    const limits = serverSendLimits();
    // On this connection: a second one, asked for while calls waiting for the lock hold the rest, would never come.
    const usage = await serverSendUsage(box.id, tx);
    // Answers claimed but not stored yet count too.
    const pending = (await tx.execute<{ hour: number; day: number }>(sql`
      SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour, count(*)::int AS day
      FROM mail_responses
      WHERE mailbox_id = ${box.id} AND state = 'sending' AND sent_message_id IS NULL AND created_at > now() - interval '1 day'`) as unknown as { hour: number; day: number }[])[0];
    const over = overLimit(box.address, { ...usage, lastHour: usage.lastHour + Number(pending.hour), lastDay: usage.lastDay + Number(pending.day) }, limits);
    if (over) return refuse("limit", over);

    const counts = (await tx.execute<{ message: number; recipient: number }>(sql`
      SELECT count(*) FILTER (WHERE parent_id = ${parent.id})::int AS message,
             count(*) FILTER (WHERE recipient = ${recipient} AND created_at > now() - interval '1 hour')::int AS recipient
      FROM mail_responses WHERE mailbox_id = ${box.id}`) as unknown as { message: number; recipient: number }[])[0];
    if (Number(counts.message) >= RESPONSES_PER_MESSAGE) {
      return refuse("message_limit", `This message has had ${RESPONSES_PER_MESSAGE} answers already, the most it gets`);
    }
    if (Number(counts.recipient) >= RESPONSES_PER_RECIPIENT_HOUR) {
      return refuse("recipient_limit", `${recipient} has had ${RESPONSES_PER_RECIPIENT_HOUR} answers in the last hour, the most they get`);
    }

    const [claim] = await tx
      .insert(mailResponses)
      .values({ mailboxId: box.id, idemKey: input.key, fingerprint: print, parentId: parent.id, recipient, state: "sending" })
      .onConflictDoNothing({ target: [mailResponses.mailboxId, mailResponses.idemKey] })
      .returning({ id: mailResponses.id });
    return { claimId: claim?.id ?? null };
  });
  if (!("claimId" in claimed)) return claimed;
  if (claimed.claimId === null) {
    // The same key, claimed meanwhile by a concurrent call: answer as it does.
    const other = await findClaim(box.id, input.key);
    return other ? earlier(other, print) : refuse("in_doubt", "Another call with this key is sending: the answer may go. It isn't sent twice.");
  }
  const claimId = claimed.claimId;

  let sent: Awaited<ReturnType<typeof deliver>>;
  try {
    sent = await deliver(domain, box.address, box, parent, {
      to: [{ name: "", address: recipient }],
      cc: [],
      subject: replySubject(oneLine(parent.subject, 900) || "(no subject)"),
      text: input.text,
    }, null, { headers: { ...RESPONSE_HEADERS }, markParentRead: false, signature: input.signature ?? null });
  } catch (err: unknown) {
    // After SendGrid was called (deliver catches its errors): it may have gone. The claim stays "sending".
    const why = err instanceof Error ? err.message : String(err);
    console.warn(`[mail] mail_respond from ${box.address} stopped after sending began:`, why);
    return refuse("in_doubt", `Stopped after sending began (${why}): the answer may have gone. It isn't sent again with this key.`);
  }
  const m = sent.message;
  await db
    .update(mailResponses)
    .set({ state: m.status === "sent" ? "sent" : "failed", sentMessageId: m.id, threadId: m.threadId, error: m.error, updatedAt: new Date() })
    .where(eq(mailResponses.id, claimId));
  if (m.status !== "sent") return refuse("send_failed", `Not sent: ${m.error ?? "unknown error"}`, m.id);
  return { sent: true, repeated: false, messageId: m.id, threadId: m.threadId, to: recipient };
}
