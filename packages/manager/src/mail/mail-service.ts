// Mail on the Genie mail domain (e.g. @spiridus.sh).
//
// Railway can't run an SMTP server (no port 25), so SendGrid does the SMTP on
// both sides:
//   inbound  — MX → SendGrid Inbound Parse → POST /api/mail/inbound/<secret>
//              (mail-inbound-route.ts) → ingestInbound() here
//   outbound — sendMail() here → SendGrid Mail Send, from the domain
//              authenticated in SendGrid (mail-setup.ts)
//
// Mailboxes are addresses a superadmin creates and assigns to users. Mail to
// any other address on the domain lands in the catch-all (mailbox_id NULL),
// which only superadmins see. Superadmins can open every mailbox.

import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { mailAttachments, mailMailboxes, mailMailboxMembers, mailMessages, users } from "../db/schema.js";
import { getGlobalSetting, setGlobalSetting } from "../settings-service.js";
import type { Role } from "../auth/ws-acl.js";
import {
  addressDomain,
  buildReferences,
  extractMessageIds,
  htmlToText,
  isValidAddress,
  makeSnippet,
  normalizeAddress,
  normalizeDomain,
  normalizeSubject,
  textToHtml,
  type MailAddress,
} from "./mail-format.js";
import type { ParsedInbound } from "./mail-inbound.js";
import { deleteMailAttachment, mailAttachmentUrl, putMailAttachment } from "./mail-storage.js";

// ─── Settings ───────────────────────────────────────────────────────────────

const SETTINGS_KEY = "mail";

export interface MailSettings {
  /** The mail domain, e.g. "spiridus.sh"; "" until a superadmin sets it. */
  domain: string;
  /** Path secret of the inbound webhook URL (SendGrid Inbound Parse can't sign). */
  inboundSecret: string;
}

/** Read the settings, creating the inbound secret on first use. MAIL_DOMAIN
 *  seeds the domain until one is saved. */
export async function getMailSettings(): Promise<MailSettings> {
  const stored = (await getGlobalSetting<Partial<MailSettings>>(SETTINGS_KEY)) ?? {};
  const settings: MailSettings = {
    domain: stored.domain || normalizeDomain(process.env.MAIL_DOMAIN ?? "") || "",
    inboundSecret: stored.inboundSecret || "",
  };
  if (!settings.inboundSecret) {
    settings.inboundSecret = randomBytes(24).toString("base64url");
    await setGlobalSetting(SETTINGS_KEY, settings);
  }
  return settings;
}

export async function setMailDomain(domain: string): Promise<MailSettings> {
  const d = normalizeDomain(domain);
  if (!d) throw new Error(`"${domain}" is not a valid domain`);
  const settings = await getMailSettings();
  settings.domain = d;
  await setGlobalSetting(SETTINGS_KEY, settings);
  return settings;
}

/** New inbound secret. The old webhook URL stops working, so SendGrid's Inbound
 *  Parse URL has to be updated afterwards. */
export async function rotateInboundSecret(): Promise<MailSettings> {
  const settings = await getMailSettings();
  settings.inboundSecret = randomBytes(24).toString("base64url");
  await setGlobalSetting(SETTINGS_KEY, settings);
  return settings;
}

// ─── Access ─────────────────────────────────────────────────────────────────

export function isSuperadmin(role: Role | null): boolean {
  return role === "superadmin";
}

/** May this caller read / act on `mailboxId` (null = catch-all)? */
export async function canAccessMailbox(userId: string | null, role: Role | null, mailboxId: string | null): Promise<boolean> {
  if (isSuperadmin(role)) return true;
  if (!mailboxId || !userId) return false;
  const [row] = await getDb()
    .select({ id: mailMailboxMembers.id })
    .from(mailMailboxMembers)
    .where(and(eq(mailMailboxMembers.mailboxId, mailboxId), eq(mailMailboxMembers.userId, userId)))
    .limit(1);
  return !!row;
}

