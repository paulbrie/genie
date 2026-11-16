import { batch } from "subjecto";
import { wsRequest, wsSend } from "@/lib/ws";
import { $mail } from "../subjects/mail";
import { CATCH_ALL_KEY, type MailDraft, type MailFolder, type MailMessage } from "../types/mail";

// Wire protocol: packages/manager/src/handlers/mail-handler.ts.

/** Payload mailboxId for a selection key (the catch-all is null on the wire). */
export function mailboxIdForKey(key: string | null): string | null {
  return !key || key === CATCH_ALL_KEY ? null : key;
}

export function mailboxKey(id: string | null): string {
  return id ?? CATCH_ALL_KEY;
}

/** Mailboxes the user can open (+ unread counts). Replies `mail:mailboxes`. */
export function loadMailboxes(): void {
  wsSend("mail:mailboxes", {});
}

export function loadMailThreads(): void {
  const v = $mail.getValue();
  if (!v.selectedMailbox) return;
  v.threadsLoading = true;
  wsSend("mail:threads", { mailboxId: mailboxIdForKey(v.selectedMailbox), folder: v.folder });
}

export function selectMailbox(key: string): void {
  batch(() => {
    const v = $mail.getValue();
    v.selectedMailbox = key;
    v.threads = [];
    v.selectedThreadId = null;
    v.messages = [];
    v.error = null;
    v.setupOpen = false;
  });
  loadMailThreads();
}

export function setMailFolder(folder: MailFolder): void {
  batch(() => {
    const v = $mail.getValue();
    v.folder = folder;
    v.threads = [];
    v.selectedThreadId = null;
    v.messages = [];
  });
  loadMailThreads();
}

function requestThread(markRead: boolean): void {
  const v = $mail.getValue();
  if (!v.selectedThreadId) return;
  wsSend("mail:thread", { mailboxId: mailboxIdForKey(v.selectedMailbox), threadId: v.selectedThreadId, markRead });
}

/** Open a thread; opening marks it read. */
export function openMailThread(threadId: string): void {
  batch(() => {
    const v = $mail.getValue();
    v.selectedThreadId = threadId;
    v.messages = [];
    v.threadLoading = true;
    const t = v.threads.find((x) => x.threadId === threadId);
    if (t) t.unread = 0;
  });
  requestThread(true);
}

export function reloadMailThread(): void {
  requestThread(false);
}

export function closeMailThread(): void {
  batch(() => {
    const v = $mail.getValue();
    v.selectedThreadId = null;
    v.messages = [];
  });
}

export function setMailThreadRead(threadId: string, read: boolean): void {
  wsSend("mail:read", { mailboxId: mailboxIdForKey($mail.getValue().selectedMailbox), threadId, read });
}

/** Move to / out of the trash (server broadcasts mail:changed → lists refresh). */
export function trashMailThread(threadId: string, deleted = true): void {
  const v = $mail.getValue();
  wsSend("mail:trash", { mailboxId: mailboxIdForKey(v.selectedMailbox), threadId, deleted });
  if (v.selectedThreadId === threadId) closeMailThread();
}

export function purgeMailThread(threadId: string): void {
  const v = $mail.getValue();
  wsSend("mail:purge", { mailboxId: mailboxIdForKey(v.selectedMailbox), threadId });
  if (v.selectedThreadId === threadId) closeMailThread();
}

export function dismissMailError(): void {
  $mail.getValue().error = null;
}

// ─── Composer ───────────────────────────────────────────────────────────────

