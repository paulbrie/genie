// Mail panel: mailboxes on the Genie mail domain (see mail/mail-service.ts).
//
// mail:*        — any signed-in user (WS ACL); every request is scoped here to
//                 mailboxes the caller is a member of (superadmins: all, plus
//                 the catch-all).
// mail:admin:*  — superadmin (WS ACL + hasRole below): domain setup, mailboxes
//                 and their members.
// Changes fan out as `mail:changed { mailboxId }` to the mailbox's audience
// (members + superadmins) so every open panel refreshes.

import { type WebSocket } from "ws";
import { asc, eq } from "drizzle-orm";
import type { WsMessage } from "../types.js";
import type { ClientState } from "../ws-server.js";
import { hasRole } from "./handler-auth.js";
import { getDb } from "../db/index.js";
import { users } from "../db/schema.js";
import * as mail from "../mail/mail-service.js";
import * as setup from "../mail/mail-setup.js";
import { parseRecipientList } from "../mail/mail-format.js";

type Send = (ws: WebSocket, message: WsMessage) => void;
type BroadcastToUsers = (userIds: string[], message: WsMessage) => void;

const FOLDERS = new Set<mail.MailFolder>(["inbox", "sent", "trash"]);

/** Payload mailboxId: a uuid string, or null/"" for the catch-all. */
function mailboxIdOf(payload: Record<string, unknown> | undefined): string | null {
  const v = payload?.mailboxId;
  return typeof v === "string" && v ? v : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export async function handleMailMessage(
  ws: WebSocket,
  msg: WsMessage,
  send: Send,
  state: ClientState,
  broadcastToUsers: BroadcastToUsers,
): Promise<boolean> {
  if (!msg.type.startsWith("mail:")) return false;
  const userId = state.userId;
  const role = state.role;
  if (!userId) return true;
  const payload = (msg.payload ?? {}) as Record<string, unknown>;

  const notify = async (mailboxId: string | null) => {
    broadcastToUsers(await mail.mailboxAudience(mailboxId), { type: "mail:changed", payload: { mailboxId } });
  };

  if (msg.type.startsWith("mail:admin:")) {
    if (!hasRole(role, "superadmin")) {
      send(ws, { type: "mail:admin:error", payload: { message: "Not authorized" } });
      return true;
    }
    try {
      await handleAdmin(ws, msg.type, payload, send, userId, notify, broadcastToUsers);
    } catch (err: unknown) {
      send(ws, { type: "mail:admin:error", payload: { message: errMsg(err), request: msg.type } });
    }
    return true;
  }

  const requireAccess = async (mailboxId: string | null) => {
    if (!(await mail.canAccessMailbox(userId, role, mailboxId))) throw new Error("Not authorized for this mailbox");
  };

  try {
    switch (msg.type) {
      case "mail:mailboxes": {
        const [mailboxes, settings] = await Promise.all([mail.listMailboxes(userId, role), mail.getMailSettings()]);
        send(ws, { type: "mail:mailboxes", payload: { mailboxes, domain: settings.domain } });
        return true;
      }

      case "mail:threads": {
        const mailboxId = mailboxIdOf(payload);
        const folder = FOLDERS.has(payload.folder as mail.MailFolder) ? (payload.folder as mail.MailFolder) : "inbox";
        await requireAccess(mailboxId);
        const threads = await mail.listThreads(mailboxId, folder);
        send(ws, { type: "mail:threads", payload: { mailboxId, folder, threads } });
        return true;
      }

      case "mail:thread": {
        const mailboxId = mailboxIdOf(payload);
        const threadId = str(payload.threadId);
        await requireAccess(mailboxId);
        if (payload.markRead) await mail.markThreadRead(mailboxId, threadId, true);
        const messages = await mail.getThread(mailboxId, threadId);
        send(ws, { type: "mail:thread", payload: { mailboxId, threadId, messages } });
        if (payload.markRead) await notify(mailboxId);
        return true;
      }

      case "mail:read": {
        const mailboxId = mailboxIdOf(payload);
        await requireAccess(mailboxId);
        await mail.markThreadRead(mailboxId, str(payload.threadId), payload.read !== false);
        await notify(mailboxId);
        return true;
      }

      case "mail:trash": {
        const mailboxId = mailboxIdOf(payload);
        await requireAccess(mailboxId);
        await mail.trashThread(mailboxId, str(payload.threadId), payload.deleted !== false);
        await notify(mailboxId);
        return true;
      }

      case "mail:purge": {
        const mailboxId = mailboxIdOf(payload);
        await requireAccess(mailboxId);
        await mail.purgeThread(mailboxId, str(payload.threadId));
        await notify(mailboxId);
        return true;
      }

      case "mail:send": {
        const reqId = payload.reqId;
        try {
          const attachments = Array.isArray(payload.attachments)
            ? (payload.attachments as Record<string, unknown>[]).map((a) => ({
                filename: str(a.filename) || "attachment",
                contentType: str(a.contentType) || "application/octet-stream",
                content: str(a.content),
              }))
            : [];
          const { mailboxId, message } = await mail.sendMail(
            {
              from: str(payload.from),
              to: parseRecipientList(payload.to as string | string[]),
              cc: parseRecipientList(payload.cc as string | string[]),
              subject: str(payload.subject),
              text: str(payload.text),
              replyToMessageId: str(payload.replyToMessageId) || null,
              attachments,
            },
            { userId, role },
          );
          send(ws, { type: "mail:sent", payload: { reqId, mailboxId, message } });
          await notify(mailboxId);
        } catch (err: unknown) {
          send(ws, { type: "mail:sent", payload: { reqId, error: errMsg(err) } });
        }
        return true;
      }

      case "mail:attachment": {
        const attachmentId = str(payload.attachmentId);
        const found = await mail.getAttachmentDownload(attachmentId);
        if (!found) throw new Error("Attachment not found");
        await requireAccess(found.mailboxId);
        const url = await found.resolve(payload.inline === true);
        send(ws, { type: "mail:attachment", payload: { reqId: payload.reqId, attachmentId, url, inline: payload.inline === true } });
        return true;
      }

      default:
        return false;
    }
  } catch (err: unknown) {
    // reqId lets a wsRequest() caller get the error instead of timing out.
    send(ws, { type: "mail:error", payload: { message: errMsg(err), request: msg.type, reqId: payload.reqId } });
    return true;
  }
}

async function handleAdmin(
  ws: WebSocket,
  type: string,
  payload: Record<string, unknown>,
  send: Send,
  userId: string,
  notify: (mailboxId: string | null) => Promise<void>,
  broadcastToUsers: BroadcastToUsers,
): Promise<void> {
  const sendStatus = async () => {
    send(ws, { type: "mail:admin:setup", payload: { status: await setup.getSetupStatus() } });
  };

  switch (type) {
    case "mail:admin:setup":
      await sendStatus();
      return;

    case "mail:admin:domain": {
      await mail.setMailDomain(str(payload.domain));
      await sendStatus();
      await notify(null);
      return;
    }

    case "mail:admin:rotate-secret": {
      await mail.rotateInboundSecret();
      send(ws, { type: "mail:admin:step", payload: { step: "rotate-secret", message: "New webhook URL generated. Run “Point Inbound Parse at Genie” again so SendGrid uses it." } });
      await sendStatus();
      return;
    }

    case "mail:admin:step": {
      const step = str(payload.step);
      let message: string;
      try {
        if (step === "domain-auth") message = await setup.ensureDomainAuth();
        else if (step === "dns") message = await setup.applyNamecheapDns();
        else if (step === "validate") message = await setup.validateDomainAuth();
        else if (step === "inbound-parse") message = await setup.ensureInboundParse();
        else throw new Error(`Unknown setup step "${step}"`);
        send(ws, { type: "mail:admin:step", payload: { step, message } });
      } catch (err: unknown) {
        send(ws, { type: "mail:admin:step", payload: { step, error: errMsg(err) } });
      }
      await sendStatus();
      return;
    }

    case "mail:admin:users": {
      const rows = await getDb()
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.isAgent, false))
        .orderBy(asc(users.name));
      send(ws, { type: "mail:admin:users", payload: { users: rows } });
      return;
    }

    case "mail:admin:mailbox:create": {
      const id = await mail.createMailbox(
        {
          address: str(payload.address),
          displayName: str(payload.displayName),
          memberIds: Array.isArray(payload.memberIds) ? payload.memberIds.filter((x): x is string => typeof x === "string") : [],
        },
        userId,
      );
      send(ws, { type: "mail:admin:mailbox:saved", payload: { id } });
      await notify(id);
      return;
    }

    case "mail:admin:mailbox:update": {
      const id = str(payload.id);
      // Members removed by this update must refresh too, so notify the old audience as well.
      const before = await mail.mailboxAudience(id);
      await mail.updateMailbox(id, {
        displayName: typeof payload.displayName === "string" ? payload.displayName : undefined,
        memberIds: Array.isArray(payload.memberIds) ? payload.memberIds.filter((x): x is string => typeof x === "string") : undefined,
        address: typeof payload.address === "string" ? payload.address : undefined,
      });
      send(ws, { type: "mail:admin:mailbox:saved", payload: { id } });
      const after = await mail.mailboxAudience(id);
      broadcastToUsers([...new Set([...before, ...after])], { type: "mail:changed", payload: { mailboxId: id } });
      return;
    }

    case "mail:admin:mailbox:suspend": {
      // A server's mailbox only: its agents stop (or may again) send from it.
      const id = str(payload.id);
      await mail.setMailboxSuspended(id, payload.suspended !== false);
      send(ws, { type: "mail:admin:mailbox:saved", payload: { id } });
      await notify(id);
      return;
    }

    case "mail:admin:mailbox:delete": {
      const id = str(payload.id);
      const before = await mail.mailboxAudience(id);
      await mail.deleteMailbox(id);
      send(ws, { type: "mail:admin:mailbox:deleted", payload: { id } });
      // Its mail moved to the catch-all; its former members lose the mailbox.
      broadcastToUsers(before, { type: "mail:changed", payload: { mailboxId: null } });
      return;
    }

    default:
      throw new Error(`Unknown request ${type}`);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