/** Users who should hear about new mail in a mailbox: its members + every superadmin. */
export async function mailboxAudience(mailboxId: string | null): Promise<string[]> {
  const db = getDb();
  const supers = await db.select({ id: users.id }).from(users).where(eq(users.role, "superadmin"));
  const ids = new Set(supers.map((u) => u.id));
  if (mailboxId) {
    const members = await db.select({ id: mailMailboxMembers.userId }).from(mailMailboxMembers).where(eq(mailMailboxMembers.mailboxId, mailboxId));
    for (const m of members) ids.add(m.id);
  }
  return [...ids];
}

function mailboxCond(mailboxId: string | null): SQL {
  return mailboxId ? eq(mailMessages.mailboxId, mailboxId) : isNull(mailMessages.mailboxId);
}

// ─── Mailboxes ──────────────────────────────────────────────────────────────

export interface MailboxMember {
  userId: string;
  name: string;
  email: string;
}

export interface MailboxSummary {
  /** null = catch-all. */
  id: string | null;
  address: string;
  displayName: string;
  unread: number;
  /** Filled for superadmins only. */
  members?: MailboxMember[];
}

/** Mailboxes the caller can open, with unread counts. Superadmins get every
 *  mailbox (with members) plus the catch-all. */
export async function listMailboxes(userId: string, role: Role | null): Promise<MailboxSummary[]> {
  const db = getDb();
  const admin = isSuperadmin(role);
  const boxes = admin
    ? await db.select().from(mailMailboxes).orderBy(asc(mailMailboxes.address))
    : await db
        .select({ id: mailMailboxes.id, address: mailMailboxes.address, displayName: mailMailboxes.displayName })
        .from(mailMailboxes)
        .innerJoin(mailMailboxMembers, eq(mailMailboxMembers.mailboxId, mailMailboxes.id))
        .where(eq(mailMailboxMembers.userId, userId))
        .orderBy(asc(mailMailboxes.address));

  const unreadRows = await db
    .select({ mailboxId: mailMessages.mailboxId, n: sql<number>`count(*)::int` })
    .from(mailMessages)
    .where(and(eq(mailMessages.direction, "in"), eq(mailMessages.isRead, false), isNull(mailMessages.deletedAt)))
    .groupBy(mailMessages.mailboxId);
  const unread = new Map(unreadRows.map((r) => [r.mailboxId ?? "", Number(r.n)]));

  let membersByBox = new Map<string, MailboxMember[]>();
  if (admin && boxes.length > 0) {
    const rows = await db
      .select({ mailboxId: mailMailboxMembers.mailboxId, userId: users.id, name: users.name, email: users.email })
      .from(mailMailboxMembers)
      .innerJoin(users, eq(users.id, mailMailboxMembers.userId))
      .where(inArray(mailMailboxMembers.mailboxId, boxes.map((b) => b.id)));
    membersByBox = rows.reduce((m, r) => {
      const list = m.get(r.mailboxId) ?? [];
      list.push({ userId: r.userId, name: r.name, email: r.email });
      return m.set(r.mailboxId, list);
    }, new Map<string, MailboxMember[]>());
  }

  const out: MailboxSummary[] = boxes.map((b) => ({
    id: b.id,
    address: b.address,
    displayName: b.displayName,
    unread: unread.get(b.id) ?? 0,
    ...(admin ? { members: membersByBox.get(b.id) ?? [] } : {}),
  }));
  if (admin) {
    const { domain } = await getMailSettings();
    out.push({ id: null, address: domain ? `*@${domain}` : "catch-all", displayName: "Catch-all", unread: unread.get("") ?? 0 });
  }
  return out;
}

async function assertUsersExist(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  const rows = await getDb().select({ id: users.id }).from(users).where(inArray(users.id, userIds));
  if (rows.length !== new Set(userIds).size) throw new Error("Unknown user in member list");
}

