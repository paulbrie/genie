"use client";

import { useEffect } from "react";
import { useSubject } from "subjecto/react";
import { AlertTriangle, ArchiveRestore, Forward, Inbox, Mail, MailOpen, Paperclip, PenSquare, Reply, ReplyAll, Send, Settings2, ShieldAlert, Trash2, X } from "lucide-react";
import { useDeepSubjectAll } from "@/lib/hooks";
import { $auth, $mail } from "@/store/subjects";
import {
  closeMailThread,
  dismissMailError,
  getMailAttachmentUrl,
  loadMailboxes,
  mailboxKey,
  openMailSetup,
  openMailThread,
  purgeMailThread,
  selectMailbox,
  setMailFolder,
  setMailThreadRead,
  startMailCompose,
  trashMailThread,
} from "@/store/actions";
import type { MailAttachment, MailFolder, MailMessage } from "@/store/types";
import { cn } from "@/lib/utils";
import { ViewHeader } from "@/components/ui/view-header";
import { Button } from "@/components/ui/button";
import { MailCompose } from "./mail-compose";
import { MailMessageBody } from "./mail-message-body";
import { MailSetup } from "./mail-setup";

const FOLDERS: { key: MailFolder; label: string; icon: typeof Inbox }[] = [
  { key: "inbox", label: "Inbox", icon: Inbox },
  { key: "sent", label: "Sent", icon: Send },
  { key: "trash", label: "Trash", icon: Trash2 },
];

function shortDate(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString([], { month: "short", day: "numeric" });
  return d.toLocaleDateString();
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function AttachmentChip({ a }: { a: MailAttachment }) {
  async function open() {
    // Open the tab inside the click so popup blockers allow it, then point it at the signed URL.
    const win = window.open("", "_blank");
    try {
      const url = await getMailAttachmentUrl(a.id, true);
      if (win) win.location.href = url;
      else window.location.href = url;
    } catch (err) {
      win?.close();
      window.alert(err instanceof Error ? err.message : String(err));
    }
  }
  return (
    <button
      onClick={() => void open()}
      disabled={!a.stored}
      title={a.stored ? `Open ${a.filename}` : "Not stored: attachment storage (BUCKET_*) wasn't configured when this arrived"}
      className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded bg-surface0 text-subtext0 border border-surface1 hover:text-text cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Paperclip size={12} /> {a.filename} <span className="text-overlay0">{formatSize(a.size)}</span>
    </button>
  );
}

function MessageCard({ m, last }: { m: MailMessage; last: boolean }) {
  const who = m.direction === "in" ? (m.fromName ? `${m.fromName} <${m.fromAddress}>` : m.fromAddress) : `${m.fromName || "Me"} <${m.fromAddress}>`;
  const recipients = [...m.to, ...m.cc].map((a) => a.name || a.address).join(", ");
  // The manager's sender check warns when the From address isn't proven; mail from before it has SendGrid's summary only.
  const unproven = m.direction === "in" && (m.verdict
    ? (m.verdict.domain ? null : m.verdict.reason)
    : m.authResults && m.authResults.spf && !/pass/i.test(m.authResults.spf) && !/pass/i.test(m.authResults.dkim ?? "") ? `SPF ${m.authResults.spf}` : null);
  return (
    <div className="rounded-lg border border-surface0 bg-mantle p-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <div className="text-md text-text font-semibold truncate">{who}</div>
          <div className="text-xs text-overlay0 truncate">to {recipients || m.mailboxAddress}</div>
        </div>
        <div className="text-xs text-overlay0 shrink-0">{new Date(m.createdAt).toLocaleString()}</div>
      </div>
      {m.status === "failed" && (
        <div className="flex items-center gap-1.5 text-md text-red mb-2"><AlertTriangle size={14} /> Not sent: {m.error}</div>
      )}
      {(m.spamScore ?? 0) >= 5 && (
        <div className="flex items-center gap-1.5 text-md text-yellow mb-2"><ShieldAlert size={14} /> Likely spam (score {m.spamScore?.toFixed(1)})</div>
      )}
      {unproven && (
        <div className="flex items-center gap-1.5 text-xs text-yellow mb-2"><ShieldAlert size={13} /> Sender not verified ({unproven}) — be careful with links.</div>
      )}
      <MailMessageBody html={m.html} text={m.text} />
      {m.attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-3">
          {m.attachments.map((a) => <AttachmentChip key={a.id} a={a} />)}
        </div>
      )}
      {last && !m.deleted && (
        <div className="flex gap-2 mt-4">
          <Button size="sm" onClick={() => startMailCompose("reply", m)}><Reply size={13} className="mr-1" /> Reply</Button>
          {m.to.length + m.cc.length > 1 && (
            <Button size="sm" onClick={() => startMailCompose("replyAll", m)}><ReplyAll size={13} className="mr-1" /> Reply all</Button>
          )}
          <Button size="sm" onClick={() => startMailCompose("forward", m)}><Forward size={13} className="mr-1" /> Forward</Button>
        </div>
      )}
    </div>
  );
}