function formatAddress(a: { name: string; address: string }): string {
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

function quote(m: MailMessage): string {
  const who = m.fromName ? `${m.fromName} <${m.fromAddress}>` : m.fromAddress;
  const when = new Date(m.createdAt).toLocaleString();
  const body = m.text.split("\n").map((l) => `> ${l}`).join("\n");
  return `\n\nOn ${when}, ${who} wrote:\n${body}`;
}

/** Address to send new mail from: the selected mailbox, else the first one. */
function defaultFrom(): string {
  const v = $mail.getValue();
  const selected = v.mailboxes.find((b) => mailboxKey(b.id) === v.selectedMailbox && b.id);
  return selected?.address ?? v.mailboxes.find((b) => b.id)?.address ?? "";
}

export type ComposeKind = "new" | "reply" | "replyAll" | "forward";

export function startMailCompose(kind: ComposeKind, message?: MailMessage): void {
  let draft: MailDraft;
  if (kind === "new" || !message) {
    draft = { from: defaultFrom(), to: "", cc: "", subject: "", text: "", replyToMessageId: null };
  } else {
    const ours = message.mailboxAddress.toLowerCase();
    const subject = message.subject.trim();
    if (kind === "forward") {
      const header = [
        "---------- Forwarded message ---------",
        `From: ${message.fromName ? `${message.fromName} <${message.fromAddress}>` : message.fromAddress}`,
        `Date: ${new Date(message.createdAt).toLocaleString()}`,
        `Subject: ${subject}`,
        `To: ${message.to.map(formatAddress).join(", ")}`,
      ].join("\n");
      draft = {
        from: ours,
        to: "",
        cc: "",
        subject: /^fwd?\s*:/i.test(subject) ? subject : `Fwd: ${subject}`,
        text: `\n\n${header}\n\n${message.text}`,
        replyToMessageId: null,
      };
    } else {
      const primary = message.direction === "in"
        ? [message.replyTo || message.fromAddress]
        : message.to.map((a) => a.address);
      const others = kind === "replyAll"
        ? [...message.to, ...message.cc].map((a) => a.address).filter((a) => a.toLowerCase() !== ours && !primary.includes(a))
        : [];
      draft = {
        from: ours,
        to: primary.join(", "),
        cc: [...new Set(others)].join(", "),
        subject: /^re\s*:/i.test(subject) ? subject : `Re: ${subject}`,
        text: quote(message),
        replyToMessageId: message.id,
      };
    }
  }
  $mail.getValue().draft = draft;
}

export function updateMailDraft(patch: Partial<MailDraft>): void {
  const d = $mail.getValue().draft;
  if (d) Object.assign(d, patch);
}

export function closeMailCompose(): void {
  $mail.getValue().draft = null;
}

export interface OutgoingFile {
  filename: string;
  contentType: string;
  /** base64 */
  content: string;
}

/** Send the open draft. Resolves to an error message, or null on success
 *  (the composer closes). */
export async function sendMailDraft(attachments: OutgoingFile[]): Promise<string | null> {
  const draft = $mail.getValue().draft;
  if (!draft) return "Nothing to send";
  try {
    const res = await wsRequest<{ error?: string; message?: MailMessage }>(
      "mail:send",
      { ...draft, attachments },
      60_000,
    );
    if (res.error) return res.error;
    if (res.message?.status === "failed") {
      // Stored as failed in Sent; keep the draft open so it can be retried.
      return `SendGrid refused the message: ${res.message.error ?? "unknown error"}`;
    }
    closeMailCompose();
    return null;
  } catch {
    return "Sending timed out — check Sent before retrying.";
  }
}

/** Short-lived signed URL for an attachment. */
export async function getMailAttachmentUrl(attachmentId: string, inline: boolean): Promise<string> {
  const res = await wsRequest<{ url?: string; message?: string }>("mail:attachment", { attachmentId, inline });
  if (!res.url) throw new Error(res.message ?? "Attachment unavailable");
  return res.url;
}

// ─── Setup / mailbox admin (superadmin) ─────────────────────────────────────

export function openMailSetup(open: boolean): void {
  batch(() => {
    const v = $mail.getValue();
    v.setupOpen = open;
    v.adminError = null;
  });
  if (open) {
    loadMailSetup();
    wsSend("mail:admin:users", {});
  }
}

export function loadMailSetup(): void {
  wsSend("mail:admin:setup", {});
}

export function saveMailDomain(domain: string): void {
  $mail.getValue().adminError = null;
  wsSend("mail:admin:domain", { domain });
}

export type MailSetupStep = "domain-auth" | "dns" | "validate" | "inbound-parse";

export function runMailSetupStep(step: MailSetupStep): void {
  batch(() => {
    const v = $mail.getValue();
    v.setupBusy = step;
    v.adminError = null;
  });
  wsSend("mail:admin:step", { step });
}

export function rotateMailInboundSecret(): void {
  wsSend("mail:admin:rotate-secret", {});
}

export function createMailMailbox(input: { address: string; displayName: string; memberIds: string[] }): void {
  $mail.getValue().adminError = null;
  wsSend("mail:admin:mailbox:create", input);
}

export function updateMailMailbox(id: string, patch: { displayName?: string; memberIds?: string[]; address?: string }): void {
  $mail.getValue().adminError = null;
  wsSend("mail:admin:mailbox:update", { id, ...patch });
}

export function deleteMailMailbox(id: string): void {
  wsSend("mail:admin:mailbox:delete", { id });
}

/** A server's mailbox: stop (or allow again) its agents sending from it. */
export function suspendMailMailbox(id: string, suspended: boolean): void {
  $mail.getValue().adminError = null;
  wsSend("mail:admin:mailbox:suspend", { id, suspended });
}
