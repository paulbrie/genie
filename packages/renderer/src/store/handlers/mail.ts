import { batch } from "subjecto";
import { $mail } from "../subjects/mail";
import { loadMailboxes, loadMailThreads, mailboxIdForKey, mailboxKey, reloadMailThread } from "../actions/mail";
import type { MailboxSummary, MailMessage, MailSetupStatus, MailThreadSummary, MailUser } from "../types/mail";
import type { HandlerMap } from "./types";

// Wire format from packages/manager/src/handlers/mail-handler.ts:
//   mail:mailboxes        → { mailboxes, domain }
//   mail:threads          → { mailboxId, folder, threads }
//   mail:thread           → { mailboxId, threadId, messages }
//   mail:changed          → { mailboxId } (pushed — refetch what's affected)
//   mail:error            → { message, request }
//   mail:admin:setup      → { status }
//   mail:admin:step       → { step, message?, error? }
//   mail:admin:users      → { users }
//   mail:admin:mailbox:*  → { id }
//   mail:admin:error      → { message }
// mail:sent and mail:attachment answer wsRequest() calls (by reqId).

export const handlers: HandlerMap = {
  "mail:mailboxes": (payload) => {
    batch(() => {
      const v = $mail.getValue();
      const boxes = (payload.mailboxes as MailboxSummary[]) ?? [];
      v.mailboxes = boxes;
      v.domain = payload.domain ?? "";
      v.mailboxesLoaded = true;
      if (v.selectedMailbox && !boxes.some((b) => mailboxKey(b.id) === v.selectedMailbox)) {
        v.selectedMailbox = null;
        v.threads = [];
        v.selectedThreadId = null;
        v.messages = [];
      }
    });
  },

  "mail:threads": (payload) => {
    const v = $mail.getValue();
    // Drop answers for a mailbox / folder the user already left.
    if (mailboxKey(payload.mailboxId ?? null) !== v.selectedMailbox || payload.folder !== v.folder) return;
    batch(() => {
      v.threads = (payload.threads as MailThreadSummary[]) ?? [];
      v.threadsLoading = false;
    });
  },

  "mail:thread": (payload) => {
    const v = $mail.getValue();
    if (mailboxKey(payload.mailboxId ?? null) !== v.selectedMailbox || payload.threadId !== v.selectedThreadId) return;
    batch(() => {
      v.messages = (payload.messages as MailMessage[]) ?? [];
      v.threadLoading = false;
    });
  },

  "mail:changed": (payload) => {
    loadMailboxes();
    const v = $mail.getValue();
    if (v.selectedMailbox && mailboxIdForKey(v.selectedMailbox) === (payload.mailboxId ?? null)) {
      loadMailThreads();
      if (v.selectedThreadId) reloadMailThread();
    }
  },

  "mail:error": (payload) => {
    batch(() => {
      const v = $mail.getValue();
      v.error = payload.message ?? "Unknown error";
      v.threadsLoading = false;
      v.threadLoading = false;
    });
  },

  "mail:admin:setup": (payload) => {
    $mail.getValue().setup = payload.status as MailSetupStatus;
  },

  "mail:admin:step": (payload) => {
    batch(() => {
      const v = $mail.getValue();
      v.setupBusy = null;
      v.setupLog = [{ step: payload.step, message: payload.message, error: payload.error, at: Date.now() }, ...v.setupLog].slice(0, 20);
    });
  },

  "mail:admin:users": (payload) => {
    $mail.getValue().users = (payload.users as MailUser[]) ?? [];
  },

  "mail:admin:mailbox:saved": (_payload) => {
    loadMailboxes();
  },

  "mail:admin:mailbox:deleted": (_payload) => {
    loadMailboxes();
  },

  "mail:admin:error": (payload) => {
    batch(() => {
      const v = $mail.getValue();
      v.adminError = payload.message ?? "Unknown error";
      v.setupBusy = null;
    });
  },
};