function ThreadView() {
  const mail = useDeepSubjectAll($mail);
  const { messages, selectedThreadId, threadLoading, folder } = mail;
  if (!selectedThreadId) {
    return <div className="flex-1 flex items-center justify-center text-md text-overlay0">Select a conversation</div>;
  }
  const subject = messages[0]?.subject || "(no subject)";
  return (
    <div className="flex-1 flex flex-col min-w-0">
      <div className="flex items-center gap-2 px-4 h-11 border-b border-surface0 shrink-0">
        <span className="text-md font-semibold text-text truncate flex-1">{subject}</span>
        {folder === "trash" ? (
          <>
            <Button size="sm" variant="ghost" title="Restore" onClick={() => trashMailThread(selectedThreadId, false)}><ArchiveRestore size={14} /></Button>
            <Button size="sm" variant="ghost" title="Delete forever" onClick={() => { if (window.confirm("Delete this conversation forever?")) purgeMailThread(selectedThreadId); }}><Trash2 size={14} className="text-red" /></Button>
          </>
        ) : (
          <>
            <Button size="sm" variant="ghost" title="Mark unread" onClick={() => { setMailThreadRead(selectedThreadId, false); closeMailThread(); }}><Mail size={14} /></Button>
            <Button size="sm" variant="ghost" title="Move to trash" onClick={() => trashMailThread(selectedThreadId)}><Trash2 size={14} /></Button>
          </>
        )}
        <Button size="sm" variant="ghost" title="Close" onClick={closeMailThread}><X size={14} /></Button>
      </div>
      <div className="flex-1 overflow-auto p-4 flex flex-col gap-3">
        {threadLoading && messages.length === 0 && <div className="text-md text-overlay0">Loading…</div>}
        {messages.map((m, i) => <MessageCard key={m.id} m={m} last={i === messages.length - 1} />)}
      </div>
    </div>
  );
}

