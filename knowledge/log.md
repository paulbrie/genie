# Genie Knowledge Bundle — Update Log

## 2026-12-18
* **Creation**: Added [genie-local](/recipes/genie-local.md) — the install and the upgrade run as a job of their own on the server (unit `genie-install`, or setsid), followed by the Manager; a re-apply follows a running job, refuses beside an install.sh it didn't start, and installs again after a failed one.
* **Update**: [Recipe](/recipes/recipe.md) — long-running work as a followed job (`GENIE_FOLLOW`, `vps/detached-job.ts`); an SSH exec's silence past its limit is an error, no longer success.
* **Update**: [Mail](/mail.md) — signed mail: `signature: "chief_of_staff"` on `mail_send`, `mail_reply` and `mail_respond` has the manager add "Spiridush (Chief of Staff) on" the server's host (the token's own instance, never the caller) in both parts, with the blinking wisp GIF in the HTML, served at `/api/public/mail/spiridush-wisp-1.gif` (cached a year, made by `npm run mail:wisp-gif`); callers still send no HTML.

## 2026-12-17
* **Update**: [Mail](/mail.md) — the server's admin gets `mail_inbox` (received mail after a cursor that neither skips nor repeats, the stored verdict as data, nothing marked read) and `mail_respond` (only to the verified From, Auto-Submitted, loop guards, limits, an idempotency key), unlisted to agents; migration `mail_inbox`.
* **Update**: [Genie Standard Setup](/recipes/genie-standard.md) — the stats daemon keeps only the last three samples in `/run/genie/stats.jsonl` (atomic rename, was appended without end), prints none on stdout when a file or postback is used, and survives a failed write.
* **Update**: [Genie Standard Setup](/recipes/genie-standard.md) — the genie-stats daemon keeps running as `genie` but gets CAP_DAC_READ_SEARCH and CAP_SYS_PTRACE (unit and sync drop-in), so `sshd -T` and `ss -p` work; fallback without them if systemd refuses.
* **Update**: [Mail](/mail.md) — the manager's own sender check (DKIM with mailauth on the raw bytes, five rules, a stored verdict), raw bytes kept from SendGrid's post, messages shown once their attachments are stored, genie-mail's fenced output and Reply-To choice.

## 2026-11-14
* **Update**: [Mail](/mail.md) — server mailboxes: every Spiridus instance gets its own address, made on its first genie-mail call (`/api/vps/mcp/mail`), with sending limits, suspension, and sender verification shown to agents.

## 2026-11-06
* **Creation**: Added [Mail](/mail.md) — @domain mailboxes without a mail server: SendGrid Inbound Parse → path-secret webhook, SendGrid sending, mailboxes + catch-all, threading, Namecheap DNS setup.

## 2026-07-31
* **Creation**: Added [Claude Hardening](/security/claude-hardening.md) — managed settings denying credential reads + the genie-UID egress allowlist firewall (`genie-firewall`, `vps:firewall:*` UI management), and its honest limits.

## 2026-07-29
* **Creation**: Added [Browser→VM Code Proxy](/vps/code-server-proxy.md) — the "Open in VS Code" flow: the code-server recipe, the `vps:code` state machine with detached installs, and the Manager's SSH-tunneled HTTP/WebSocket proxy with HMAC-token access.

## 2026-06-14
* **Initialization**: Created the bundle root and the `recipes/` section.
* **Creation**: Established the [Recipe](/recipes/recipe.md) concept document.
* **Creation**: Added [Genie Standard Setup](/recipes/genie-standard.md) as a worked Recipe instance.
* **Creation**: Added [Access Control Layers](/security/access-control.md) — the four-layer role-gating pattern.
* **Creation**: Added [Agents](/agents/architecture.md) — the user-defined AI agent subsystem (sandboxed runs on a project VPS).
