"use client";

import { useEffect, useState } from "react";
import { Check, Copy, Pencil, RefreshCw, Server, Trash2, X } from "lucide-react";
import { useDeepSubjectAll } from "@/lib/hooks";
import { $mail } from "@/store/subjects";
import {
  createMailMailbox,
  deleteMailMailbox,
  loadMailSetup,
  rotateMailInboundSecret,
  runMailSetupStep,
  saveMailDomain,
  suspendMailMailbox,
  updateMailMailbox,
  type MailSetupStep,
} from "@/store/actions";
import type { MailboxSummary, MailUser } from "@/store/types";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

const inputClass =
  "px-2.5 py-1.5 rounded bg-crust border border-surface0 text-text text-md outline-none focus:border-mauve";

function Pill({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border", ok ? "border-green text-green" : "border-surface1 text-overlay0")}>
      {ok ? <Check size={11} /> : <X size={11} />} {label}
    </span>
  );
}

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 py-3 border-b border-surface0 last:border-b-0">
      <span className={cn("w-6 h-6 shrink-0 rounded-full flex items-center justify-center text-xs font-semibold", done ? "bg-green text-background" : "bg-surface0 text-subtext0")}>
        {done ? <Check size={13} /> : n}
      </span>
      <div className="flex-1 min-w-0">
        <div className="text-md font-semibold text-text mb-1">{title}</div>
        {children}
      </div>
    </div>
  );
}

function MemberPicker({ users, value, onChange }: { users: MailUser[]; value: string[]; onChange: (ids: string[]) => void }) {
  const [pick, setPick] = useState("");
  const chosen = users.filter((u) => value.includes(u.id));
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {chosen.map((u) => (
        <span key={u.id} className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded bg-surface0 text-subtext0" title={u.email}>
          {u.name}
          <button className="text-overlay0 hover:text-red bg-transparent border-none cursor-pointer p-0" onClick={() => onChange(value.filter((id) => id !== u.id))} aria-label={`Remove ${u.name}`}>
            <X size={11} />
          </button>
        </span>
      ))}
      <select
        className={cn(inputClass, "py-0.5 text-xs")}
        value={pick}
        onChange={(e) => {
          if (e.target.value) onChange([...value, e.target.value]);
          setPick("");
        }}
      >
        <option value="">+ member…</option>
        {users.filter((u) => !value.includes(u.id)).map((u) => (
          <option key={u.id} value={u.id}>{u.name} ({u.email})</option>
        ))}
      </select>
    </div>
  );
}

/** A mailbox's address, renamed in place: the pencil (or a double-click) edits
 *  the name before the @, Enter keeps it (once confirmed), Escape leaves it. */
function MailboxAddress({ box, domain }: { box: MailboxSummary; domain: string }) {
  const local = box.address.split("@")[0];
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(local);

  function start() {
    setValue(local);
    setEditing(true);
  }

  function save() {
    setEditing(false);
    const next = value.trim().toLowerCase().replace(new RegExp(`@${domain.replace(/\./g, "\\.")}$`), "");
    if (!box.id || !next || next === local) return;
    const address = `${next}@${domain}`;
    const old = box.server ? `Its agents send from ${address} from now on; mail` : "Mail";
    if (window.confirm(`Rename ${box.address} to ${address}?\n\n${old} to ${box.address} goes to the catch-all from now on, unless another mailbox takes that name.`)) {
      updateMailMailbox(box.id, { address: next });
    }
  }

  if (editing) {
    return (
      <div className="flex items-center">
        <input
          autoFocus
          className={cn(inputClass, "w-36 py-0.5 rounded-r-none")}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            else if (e.key === "Escape") setEditing(false);
          }}
          onBlur={() => setEditing(false)}
        />
        <span className="px-2 py-0.5 text-md text-overlay0 bg-surface0 border border-l-0 border-surface0 rounded-r">@{domain}</span>
      </div>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5" onDoubleClick={start}>
      {box.address}
      <button className="text-overlay0 hover:text-text bg-transparent border-none cursor-pointer p-0" title="Rename" onClick={start}>
        <Pencil size={12} />
      </button>
    </span>
  );
}