async function setMembers(mailboxId: string, memberIds: string[]): Promise<void> {
  const ids = [...new Set(memberIds)];
  await assertUsersExist(ids);
  const db = getDb();
  await db.delete(mailMailboxMembers).where(eq(mailMailboxMembers.mailboxId, mailboxId));
  if (ids.length > 0) await db.insert(mailMailboxMembers).values(ids.map((userId) => ({ mailboxId, userId })));
}

export async function createMailbox(input: { address: string; displayName?: string; memberIds?: string[] }, createdBy: string): Promise<string> {
  const { domain } = await getMailSettings();
  if (!domain) throw new Error("Set the mail domain first");
  let address = normalizeAddress(input.address);
  if (!address.includes("@")) address = `${address}@${domain}`;
  if (!isValidAddress(address)) throw new Error(`Invalid address: ${input.address}`);
  if (addressDomain(address) !== domain) throw new Error(`Mailboxes must be on @${domain}`);
  if (address.split("@")[0].includes("+")) throw new Error("Addresses can't contain '+' (plus-addressing is routed to the base mailbox)");
  const db = getDb();
  const [existing] = await db.select({ id: mailMailboxes.id }).from(mailMailboxes).where(eq(mailMailboxes.address, address)).limit(1);
  if (existing) throw new Error(`${address} already exists`);
  const [row] = await db
    .insert(mailMailboxes)
    .values({ address, displayName: (input.displayName ?? "").trim(), createdBy })
    .returning({ id: mailMailboxes.id });
  await setMembers(row.id, input.memberIds ?? []);
  return row.id;
}

export async function updateMailbox(id: string, patch: { displayName?: string; memberIds?: string[] }): Promise<void> {
  const db = getDb();
  const [box] = await db.select({ id: mailMailboxes.id }).from(mailMailboxes).where(eq(mailMailboxes.id, id)).limit(1);
  if (!box) throw new Error("Mailbox not found");
  if (patch.displayName !== undefined) {
    await db.update(mailMailboxes).set({ displayName: patch.displayName.trim() }).where(eq(mailMailboxes.id, id));
  }
  if (patch.memberIds) await setMembers(id, patch.memberIds);
}

/** Delete a mailbox. Its mail is kept and moves to the catch-all. */
export async function deleteMailbox(id: string): Promise<void> {
  await getDb().delete(mailMailboxes).where(eq(mailMailboxes.id, id));
}

async function findMailboxByAddress(address: string): Promise<{ id: string; address: string; displayName: string } | null> {
  const [row] = await getDb()
    .select({ id: mailMailboxes.id, address: mailMailboxes.address, displayName: mailMailboxes.displayName })
    .from(mailMailboxes)
    .where(eq(mailMailboxes.address, normalizeAddress(address)))
    .limit(1);
  return row ?? null;
}

/** "paul+news@x" → "paul@x": plus-addressing delivers to the base mailbox. */
export function baseAddress(address: string): string {
  const [local, domain] = normalizeAddress(address).split("@");
  return `${local.split("+")[0]}@${domain}`;
}

// ─── Threads ────────────────────────────────────────────────────────────────

export type MailFolder = "inbox" | "sent" | "trash";

export interface ThreadSummary {
  threadId: string;
  subject: string;
  /** Other parties, most recent first. */
  participants: string[];
  snippet: string;
  latestAt: string;
  count: number;
  unread: number;
  hasAttachments: boolean;
  spam: boolean;
}

/** Spam score at or above this (SpamAssassin's default) flags the thread. */
const SPAM_THRESHOLD = 5;
const THREAD_SCAN_LIMIT = 2000;

