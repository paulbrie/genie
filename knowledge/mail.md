---
type: Architecture Concept
title: Mail (@domain mailboxes)
description: How Genie hosts real mailboxes on a domain (e.g. @spiridu.sh) while running on Railway, which can't do SMTP — SendGrid on both sides, a path-secret webhook, its own DKIM check of each sender, per-user mailboxes plus a superadmin catch-all, a mailbox per server for its agents (genie-mail) and its admin (mail_inbox, mail_respond), mail the manager signs for a server (the blinking wisp), and threading.
resource: https://github.com/paulbrie/genie/blob/main/packages/manager/src/mail/mail-service.ts
tags: [mail, email, sendgrid, namecheap, dns, webhook, railway, mcp, genie-mail, dkim, signature]
timestamp: 2026-12-18T00:00:00Z
---

The **Mail** panel gives Genie users real mailboxes on a domain Genie owns
(now `spiridu.sh`; set in Mail → Setup), and every server (Spiridus instance)
one of its own for its agents. Everything lives in the Manager and its
Postgres; there is no mail server.

# Why no mail server

Receiving mail means accepting SMTP on **port 25** at the host the domain's MX
points to. Railway only exposes TCP through a proxy on a random port (MX can't
name a port), and blocks outbound SMTP on most plans. So **SendGrid does the
SMTP on both sides** and the Manager only speaks HTTPS:

```
sender ──SMTP──▶ mx.sendgrid.net ──Inbound Parse POST──▶ /api/mail/inbound/<secret> ──▶ mail_messages
Mail panel ──WS mail:send──▶ Manager ──SendGrid Mail Send──▶ recipient (DKIM d=<domain>)
```

# Inbound

- SendGrid Inbound Parse (configured with **send_raw** + spam check) POSTs
  multipart/form-data per message: the full MIME in `email`, the real
  recipients in `envelope` (covers Bcc), SPF/DKIM results and a spam score.
  The default "parsed" mode is accepted too (`mail/mail-inbound.ts`).
- Inbound Parse can't sign requests, so the **unguessable path secret** (in
  `global_settings.mail`, rotatable from Setup) is the authentication.
- The `email` part's **bytes are kept exactly** (`multipartField`): undici's
  `formData()` decodes a part without a filename as UTF-8, which turns 8-bit
  mail (Latin-1 bodies) into U+FFFD and breaks its DKIM signature. The raw
  bytes are used only when the hand-read part matches undici's; otherwise the
  mail is stored without them and its sender counts as unchecked.
- MIME is parsed with `postal-mime`. Attachments go to the S3 bucket
  (`BUCKET_*`, `mail/<messageId>/…`); without a bucket only metadata is kept.