function MailboxRow({ box, users, domain }: { box: MailboxSummary; users: MailUser[]; domain: string }) {
  const [name, setName] = useState(box.displayName);
  useEffect(() => setName(box.displayName), [box.displayName]);
  const memberIds = (box.members ?? []).map((m) => m.userId);
  return (
    <tr className="border-b border-surface0 align-top">
      <td className="py-2 pr-3 text-md text-text whitespace-nowrap">
        <MailboxAddress box={box} domain={domain} />
        {box.server && (
          <div className="flex items-center gap-1 text-xs text-overlay0 mt-0.5" title="This server's own mailbox: its agents read and send mail through genie-mail">
            <Server size={11} /> server of {box.server.projectName || "a deleted project"}
            {box.suspended && <span className="text-red"> · sending suspended</span>}
          </div>
        )}
      </td>
      <td className="py-2 pr-3">
        <input
          className={cn(inputClass, "w-44 py-0.5")}
          value={name}
          placeholder="Display name"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => { if (name !== box.displayName && box.id) updateMailMailbox(box.id, { displayName: name }); }}
        />
      </td>
      <td className="py-2 pr-3">
        <MemberPicker users={users} value={memberIds} onChange={(ids) => box.id && updateMailMailbox(box.id, { memberIds: ids })} />
      </td>
      <td className="py-2 text-right whitespace-nowrap">
        {box.server && box.id && (
          <Button
            variant="ghost"
            size="sm"
            className="mr-2"
            title={box.suspended ? "Let the server's agents send from this address again" : "Stop the server's agents sending from this address (mail still arrives)"}
            onClick={() => box.id && suspendMailMailbox(box.id, !box.suspended)}
          >
            {box.suspended ? "Resume sending" : "Suspend sending"}
          </Button>
        )}
        <button
          className="text-overlay0 hover:text-red bg-transparent border-none cursor-pointer"
          title="Delete mailbox (its mail moves to the catch-all)"
          onClick={() => {
            if (box.id && window.confirm(`Delete ${box.address}? Its mail moves to the catch-all; new mail to it lands there too.`)) deleteMailMailbox(box.id);
          }}
        >
          <Trash2 size={14} />
        </button>
      </td>
    </tr>
  );
}