export async function listThreads(mailboxId: string | null, folder: MailFolder, limit = 200): Promise<ThreadSummary[]> {
  const db = getDb();
  const rows = await db
    .select({
      id: mailMessages.id,
      threadId: mailMessages.threadId,
      direction: mailMessages.direction,
      subject: mailMessages.subject,
      fromAddress: mailMessages.fromAddress,
      fromName: mailMessages.fromName,
      toAddresses: mailMessages.toAddresses,
      snippet: mailMessages.snippet,
      isRead: mailMessages.isRead,
      spamScore: mailMessages.spamScore,
      createdAt: mailMessages.createdAt,
    })
    .from(mailMessages)
    .where(and(mailboxCond(mailboxId), folder === "trash" ? isNotNull(mailMessages.deletedAt) : isNull(mailMessages.deletedAt)))
    .orderBy(desc(mailMessages.createdAt))
    .limit(THREAD_SCAN_LIMIT);

  const withAttachments = new Set<string>();
  if (rows.length > 0) {
    const att = await db
      .selectDistinct({ messageId: mailAttachments.messageId })
      .from(mailAttachments)
      .where(inArray(mailAttachments.messageId, rows.map((r) => r.id)));
    for (const a of att) withAttachments.add(a.messageId);
  }

  const threads = new Map<string, ThreadSummary & { hasIn: boolean; hasOut: boolean }>();
  /** address → display name ("" when none seen yet), shared across threads. */
  const names = new Map<string, string>();
  for (const r of rows) {
    // rows are newest first, so the first row of a thread is its latest message.
    let t = threads.get(r.threadId);
    if (!t) {
      t = {
        threadId: r.threadId,
        subject: r.subject,
        participants: [],
        snippet: r.snippet,
        latestAt: r.createdAt.toISOString(),
        count: 0,
        unread: 0,
        hasAttachments: false,
        spam: false,
        hasIn: false,
        hasOut: false,
      };
      threads.set(r.threadId, t);
    }
    t.count++;
    if (r.direction === "in") {
      t.hasIn = true;
      if (!r.isRead) t.unread++;
      if ((r.spamScore ?? 0) >= SPAM_THRESHOLD) t.spam = true;
    } else {
      t.hasOut = true;
    }
    if (withAttachments.has(r.id)) t.hasAttachments = true;
    const parties = r.direction === "in"
      ? [{ name: r.fromName, address: r.fromAddress }]
      : (r.toAddresses as MailAddress[]);
    for (const p of parties) {
      // One entry per address; a display name seen anywhere in the thread wins.
      const label = names.get(p.address);
      if (label === undefined) t.participants.push(p.address);
      if (p.name && !label) names.set(p.address, p.name);
      else if (label === undefined) names.set(p.address, "");
    }
    // The oldest message's subject names the thread (no "Re:").
    t.subject = r.subject || t.subject;
  }

  return [...threads.values()]
    .map((t) => ({ ...t, participants: t.participants.map((a) => names.get(a) || a) }))
    .filter((t) => folder === "trash" || (folder === "inbox" ? t.hasIn : t.hasOut))
    .slice(0, limit)
    .map(({ hasIn: _i, hasOut: _o, ...t }) => t);
}

export interface MailAttachmentInfo {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  stored: boolean;
}

export interface MailMessageView {
  id: string;
  mailboxId: string | null;
  direction: "in" | "out";
  threadId: string;
  messageIdHeader: string | null;
  fromAddress: string;
  fromName: string;
  to: MailAddress[];
  cc: MailAddress[];
  mailboxAddress: string;
  replyTo: string | null;
  subject: string;
  text: string;
  html: string | null;
  isRead: boolean;
  spamScore: number | null;
  authResults: { spf: string | null; dkim: string | null } | null;
  status: "received" | "sent" | "failed";
  error: string | null;
  deleted: boolean;
  createdAt: string;
  attachments: MailAttachmentInfo[];
}

type MessageRow = typeof mailMessages.$inferSelect;

function toView(m: MessageRow, attachments: MailAttachmentInfo[]): MailMessageView {
  return {
    id: m.id,
    mailboxId: m.mailboxId,
    direction: m.direction,
    threadId: m.threadId,
    messageIdHeader: m.messageIdHeader,
    fromAddress: m.fromAddress,
    fromName: m.fromName,
    to: m.toAddresses as MailAddress[],
    cc: m.ccAddresses as MailAddress[],
    mailboxAddress: m.mailboxAddress,
    replyTo: m.replyTo,
    subject: m.subject,
    text: m.textBody,
    html: m.htmlBody,
    isRead: m.isRead,
    spamScore: m.spamScore,
    authResults: m.authResults as MailMessageView["authResults"],
    status: m.status,
    error: m.error,
    deleted: m.deletedAt !== null,
    createdAt: m.createdAt.toISOString(),
    attachments,
  };
}