export function MailPanel() {
  const mail = useDeepSubjectAll($mail);
  const [auth] = useSubject($auth);
  const isSuperadmin = auth.user?.role === "superadmin";
  const { mailboxes, mailboxesLoaded, selectedMailbox, folder, threads, threadsLoading, selectedThreadId, error, setupOpen, domain } = mail;

  useEffect(() => {
    if (auth.user?.id) loadMailboxes();
  }, [auth.user?.id]);

  // First visit: open the first mailbox (or the setup when nothing is configured yet).
  useEffect(() => {
    if (!mailboxesLoaded || selectedMailbox || setupOpen) return;
    const first = mailboxes.find((b) => b.id) ?? mailboxes[0];
    if (isSuperadmin && (!domain || !mailboxes.some((b) => b.id))) openMailSetup(true);
    else if (first) selectMailbox(mailboxKey(first.id));
  }, [mailboxesLoaded, selectedMailbox, setupOpen, mailboxes, isSuperadmin, domain]);

  const canCompose = mailboxes.some((b) => b.id) || isSuperadmin;

  return (
    <div className="relative flex-1 flex flex-col h-full min-h-0 px-5">
      <ViewHeader
        title="Mail"
        subtitle={domain ? `@${domain}` : undefined}
        actions={
          <>
            {canCompose && domain && (
              <Button variant="primary" size="sm" onClick={() => startMailCompose("new")}><PenSquare size={13} className="mr-1" /> Compose</Button>
            )}
            {isSuperadmin && (
              <Button variant={setupOpen ? "active" : "default"} size="sm" onClick={() => openMailSetup(!setupOpen)}><Settings2 size={13} className="mr-1" /> Setup</Button>
            )}
          </>
        }
      />
      {error && (
        <div className="flex items-center gap-2 text-md text-red py-2">
          <AlertTriangle size={14} /> {error}
          <button className="ml-auto text-overlay0 hover:text-text bg-transparent border-none cursor-pointer" onClick={dismissMailError} aria-label="Dismiss"><X size={14} /></button>
        </div>
      )}
      <div className="flex-1 flex min-h-0 -mx-5">
        <aside className="w-56 shrink-0 border-r border-surface0 overflow-auto py-2">
          {mailboxesLoaded && mailboxes.length === 0 && (
            <div className="px-4 py-2 text-md text-overlay0">You have no mailbox yet. A superadmin can create one for you.</div>
          )}
          {mailboxes.map((b) => {
            const key = mailboxKey(b.id);
            const active = !setupOpen && key === selectedMailbox;
            return (
              <div key={key}>
                <button
                  onClick={() => selectMailbox(key)}
                  className={cn(
                    "w-full flex items-center gap-2 px-4 py-1.5 text-left border-none cursor-pointer text-md",
                    active ? "bg-background text-text" : "bg-transparent text-subtext0 hover:bg-background",
                  )}
                  title={b.address}
                >
                  {b.id ? <MailOpen size={14} className="shrink-0 text-overlay0" /> : <Inbox size={14} className="shrink-0 text-overlay0" />}
                  <span className="truncate flex-1">{b.id ? b.address : "Catch-all"}</span>
                  {b.unread > 0 && <span className="text-[11px] text-background bg-mauve px-1.5 rounded-full tabular-nums">{b.unread}</span>}
                </button>
                {active && (
                  <div className="pl-8 pb-1">
                    {FOLDERS.map(({ key: f, label, icon: Icon }) => (
                      <button
                        key={f}
                        onClick={() => setMailFolder(f)}
                        className={cn(
                          "w-full flex items-center gap-2 px-2 py-1 text-left border-none cursor-pointer text-md rounded",
                          folder === f ? "text-text bg-surface0" : "text-overlay0 bg-transparent hover:text-subtext0",
                        )}
                      >
                        <Icon size={13} /> {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </aside>

        {setupOpen && isSuperadmin ? (
          <MailSetup />
        ) : (
          <>
            <section className="w-80 shrink-0 border-r border-surface0 overflow-auto">
              {threadsLoading && threads.length === 0 && <div className="p-4 text-md text-overlay0">Loading…</div>}
              {!threadsLoading && selectedMailbox && threads.length === 0 && (
                <div className="p-4 text-md text-overlay0">No conversations in {folder}.</div>
              )}
              {threads.map((t) => (
                <button
                  key={t.threadId}
                  onClick={() => openMailThread(t.threadId)}
                  className={cn(
                    "w-full text-left px-4 py-2.5 border-0 border-b border-surface0 cursor-pointer block",
                    t.threadId === selectedThreadId ? "bg-background" : "bg-transparent hover:bg-background",
                  )}
                >
                  <div className="flex items-center gap-2">
                    {t.unread > 0 && <span className="w-2 h-2 rounded-full bg-mauve shrink-0" />}
                    <span className={cn("truncate flex-1 text-md", t.unread > 0 ? "text-text font-semibold" : "text-subtext0")}>
                      {t.participants.join(", ") || "(unknown)"}
                    </span>
                    {t.count > 1 && <span className="text-xs text-overlay0">{t.count}</span>}
                    <span className="text-xs text-overlay0 shrink-0">{shortDate(t.latestAt)}</span>
                  </div>
                  <div className={cn("truncate text-md", t.unread > 0 ? "text-text" : "text-subtext0")}>
                    {t.spam && <ShieldAlert size={12} className="inline text-yellow mr-1 -mt-0.5" />}
                    {t.hasAttachments && <Paperclip size={12} className="inline text-overlay0 mr-1 -mt-0.5" />}
                    {t.subject || "(no subject)"}
                  </div>
                  <div className="truncate text-xs text-overlay0">{t.snippet}</div>
                </button>
              ))}
            </section>
            <ThreadView />
          </>
        )}
      </div>
      <MailCompose />
    </div>
  );
}
