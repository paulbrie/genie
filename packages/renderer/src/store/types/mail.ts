// Mail on the Genie mail domain. Wire shapes mirror
// packages/manager/src/mail/mail-service.ts and mail-setup.ts.

export type MailFolder = "inbox" | "sent" | "trash";

export interface MailAddress {
  name: string;
  address: string;
}

export interface MailboxMember {
  userId: string;
  name: string;
  email: string;
}

export interface MailboxSummary {
  /** null = the catch-all (superadmin only). */
  id: string | null;
  address: string;
  displayName: string;
  unread: number;
  /** Superadmins only. */
  members?: MailboxMember[];
  /** A server's own mailbox (genie-mail): its project and instance. */
  server?: { projectId: string; projectName: string; instanceId: string };
  /** The server's sending is suspended. */
  suspended?: boolean;
}

export interface MailThreadSummary {
  threadId: string;
  subject: string;
  participants: string[];
  snippet: string;
  latestAt: string;
  count: number;
  unread: number;
  hasAttachments: boolean;
  spam: boolean;
}

export interface MailAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  /** false → only metadata was kept (no bucket configured when it arrived). */
  stored: boolean;
}

export interface MailMessage {
  id: string;
  mailboxId: string | null;
  direction: "in" | "out";
  threadId: string;
  messageIdHeader: string | null;
  fromAddress: string;
  fromName: string;
  to: MailAddress[];
  cc: MailAddress[];
  /** Our address this copy was delivered to / sent from. */
  mailboxAddress: string;
  replyTo: string | null;
  subject: string;
  text: string;
  html: string | null;
  isRead: boolean;
  spamScore: number | null;
  authResults: { spf: string | null; dkim: string | null } | null;
  /** The manager's sender check (mail/mail-verify.ts); null on mail from before it. */
  verdict: MailVerdict | null;
  status: "received" | "sent" | "failed";
  error: string | null;
  deleted: boolean;
  createdAt: string;
  attachments: MailAttachment[];
}

/** The fields of the manager's sender verdict the panel reads. */
export interface MailVerdict {
  verified: boolean;
  code: string;
  reason: string;
  /** The From domain, when its signature proves it; null otherwise. */
  domain: string | null;
  automatic: boolean;
}

export interface MailDnsRecord {
  host: string;
  type: "MX" | "CNAME" | "TXT";
  value: string;
  mxPref?: number;
  ok: boolean;
}

export interface MailSetupStatus {
  domain: string;
  webhookUrl: string;
  sendgridKey: boolean;
  storage: boolean;
  namecheap: boolean;
  mx: string[];
  domainAuth: { id: number; valid: boolean } | null;
  inboundParse: { url: string; sendRaw: boolean; matches: boolean } | null;
  records: MailDnsRecord[];
  warnings: string[];
}

export interface MailSetupLogEntry {
  step: string;
  message?: string;
  error?: string;
  at: number;
}

export interface MailUser {
  id: string;
  name: string;
  email: string;
}

/** What the composer opens with (new / reply / reply-all / forward). */
export interface MailDraft {
  from: string;
  to: string;
  cc: string;
  subject: string;
  text: string;
  replyToMessageId: string | null;
}

/** Key for the catch-all in `selectedMailbox` (its mailbox id is null). */
export const CATCH_ALL_KEY = "__catch_all__";

export interface MailState {
  domain: string;
  mailboxes: MailboxSummary[];
  mailboxesLoaded: boolean;
  /** Mailbox id, CATCH_ALL_KEY, or null before the first load. */
  selectedMailbox: string | null;
  folder: MailFolder;
  threads: MailThreadSummary[];
  threadsLoading: boolean;
  selectedThreadId: string | null;
  messages: MailMessage[];
  threadLoading: boolean;
  /** Last request error, shown in the panel. */
  error: string | null;
  /** Open composer, or null. */
  draft: MailDraft | null;
  /** Setup view (superadmin). */
  setupOpen: boolean;
  setup: MailSetupStatus | null;
  /** Step currently running, e.g. "dns". */
  setupBusy: string | null;
  setupLog: MailSetupLogEntry[];
  users: MailUser[];
  adminError: string | null;
}