/** A thread's messages in one mailbox, oldest first. */
export async function getThread(mailboxId: string | null, threadId: string): Promise<MailMessageView[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(mailMessages)
    .where(and(mailboxCond(mailboxId), eq(mailMessages.threadId, threadId)))
    .orderBy(asc(mailMessages.createdAt));
  if (rows.length === 0) return [];
  const atts = await db
    .select()
    .from(mailAttachments)
    .where(inArray(mailAttachments.messageId, rows.map((r) => r.id)))
    .orderBy(asc(mailAttachments.createdAt));
  const byMsg = new Map<string, MailAttachmentInfo[]>();
  for (const a of atts) {
    const list = byMsg.get(a.messageId) ?? [];
    list.push({ id: a.id, filename: a.filename, contentType: a.contentType, size: a.size, stored: !!a.storageKey });
    byMsg.set(a.messageId, list);
  }
  return rows.map((r) => toView(r, byMsg.get(r.id) ?? []));
}

export async function markThreadRead(mailboxId: string | null, threadId: string, read: boolean): Promise<void> {
  await getDb()
    .update(mailMessages)
    .set({ isRead: read })
    .where(and(mailboxCond(mailboxId), eq(mailMessages.threadId, threadId), eq(mailMessages.direction, "in")));
}

/** Move a thread to the trash (deleted = true) or back out of it. */
export async function trashThread(mailboxId: string | null, threadId: string, deleted: boolean): Promise<void> {
  await getDb()
    .update(mailMessages)
    .set({ deletedAt: deleted ? new Date() : null })
    .where(and(mailboxCond(mailboxId), eq(mailMessages.threadId, threadId)));
}

/** Permanently delete a thread's trashed messages and their stored attachments. */
export async function purgeThread(mailboxId: string | null, threadId: string): Promise<void> {
  const db = getDb();
  const rows = await db
    .select({ id: mailMessages.id })
    .from(mailMessages)
    .where(and(mailboxCond(mailboxId), eq(mailMessages.threadId, threadId), isNotNull(mailMessages.deletedAt)));
  if (rows.length === 0) return;
  const ids = rows.map((r) => r.id);
  const atts = await db.select({ key: mailAttachments.storageKey }).from(mailAttachments).where(inArray(mailAttachments.messageId, ids));
  await db.delete(mailMessages).where(inArray(mailMessages.id, ids));
  for (const a of atts) if (a.key) await deleteMailAttachment(a.key);
}

/** The message an attachment belongs to (for the access check) and a download URL. */
export async function getAttachmentDownload(attachmentId: string): Promise<{ mailboxId: string | null; resolve: (inline: boolean) => Promise<string> } | null> {
  const [row] = await getDb()
    .select({ key: mailAttachments.storageKey, filename: mailAttachments.filename, mailboxId: mailMessages.mailboxId })
    .from(mailAttachments)
    .innerJoin(mailMessages, eq(mailMessages.id, mailAttachments.messageId))
    .where(eq(mailAttachments.id, attachmentId))
    .limit(1);
  if (!row) return null;
  return {
    mailboxId: row.mailboxId,
    resolve: async (inline) => {
      if (!row.key) throw new Error("This attachment wasn't stored (no BUCKET_* storage configured when it arrived)");
      return mailAttachmentUrl(row.key, row.filename, inline);
    },
  };
}

/** Mailbox of a message (for the access check before replying to it). */
export async function getMessageMailbox(messageId: string): Promise<{ mailboxId: string | null } | null> {
  const [row] = await getDb().select({ mailboxId: mailMessages.mailboxId }).from(mailMessages).where(eq(mailMessages.id, messageId)).limit(1);
  return row ?? null;
}