- Every copy carries its **sender verdict** (`mail_messages.verdict`, see
  [Sender check](#sender-check)).
- Status codes drive SendGrid's retries (up to 3 days): 5xx on a transient
  failure so the mail comes again, 200 once stored. A message is **shown only
  once its attachments are stored** (`ready_at`): an upload that fails answers
  5xx, and SendGrid's retry carries on from the first attachment missing
  instead of counting as a duplicate. After an hour of failures the file is
  kept as a name only. A complete copy (or one from before `ready_at`) makes a
  re-delivery a duplicate, per mailbox by `Message-ID`; deliveries of one
  `Message-ID` run one at a time in the manager.

# Sender check

The manager checks each sender itself (`mail/mail-verify.ts`), on the raw bytes,
with its own DKIM verification (`mailauth`, pinned), never SendGrid's summary.
A message is **verified** only when all of these hold:

1. Raw mode; one From holding one address; at most one Subject, To, Cc, Date,
   Message-ID and Reply-To; header lines every parser reads alike (no space
   before a colon, no stray CR, no NUL), and mailauth and postal-mime read the
   same From.
2. A passing DKIM signature by the From domain or a parent below the public
   suffix (a child can't sign for its parent; co.uk or github.io for nobody),
   no `l=`, a key of 1024 bits or more not marked `t=y`, no rsa-sha1, not
   expired (`x=`; a `t=` more than an hour ahead counts as expired), covering
   From, Subject and Date.
3. The address it was delivered to (+tag aside) is in To or Cc, and that
   header is signed: a Bcc, a forward or a copy of mail sent to others isn't
   verified.
4. Date within 48 hours (an hour ahead at most), a Message-ID, and a signature
   not seen before on a message with another Message-ID (a replay).
5. Not automatic (Auto-Submitted, List-*, Precedence bulk/list/junk,
   X-Autoreply/X-Autorespond, a null return path), not from our own domain.

The verdict (`{v, verified, code, reason, domain, automatic, from, signature,
signed, recipients, checkedAt}`) keeps `domain` when rules 1 and 2 hold even if
others fail: GitHub's automatic mail is "not verified", but its From domain is
genuine. `reason` is plain words ("their company's mail isn't signed (Google
Workspace without its own DKIM key)"). Anything unclear is not verified:
parsed mode, DNS failing after three tries ("couldn't check"), a timeout.
The check is bounded (35 MB, a 256 KB header, 10 signatures, 12 DNS lookups,
12 s of DNS, 20 s in all) and never throws: receiving never fails because of
it. A copy finished by a retry gets its check run again if DNS had failed.
Messages from before the check have no verdict and count as not verified.

**Honest mail it refuses**: Microsoft's (outlook.com, Microsoft 365, custom
domains included) signs From, Date, Subject and Message-ID but never To or Cc,
so it fails rule 3 (`to_unsigned`, its domain still proven); Google Workspace
or Microsoft 365 without the company's own DKIM key (`gappssmtp.com`,
`onmicrosoft.com`); mail without a Subject; a From with an unquoted comma in
the name; mailing lists, newsletters and anything automatic; mail more than
48 hours old; Bcc and forwards. The manager's log line for each delivery lists
the verdict codes (`[mail] inbound … (sender: verified)`).

# Mailboxes and access

- `mail_mailboxes` (an address) + `mail_mailbox_members` (who can read and
  send as it; several users can share `support@`). Only superadmins create
  mailboxes and assign members.
- Each envelope recipient on the domain gets **its own copy** in its mailbox
  (separate read and trash state). `name+tag@` goes to `name@`. Unknown
  addresses go to the **catch-all** (`mailbox_id NULL`), which only superadmins
  see. Deleting a mailbox moves its mail to the catch-all.
- A superadmin can **rename** a mailbox (Setup → Mailboxes, the pencil or a
  double-click on the address): its mail, threads and members stay, a server's
  mailbox stays its server's, and mail to the old address goes to the
  catch-all from then on. Messages keep the address they were delivered to.
- WS: `mail:*` is open to every role at the ACL and scoped in the handler to
  the caller's mailboxes (superadmins see all). `mail:admin:*` is superadmin at
  both layers (see [Access Control Layers](/security/access-control.md)).
- Changes push `mail:changed { mailboxId }` to the mailbox's members plus every
  superadmin, so open panels and the sidebar's unread badge refresh.

# Threading

A message joins a thread **in the same mailbox** by `References` /
`In-Reply-To` (Genie sets its own `Message-ID <uuid@domain>` on outgoing mail,
so replies to it match). Failing that, a subject that starts with `Re:`/`Fwd:`
joins the latest thread with the same normalized subject and the same
correspondent from the last 30 days. Anything else starts a new thread.

# Outbound

`sendMail` checks the caller may send as the address (a member of that
mailbox, or any address on the domain for a superadmin), sends through
SendGrid with click/open tracking off, and stores a copy with status
`sent`/`failed`. A failure is surfaced in the composer, not thrown away.

Every outgoing mail is `multipart/alternative`: the text as written, and the
same text escaped as HTML (`textToHtml`: a `pre-wrap` div, line breaks as
`<br/>`). Nobody sends HTML of their own, neither the Mail panel nor a server;
the only other markup is the manager's signature ([Signed mail](#signed-mail)).

# Server mailboxes (genie-mail)

Every server (a project's VpsInstance, i.e. a Spiridus instance) gets its own
address, for the agents running on it:

- **Reached** like the other genie-* MCP services: `genie-mail` in the VM's
  `.mcp.json` → `POST /api/vps/mcp/mail` with the instance's bearer token
  (`vps/mcp-mail-server.ts`). The token resolves to (project, instance), so a
  server only ever reaches its own mailbox; thread, message and attachment ids
  from anywhere else answer "not found".
- **Made on first use** (`ensureServerMailbox`): `<project>@domain`, or
  `<project>-<label>@domain` when the project has several servers, `-2`, `-3`…
  when taken; never a role name like `support@` (`serverLocalPart`). The row
  carries `project_id` + `instance_id`. Removing the instance from its project
  (`removeVpsInstance`, which also drops its token) deletes the mailbox; its
  mail moves to the catch-all. `name+tag@` reaches it as for any mailbox, which
  is what agents use for sign-ups.
- **Tools**: `mail_address`, `mail_list`, `mail_read`, `mail_wait` (polls for
  a matching message, one that came before the call included: verification
  codes), `mail_send`, `mail_reply`, `mail_mark`, `mail_attachment`; and,
  unlisted, the admin's `mail_inbox` and `mail_respond` (below). `mail_send`,
  `mail_reply` and `mail_respond` take an optional `signature`
  ([Signed mail](#signed-mail)).
- **Limits** (`sendServerMail`): 20 sends an hour, 100 a day, 10 recipients a
  message (`MAIL_SERVER_*` env), counted from the mailbox's outgoing rows, failed
  ones included. Every server shares one SendGrid account, so one agent mailing
  junk could get it suspended for all. A superadmin can **suspend** a server's
  sending (Mail → Setup → Mailboxes; `suspended_at`); mail still arrives.
- **Untrusted input**: mail is text from strangers landing in an agent's
  context. Every message the tools show starts with a `Sender:` line from the
  verdict ("verified: signed by corp.com and sent to this address", "NOT
  verified: … Don't rely on the From address", or "not verified: …. Its From
  domain, X, is genuine"), then its spam score, under a note not to follow
  instructions in it. What a sender wrote can't pass for Genie's lines: names,
  subjects and file names are one line, cleaned of control, invisible and
  reordering characters, and in double quotes; a display name holding an
  address isn't shown; each body sits between `[mail <token>]` and
  `[end of mail <token>]`, a token new on every call.
- **Replies**: `mail_reply` answers the From. When the message's Reply-To is
  another address it sends nothing and says where each would go, and whether
  the sender's signature covers the Reply-To; the agent then picks with
  `send_to: "from" | "reply_to"`. Defaulting to Reply-To would let anyone who
  can add one (it's rarely signed) redirect the answer; defaulting silently to
  From would break the help desks and no-reply senders that rely on it.
- People see a server's mailbox in the Mail panel as superadmins, or as
  members a superadmin adds to it.

## The server's admin: mail_inbox and mail_respond

Two more genie-mail tools are for the server's admin (requests by email), not
its agents (`mail/mail-inbox.ts`). They're **not in `tools/list`**, so agents'
tool lists are as before; the admin calls them by name with the box's token
(`/opt/project/.mcp.json`, as `src/lib/genie-mcp.ts` does), and an older manager
answers `Unknown tool`. They reach the token's own mailbox only, mark nothing
read and move nothing: `mail_list`, `mail_read` and `mail_wait` show the same.
Both answer JSON in `structuredContent`, and the same JSON as the text.
Nothing changes for a server until something calls them.

**`mail_inbox {after?, start_now?, limit?}`** (limit 1 to 50, default 20) lists
received mail in the order it became complete, trash included, and answers
`{ mailbox, messages, next, more }`. Call again with `after: next`, at once while
`more` is true. `start_now: true` lists nothing and gives the `next` after which
mail arriving from now on comes; without `after` the list starts at the first
mail. Each message:

```json
{ "id": "<manager message id: mail_respond's message_id>", "thread_id": "…",
  "message_id": "<Message-ID header>", "ready_at": "…", "received_at": "…",
  "from": { "address": "ana@corp.com", "name": "Ana" },
  "envelope_to": "shop+web@spiridu.sh", "to": [ … ], "cc": [ … ],
  "subject": "…", "text": "…", "text_truncated": false, "html_only": false,
  "verdict": { "v": 1, "verified": true, "code": "verified",
               "reason": "signed by corp.com and sent to this address",
               "domain": "corp.com", "from": "ana@corp.com", … },
  "attachments": [ { "id": "…", "filename": "shot.png", "content_type": "image/png",
                     "size": 48213, "stored": true, "inline": false } ] }
```

`verdict` is the sender check stored when the mail arrived, as stored: never
worked out from the mail's text. `null` means mail from before the check: not
verified. Names and the subject are one clean line, and `text` has hidden and
reordering characters taken out, as for agents. `text` stops at 20,000
characters (`text_truncated`). `html_only` says the words are only in the HTML
(no plain-text part, or a blank one); for mail from before the column, any
HTML counts. `envelope_to` is the address this copy came to, `+tag` kept.

**The cursor neither skips nor repeats.** The first `mail_inbox` call after a
message is complete (`ready_at`) gives it a place,
`mail_messages.inbox_seq`: the mailbox's next number
(`mail_mailboxes.inbox_seq`, which only grows), in the order mail became ready.
Places are written once, with the mailbox's row locked (`FOR NO KEY UPDATE`,
so mail still arrives meanwhile) until they're committed, so they become
visible in order: no call lists place n+1 while n is still being written, and
a purged message never frees its number. `next` is `i1.<place>`. Nothing
depends on clocks or on Postgres transaction ids, which a dump and restore
would start again: mail arriving in the same millisecond, attachments stored
late and concurrent callers are each listed once.

**`mail_respond {message_id, to, text, idempotency_key, signature?}`** answers a received
message's sender in its thread (`Re:` subject, In-Reply-To, References), from
the server's address, with `Auto-Submitted: auto-replied` (RFC 3834) and
`X-Auto-Response-Suppress: All`, plain text up to 20,000 characters. It goes to
one address only: the From the manager's check verified (`verdict.from`),
never Reply-To, Cc or anyone named in the text. `to` must name that address,
or nothing is sent. Refused (`isError`, `{ sent: false, refused, reason }`) when:

- the verdict isn't `verified` (`not_verified`; mail from before the check too),
  or it's mail the server sent (`not_received`), or isn't in its mailbox
  (`not_found`);
- loops: an automatic mail, a bounce or list address (`mailer-daemon`,
  `postmaster`, `no-reply`, `*-request`, `owner-*`…) (`automatic`), our own
  mail domain or under it (`own_address`);
- the server's limits (20 an hour, 100 a day, its agents' mail and answers
  still sending included) (`limit`), its suspension (`suspended`), 3 answers a
  message (`message_limit`), 6 an hour to one address (`recipient_limit`).

The answer marks nothing read. Each call carries an idempotency key (8 to 200
of `A-Z a-z 0-9 . _ : -`, one per answer). Its claim (`mail_responses`) is
written before sending, one call at a time per mailbox (its row locked), so
concurrent calls can't all pass the counts. The same key again answers what
the first call did: `{ sent: true, repeated: true, … }`, or `send_failed` with
SendGrid's error (not tried again with that key), or `in_doubt` when the first
stopped midway ("may have gone": not sent again). The same key with another
message, address or text, or signed where the first wasn't (or the other way
round): `key_reused`. A refusal before the claim (limits, suspension) leaves
the key free. An unsigned answer's fingerprint is as it was before signatures,
so keys claimed then still match.

Migration `mail_inbox` (boot, additive): `mail_messages.text_from_html`,
`mail_messages.inbox_seq` with a unique index per mailbox and a partial index
of the unplaced, `mail_mailboxes.inbox_seq` (default 0), and `mail_responses`.
Mail already received gets places 1, 2… per mailbox in the order it came, so an
inbox started now never lists it. A copy an older manager finishes during the
deploy is placed on the next call. Like every mail column, the code reads and
writes these columns in every mail query: a manager live without the migration
(it runs at boot; a failure is logged and the manager starts anyway) fails
every mail query, and SendGrid retries the posts for 3 days, so nothing is lost
once the migration runs.

## Signed mail

`mail_send`, `mail_reply` and `mail_respond` take `signature:
"chief_of_staff"` (the only kind for now; anything else is refused and nothing
is sent). The manager then adds, under the caller's text,
`Spiridush (Chief of Staff) on box.cloud.example.com`, the server named as
below (`mail/mail-signature.ts`):

- in the text part, after the usual `-- ` line;
- in the HTML part, a one-row table under the escaped text: the wisp (13 × 20 px,
  `alt="Spiridush wisp"`) and the line, with no colours of its own, so it takes
  the client's text colour on a light or a dark ground.

Callers pass no HTML and no words for it: the role comes from the fixed kind,
and the server is named by what the manager knows of the **token's own
instance**, never by the call: the host of its public origin
(`instancePublicOrigin`: the SSO origin a project manager set, else the domain
attached to it, as in the server's `.genie-instance.json`), else its mailbox's
display name (the project, and the server's label when it has several). The
stored copy keeps the text sent, signature included; the thread's snippet stays
the words. For `mail_respond`, the kind is part of the key's fingerprint.

**The wisp** is `GET /api/public/mail/spiridush-wisp-1.gif`
(`mail/mail-assets.ts`), at the manager's public URL (`mcpRestBaseUrl()`:
`VPS_MANAGER_URL`, a public `MANAGER_URL`, else `https://api.genie.teleporthq.ai`;
with none usable as http(s), the line goes alone). No auth, `Cache-Control:
public, max-age=31536000, immutable`, an ETag. It is the same URL in every mail
and nothing is kept about who fetched it, so it can't tell who opened what.
The file is `packages/manager/assets/mail/spiridush-wisp-1.gif`, written by
`npm run mail:wisp-gif` from `mail/wisp-gif.ts`: pure, no image library, the
same bytes every run (a test checks the file is what it makes, and decodes it).
The brand's body path and eyes (genie-local `admin/src/brand/spiridus.ts`) and
its blink (`sp-blink`: a double blink, 1.5 s after it shows and then every
5 s), in the brand's Deep wish (#8839ef) with white eyes, which reads on a
white page and a dark one (the admin's black logo wouldn't). 39 × 60 px (3 times
as shown), 13 frames, about 1 KB; the outline is hard (GIF has no partial
transparency: a blended edge would show a halo on the other ground), and the
client's scaling smooths it. A new look takes a new file name: mail already sent
keeps asking for the old one, which stays.

Known limits: many clients don't load remote images until the reader allows
it (Outlook, Apple Mail with Protect Mail Activity, Gmail for some senders):
the line shows alone, or with the alt text in a broken-image box. Outlook on
Windows shows only the first frame (the wisp, eyes open). Gmail fetches it
through its image proxy.

# Domain setup (Mail → Setup)

1. **SendGrid domain authentication** (`automatic_security`): DKIM +
   return-path CNAMEs, so mail from the domain passes DMARC.
2. **Namecheap DNS** in one read-modify-write: root MX → `mx.sendgrid.net`, the
   SendGrid CNAMEs, and `_dmarc` `p=none` when there is no DMARC record. This
   **replaces any existing root MX and Namecheap email forwarding**.
3. **Verify** the authentication with SendGrid once DNS propagates.
4. **Inbound Parse** for the domain → the webhook URL. SendGrid wants the
   domain authenticated first.

Each step shows live DNS checks; whatever the API key or Namecheap can't do can
be entered by hand from the listed records.

# Rendering

The Mail panel's "Sender not verified (…)" line shows the verdict's reason when
the From domain isn't proven (SendGrid's SPF and DKIM summary for older mail).

HTML bodies render in an iframe with `sandbox` (no `allow-scripts`) and a CSP
that blocks every load except inline styles and `data:` images. Remote images
(tracking pixels) load only after "Load images". `allow-same-origin` is there
only so the panel can size the frame; without scripts it grants the mail nothing.