/** Superadmin: wire the domain to SendGrid + Namecheap, manage mailboxes. */
export function MailSetup() {
  const mail = useDeepSubjectAll($mail);
  const { setup, setupBusy, setupLog, users, adminError, mailboxes } = mail;
  const [domain, setDomain] = useState(setup?.domain ?? "");
  const [copied, setCopied] = useState(false);
  const [newAddress, setNewAddress] = useState("");
  const [newName, setNewName] = useState("");
  const [newMembers, setNewMembers] = useState<string[]>([]);
  useEffect(() => { if (setup?.domain) setDomain(setup.domain); }, [setup?.domain]);

  const run = (step: MailSetupStep) => runMailSetupStep(step);
  const busy = (step: MailSetupStep) => setupBusy === step;
  const records = setup?.records ?? [];
  const mxOk = records.some((r) => r.type === "MX" && r.ok);
  const dnsOk = records.length > 0 && records.every((r) => r.ok);
  const realBoxes = mailboxes.filter((b) => b.id);

  function copyWebhook() {
    if (!setup) return;
    void navigator.clipboard.writeText(setup.webhookUrl);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  function addMailbox() {
    if (!newAddress.trim()) return;
    createMailMailbox({ address: newAddress.trim(), displayName: newName.trim(), memberIds: newMembers });
    setNewAddress("");
    setNewName("");
    setNewMembers([]);
  }

  return (
    <div className="flex-1 overflow-auto p-5">
      <div className="max-w-4xl flex flex-col gap-6">
        {adminError && <div className="text-md text-red">{adminError}</div>}

        <section>
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-lg font-semibold text-text m-0">Domain</h3>
            <Button variant="ghost" size="sm" onClick={loadMailSetup} title="Re-check"><RefreshCw size={13} className="mr-1" /> Re-check</Button>
          </div>
          <div className="flex items-center gap-2">
            <input className={cn(inputClass, "w-64")} value={domain} placeholder="spiridus.sh" onChange={(e) => setDomain(e.target.value)} />
            <Button onClick={() => saveMailDomain(domain)} disabled={!domain.trim() || domain.trim() === setup?.domain}>Save</Button>
          </div>
          {setup && (
            <div className="flex flex-wrap gap-1.5 mt-2">
              <Pill ok={setup.sendgridKey} label="SENDGRID_API_KEY" />
              <Pill ok={setup.namecheap} label="Namecheap API" />
              <Pill ok={setup.storage} label="Attachment storage (BUCKET_*)" />
              <Pill ok={mxOk} label={`MX ${setup.mx.length ? `→ ${setup.mx.join(", ")}` : "none"}`} />
            </div>
          )}
          {setup?.warnings.map((w) => <div key={w} className="text-xs text-yellow mt-1.5">{w}</div>)}
        </section>

        {setup?.domain && (
          <section>
            <h3 className="text-lg font-semibold text-text m-0 mb-1">Wiring</h3>
            <p className="text-md text-overlay0 mt-0 mb-2">
              SendGrid receives mail for @{setup.domain} (MX) and posts it to Genie; Genie sends through SendGrid, signed for the domain.
            </p>
            <Step n={1} title="Authenticate the domain in SendGrid" done={!!setup.domainAuth}>
              <p className="text-md text-overlay0 m-0 mb-1.5">Creates the DKIM / return-path records SendGrid signs your mail with.</p>
              <Button size="sm" onClick={() => run("domain-auth")} disabled={!!setupBusy}>{busy("domain-auth") ? "Working…" : setup.domainAuth ? "Re-run" : "Create"}</Button>
            </Step>
            <Step n={2} title="DNS records at Namecheap" done={dnsOk}>
              <table className="w-full text-xs mb-2 border-collapse">
                <tbody>
                  {records.map((r) => (
                    <tr key={`${r.type}-${r.host}`} className="border-b border-surface0">
                      <td className="py-1 pr-2 w-5">{r.ok ? <Check size={12} className="text-green" /> : <X size={12} className="text-overlay0" />}</td>
                      <td className="py-1 pr-2 text-subtext0 font-mono">{r.type}</td>
                      <td className="py-1 pr-2 text-text font-mono">{r.host}</td>
                      <td className="py-1 text-subtext0 font-mono break-all">{r.mxPref !== undefined ? `${r.mxPref} ` : ""}{r.value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Button
                size="sm"
                disabled={!!setupBusy || !setup.namecheap}
                title={setup.namecheap ? undefined : "Configure the Namecheap API in Settings, or add these records by hand"}
                onClick={() => {
                  if (window.confirm(`Write these records to ${setup.domain} at Namecheap?\n\nThis replaces every existing MX record on the domain and turns off Namecheap email forwarding. Other records are kept.`)) run("dns");
                }}
              >
                {busy("dns") ? "Writing…" : "Apply at Namecheap"}
              </Button>
            </Step>
            <Step n={3} title="Verify the domain in SendGrid" done={!!setup.domainAuth?.valid}>
              <p className="text-md text-overlay0 m-0 mb-1.5">Once DNS has propagated (minutes, sometimes longer).</p>
              <Button size="sm" onClick={() => run("validate")} disabled={!!setupBusy || !setup.domainAuth}>{busy("validate") ? "Checking…" : "Verify"}</Button>
            </Step>
            <Step n={4} title="Point Inbound Parse at Genie" done={!!setup.inboundParse?.matches && !!setup.inboundParse.sendRaw}>
              <div className="flex items-center gap-2 mb-1.5 min-w-0">
                <code className="text-xs text-subtext0 bg-crust border border-surface0 rounded px-2 py-1 truncate">{setup.webhookUrl.replace(/[^/]+$/, "••••••")}</code>
                <button className="text-overlay0 hover:text-text bg-transparent border-none cursor-pointer shrink-0" onClick={copyWebhook} title="Copy the full URL (contains the secret)">
                  {copied ? <Check size={14} className="text-green" /> : <Copy size={14} />}
                </button>
              </div>
              {setup.inboundParse && !setup.inboundParse.matches && (
                <p className="text-xs text-yellow m-0 mb-1.5">SendGrid currently posts somewhere else ({setup.inboundParse.url.replace(/[^/]+$/, "…")}).</p>
              )}
              <div className="flex gap-2">
                <Button size="sm" onClick={() => run("inbound-parse")} disabled={!!setupBusy}>{busy("inbound-parse") ? "Working…" : setup.inboundParse ? "Update" : "Create"}</Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => { if (window.confirm("Generate a new webhook secret? The current URL stops working until step 4 runs again.")) rotateMailInboundSecret(); }}
                >
                  Rotate secret
                </Button>
              </div>
            </Step>
            {setupLog.length > 0 && (
              <div className="mt-2 flex flex-col gap-1">
                {setupLog.map((l) => (
                  <div key={l.at} className={cn("text-xs", l.error ? "text-red" : "text-subtext0")}>
                    {new Date(l.at).toLocaleTimeString()} · {l.error ?? l.message}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {setup?.domain && (
          <section>
            <h3 className="text-lg font-semibold text-text m-0 mb-1">Mailboxes</h3>
            <p className="text-md text-overlay0 mt-0 mb-2">
              Members see the mailbox in Mail and can send as it. Mail to any other @{setup.domain} address goes to the catch-all (superadmins). Plus-addresses (name+tag@) go to the base mailbox.
              Each server gets its own mailbox (named after its project) the first time its agents use genie-mail; it goes when the server leaves its project.
            </p>
            <table className="w-full border-collapse mb-3">
              <tbody>
                {realBoxes.map((b) => <MailboxRow key={b.id} box={b} users={users} domain={setup.domain} />)}
                {realBoxes.length === 0 && (
                  <tr><td className="py-2 text-md text-overlay0">No mailboxes yet.</td></tr>
                )}
              </tbody>
            </table>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center">
                <input className={cn(inputClass, "w-36 rounded-r-none")} value={newAddress} placeholder="name" onChange={(e) => setNewAddress(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") addMailbox(); }} />
                <span className="px-2 py-1.5 text-md text-overlay0 bg-surface0 border border-l-0 border-surface0 rounded-r">@{setup.domain}</span>
              </div>
              <input className={cn(inputClass, "w-44")} value={newName} placeholder="Display name" onChange={(e) => setNewName(e.target.value)} />
              <MemberPicker users={users} value={newMembers} onChange={setNewMembers} />
              <Button variant="primary" size="sm" onClick={addMailbox} disabled={!newAddress.trim()}>Add mailbox</Button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