// ─── Threading ──────────────────────────────────────────────────────────────

const SUBJECT_THREAD_WINDOW_DAYS = 30;

/** Thread of an incoming/outgoing message within one mailbox: by References /
 *  In-Reply-To first, then (only for "Re:"-style subjects) by subject + the
 *  same counterpart within 30 days. null → start a new thread. */
async function resolveThread(
  mailboxId: string | null,
  msg: { inReplyTo: string | null; references: string | null; subject: string; counterpart: string },
): Promise<string | null> {
  const db = getDb();
  const ids = extractMessageIds(msg.references, msg.inReplyTo);
  if (ids.length > 0) {
    const [hit] = await db
      .select({ threadId: mailMessages.threadId })
      .from(mailMessages)
      .where(and(mailboxCond(mailboxId), inArray(mailMessages.messageIdHeader, ids)))
      .orderBy(desc(mailMessages.createdAt))
      .limit(1);
    if (hit) return hit.threadId;
  }
  const norm = normalizeSubject(msg.subject);
  const isReplyLike = norm !== "" && norm !== msg.subject.trim().replace(/\s+/g, " ").toLowerCase();
  if (!isReplyLike) return null;
  const since = new Date(Date.now() - SUBJECT_THREAD_WINDOW_DAYS * 86_400_000);
  const counterpart = JSON.stringify([{ address: msg.counterpart }]);
  const [hit] = await db
    .select({ threadId: mailMessages.threadId })
    .from(mailMessages)
    .where(and(
      mailboxCond(mailboxId),
      eq(mailMessages.threadSubject, norm),
      gt(mailMessages.createdAt, since),
      sql`(${mailMessages.fromAddress} = ${msg.counterpart} OR ${mailMessages.toAddresses} @> ${counterpart}::jsonb OR ${mailMessages.ccAddresses} @> ${counterpart}::jsonb)`,
    ))
    .orderBy(desc(mailMessages.createdAt))
    .limit(1);
  return hit?.threadId ?? null;
}

// ─── Inbound ────────────────────────────────────────────────────────────────

export interface IngestResult {
  stored: { mailboxId: string | null; messageId: string }[];
  duplicates: number;
}

/** Store one inbound message: a copy per recipient mailbox on our domain (one
 *  catch-all copy for all unknown addresses). Idempotent per Message-ID, since
 *  SendGrid retries a delivery whose POST didn't get a 2xx. */
export async function ingestInbound(parsed: ParsedInbound): Promise<IngestResult> {
  const db = getDb();
  const { domain } = await getMailSettings();
  const ours = domain ? parsed.envelopeTo.filter((a) => addressDomain(a) === domain) : parsed.envelopeTo;
  // Nothing on our domain (e.g. the MX of another domain points here) → catch-all.
  const recipients = ours.length > 0 ? ours : [parsed.envelopeTo[0] ?? parsed.to[0]?.address ?? "unknown"];

  const targets = new Map<string, { mailboxId: string | null; address: string }>();
  for (const rcpt of recipients) {
    const box = await findMailboxByAddress(baseAddress(rcpt));
    const key = box?.id ?? "";
    if (!targets.has(key)) targets.set(key, { mailboxId: box?.id ?? null, address: rcpt });
  }

  const text = parsed.text || (parsed.html ? htmlToText(parsed.html) : "");
  const result: IngestResult = { stored: [], duplicates: 0 };

  for (const { mailboxId, address } of targets.values()) {
    if (parsed.messageId) {
      const [dupe] = await db
        .select({ id: mailMessages.id })
        .from(mailMessages)
        .where(and(mailboxCond(mailboxId), eq(mailMessages.direction, "in"), eq(mailMessages.messageIdHeader, parsed.messageId)))
        .limit(1);
      if (dupe) {
        result.duplicates++;
        continue;
      }
    }
    const id = randomUUID();
    const threadId = (await resolveThread(mailboxId, {
      inReplyTo: parsed.inReplyTo,
      references: parsed.references,
      subject: parsed.subject,
      counterpart: parsed.from.address,
    })) ?? id;
    await db.insert(mailMessages).values({
      id,
      mailboxId,
      direction: "in",
      threadId,
      threadSubject: normalizeSubject(parsed.subject),
      messageIdHeader: parsed.messageId,
      inReplyTo: parsed.inReplyTo,
      referencesHeader: parsed.references,
      fromAddress: parsed.from.address,
      fromName: parsed.from.name,
      toAddresses: parsed.to,
      ccAddresses: parsed.cc,
      mailboxAddress: address,
      replyTo: parsed.replyTo,
      subject: parsed.subject,
      textBody: text,
      htmlBody: parsed.html,
      snippet: makeSnippet(text),
      spamScore: parsed.spamScore,
      authResults: parsed.auth,
      status: "received",
    });
    for (const a of parsed.attachments) {
      let storageKey: string | null = null;
      try {
        storageKey = await putMailAttachment(id, a.filename, a.contentType, a.content);
      } catch (err: unknown) {
        console.warn(`[mail] attachment upload failed (${a.filename}):`, err instanceof Error ? err.message : String(err));
      }
      await db.insert(mailAttachments).values({
        messageId: id,
        filename: a.filename,
        contentType: a.contentType,
        size: a.content.byteLength,
        contentId: a.contentId,
        storageKey,
      });
    }
    result.stored.push({ mailboxId, messageId: id });
  }
  return result;
}

