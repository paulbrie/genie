"use client";

import { useRef, useState } from "react";
import { Paperclip, Send, X } from "lucide-react";
import { useDeepSubjectAll } from "@/lib/hooks";
import { $auth, $mail } from "@/store/subjects";
import { closeMailCompose, sendMailDraft, updateMailDraft, type OutgoingFile } from "@/store/actions";
import { useSubject } from "subjecto/react";
import { Button } from "@/components/ui/button";

const inputClass =
  "w-full px-2.5 py-1.5 rounded bg-crust border border-surface0 text-text text-md outline-none focus:border-mauve";

/** Mirrors MAX_OUTGOING_ATTACHMENT_BYTES on the manager. */
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function MailCompose() {
  const mail = useDeepSubjectAll($mail);
  const [auth] = useSubject($auth);
  const draft = mail.draft;
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  if (!draft) return null;

  const isSuperadmin = auth.user?.role === "superadmin";
  // Send-as choices: the user's mailboxes, plus the draft's own address when a
  // superadmin replies from the catch-all.
  const fromOptions = [...new Set([
    ...mail.mailboxes.filter((b) => b.id).map((b) => b.address),
    ...(draft.from ? [draft.from] : []),
  ])];
  const totalSize = files.reduce((n, f) => n + f.size, 0);

  async function send() {
    if (!draft) return;
    if (totalSize > MAX_ATTACHMENT_BYTES) {
      setError(`Attachments exceed ${formatSize(MAX_ATTACHMENT_BYTES)}`);
      return;
    }
    setSending(true);
    setError(null);
    try {
      const attachments: OutgoingFile[] = await Promise.all(files.map(async (f) => ({
        filename: f.name,
        contentType: f.type || "application/octet-stream",
        content: await readAsBase64(f),
      })));
      const err = await sendMailDraft(attachments);
      if (err) setError(err);
      else setFiles([]);
    } finally {
      setSending(false);
    }
  }

  function close() {
    if ((draft?.text.trim() || files.length > 0) && !window.confirm("Discard this draft?")) return;
    setFiles([]);
    setError(null);
    closeMailCompose();
  }

  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/40" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="w-[min(760px,92%)] max-h-[92%] flex flex-col bg-mantle border border-surface1 rounded-lg shadow-xl">
        <div className="flex items-center justify-between px-4 h-11 border-b border-surface0 shrink-0">
          <span className="text-md font-semibold text-text">{draft.replyToMessageId ? "Reply" : "New message"}</span>
          <button onClick={close} className="text-overlay0 hover:text-text bg-transparent border-none cursor-pointer" aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="flex flex-col gap-2 p-4 overflow-auto">
          <label className="flex items-center gap-2 text-md text-overlay0">
            <span className="w-14 shrink-0">From</span>
            {isSuperadmin ? (
              <>
                <input className={inputClass} list="mail-from-options" value={draft.from} onChange={(e) => updateMailDraft({ from: e.target.value })} />
                <datalist id="mail-from-options">
                  {fromOptions.map((a) => <option key={a} value={a} />)}
                </datalist>
              </>
            ) : (
              <select className={inputClass} value={draft.from} onChange={(e) => updateMailDraft({ from: e.target.value })}>
                {fromOptions.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            )}
          </label>
          <label className="flex items-center gap-2 text-md text-overlay0">
            <span className="w-14 shrink-0">To</span>
            <input className={inputClass} value={draft.to} placeholder="name@example.com, …" onChange={(e) => updateMailDraft({ to: e.target.value })} autoFocus={!draft.to} />
          </label>
          <label className="flex items-center gap-2 text-md text-overlay0">
            <span className="w-14 shrink-0">Cc</span>
            <input className={inputClass} value={draft.cc} onChange={(e) => updateMailDraft({ cc: e.target.value })} />
          </label>
          <label className="flex items-center gap-2 text-md text-overlay0">
            <span className="w-14 shrink-0">Subject</span>
            <input className={inputClass} value={draft.subject} onChange={(e) => updateMailDraft({ subject: e.target.value })} />
          </label>
          <textarea
            className={`${inputClass} min-h-[260px] font-sans resize-y`}
            value={draft.text}
            autoFocus={!!draft.to}
            onChange={(e) => updateMailDraft({ text: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send(); }}
          />
          {files.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {files.map((f, i) => (
                <span key={`${f.name}-${i}`} className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded bg-surface0 text-subtext0">
                  {f.name} · {formatSize(f.size)}
                  <button className="text-overlay0 hover:text-red bg-transparent border-none cursor-pointer p-0" onClick={() => setFiles(files.filter((_, j) => j !== i))} aria-label={`Remove ${f.name}`}>
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {error && <div className="text-md text-red">{error}</div>}
        </div>
        <div className="flex items-center gap-2 px-4 py-3 border-t border-surface0 shrink-0">
          <Button variant="primary" onClick={() => void send()} disabled={sending || !draft.from || !(draft.to.trim() || draft.cc.trim())}>
            <Send size={14} className="mr-1.5" />
            {sending ? "Sending…" : "Send"}
          </Button>
          <Button variant="ghost" onClick={() => fileInput.current?.click()} title="Attach files">
            <Paperclip size={14} className="mr-1" /> Attach
          </Button>
          <input
            ref={fileInput}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              setFiles([...files, ...Array.from(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
          <span className="ml-auto text-xs text-overlay0">⌘/Ctrl+Enter to send</span>
        </div>
      </div>
    </div>
  );
}