// ─── Outbound ───────────────────────────────────────────────────────────────

export interface OutgoingAttachment {
  filename: string;
  contentType: string;
  /** base64 */
  content: string;
}

export interface SendMailInput {
  /** Address to send as; must be on the mail domain. */
  from: string;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  text: string;
  /** Message being replied to (threads the reply, sets In-Reply-To/References). */
  replyToMessageId?: string | null;
  attachments?: OutgoingAttachment[];
}

/** Total attachment cap per outgoing message (SendGrid's limit is 30 MB incl. encoding). */
export const MAX_OUTGOING_ATTACHMENT_BYTES = 15 * 1024 * 1024;

/** May the caller send as `address`? Superadmins: any address on the domain
 *  (e.g. replying from the catch-all). Others: their mailboxes only. */
export async function canSendAs(userId: string, role: Role | null, address: string): Promise<boolean> {
  const { domain } = await getMailSettings();
  if (!domain || addressDomain(address) !== domain) return false;
  if (isSuperadmin(role)) return true;
  const box = await findMailboxByAddress(address);
  return !!box && (await canAccessMailbox(userId, role, box.id));
}

/** Send through SendGrid and keep a copy in the sender's mailbox (catch-all
 *  when the address has none). A SendGrid failure is stored with status
 *  "failed" and returned, not thrown. */
export async function sendMail(input: SendMailInput, sentBy: { userId: string; role: Role | null }): Promise<{ mailboxId: string | null; message: MailMessageView }> {
  const { domain } = await getMailSettings();
  if (!domain) throw new Error("The mail domain isn't configured");
  const from = normalizeAddress(input.from);
  if (!(await canSendAs(sentBy.userId, sentBy.role, from))) throw new Error(`You can't send as ${from}`);
  if (input.to.length + input.cc.length === 0) throw new Error("Add at least one recipient");
  const subject = input.subject.trim() || "(no subject)";

  const attachments = (input.attachments ?? []).map((a) => ({ ...a, bytes: Buffer.from(a.content, "base64") }));
  const total = attachments.reduce((n, a) => n + a.bytes.byteLength, 0);
  if (total > MAX_OUTGOING_ATTACHMENT_BYTES) throw new Error(`Attachments exceed ${MAX_OUTGOING_ATTACHMENT_BYTES / 1024 / 1024} MB`);

  const db = getDb();
  const box = await findMailboxByAddress(from);
  const mailboxId = box?.id ?? null;

  let parent: MessageRow | null = null;
  if (input.replyToMessageId) {
    const [row] = await db.select().from(mailMessages).where(eq(mailMessages.id, input.replyToMessageId)).limit(1);
    if (!row) throw new Error("The message you're replying to no longer exists");
    if (!(await canAccessMailbox(sentBy.userId, sentBy.role, row.mailboxId))) throw new Error("Not authorized");
    parent = row;
  }

  const id = randomUUID();
  const messageIdHeader = `<${id}@${domain}>`;
  const inReplyTo = parent?.messageIdHeader ?? null;
  const references = parent ? buildReferences(parent.referencesHeader, parent.messageIdHeader) : null;
  // A reply from the parent's own mailbox continues its thread.
  const threadId = parent && parent.mailboxId === mailboxId
    ? parent.threadId
    : (await resolveThread(mailboxId, { inReplyTo, references, subject, counterpart: input.to[0]?.address ?? "" })) ?? id;

  let status: "sent" | "failed" = "sent";
  let error: string | null = null;
  const apiKey = process.env.SENDGRID_API_KEY;
  if (!apiKey) {
    status = "failed";
    error = "SENDGRID_API_KEY not configured on the manager";
  } else {
    try {
      const sgMail = (await import("@sendgrid/mail")).default;
      sgMail.setApiKey(apiKey);
      const headers: Record<string, string> = { "Message-ID": messageIdHeader };
      if (inReplyTo) headers["In-Reply-To"] = inReplyTo;
      if (references) headers.References = references;
      await sgMail.send({
        from: { email: from, name: box?.displayName || undefined },
        to: input.to.map((a) => ({ email: a.address, name: a.name || undefined })),
        cc: input.cc.length > 0 ? input.cc.map((a) => ({ email: a.address, name: a.name || undefined })) : undefined,
        subject,
        text: input.text,
        html: textToHtml(input.text),
        headers,
        attachments: attachments.length > 0
          ? attachments.map((a) => ({ filename: a.filename, type: a.contentType, content: a.content, disposition: "attachment" }))
          : undefined,
        // Personal mail: no SendGrid click/open tracking rewriting links.
        trackingSettings: { clickTracking: { enable: false, enableText: false }, openTracking: { enable: false } },
      });
    } catch (err: unknown) {
      status = "failed";
      const sgErr = err as { response?: { body?: { errors?: { message?: string }[] } }; message?: string };
      error = sgErr?.response?.body?.errors?.map((e) => e.message).filter(Boolean).join("; ")
        || (err instanceof Error ? err.message : String(err));
    }
  }

  const [row] = await db.insert(mailMessages).values({
    id,
    mailboxId,
    direction: "out",
    threadId,
    threadSubject: normalizeSubject(subject),
    messageIdHeader,
    inReplyTo,
    referencesHeader: references,
    fromAddress: from,
    fromName: box?.displayName ?? "",
    toAddresses: input.to,
    ccAddresses: input.cc,
    mailboxAddress: from,
    subject,
    textBody: input.text,
    snippet: makeSnippet(input.text),
    isRead: true,
    status,
    error,
    sentByUserId: sentBy.userId,
  }).returning();

  const infos: MailAttachmentInfo[] = [];
  for (const a of attachments) {
    let storageKey: string | null = null;
    try {
      storageKey = await putMailAttachment(id, a.filename, a.contentType, a.bytes);
    } catch (err: unknown) {
      console.warn(`[mail] attachment upload failed (${a.filename}):`, err instanceof Error ? err.message : String(err));
    }
    const [att] = await db.insert(mailAttachments).values({
      messageId: id,
      filename: a.filename,
      contentType: a.contentType,
      size: a.bytes.byteLength,
      storageKey,
    }).returning();
    infos.push({ id: att.id, filename: att.filename, contentType: att.contentType, size: att.size, stored: !!storageKey });
  }

  if (status === "sent" && parent && parent.direction === "in" && !parent.isRead) {
    await markThreadRead(parent.mailboxId, parent.threadId, true);
  }
  return { mailboxId, message: toView(row, infos) };
}
