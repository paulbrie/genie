// Mail store: stale-response guards, mail:changed refetches, and the drafts
// that reply / reply-all / forward open with.

import { describe, it, expect, beforeEach, vi } from "vitest";

const { wsSend } = vi.hoisted(() => ({ wsSend: vi.fn() }));
vi.mock("@/lib/ws", () => ({ wsSend, wsRequest: vi.fn() }));

import { handlers } from "./mail";
import { $mail } from "../subjects/mail";
import { startMailCompose, selectMailbox } from "../actions/mail";
import { CATCH_ALL_KEY, type MailMessage, type MailState } from "../types/mail";

const FRESH: MailState = {
  domain: "spiridus.sh", mailboxes: [], mailboxesLoaded: false, selectedMailbox: null, folder: "inbox",
  threads: [], threadsLoading: false, selectedThreadId: null, messages: [], threadLoading: false,
  error: null, draft: null, setupOpen: false, setup: null, setupBusy: null, setupLog: [], users: [], adminError: null,
};

function msg(over: Partial<MailMessage> = {}): MailMessage {
  return {
    id: "m1", mailboxId: "box", direction: "in", threadId: "t1", messageIdHeader: "<a@x>",
    fromAddress: "alice@example.com", fromName: "Alice",
    to: [{ name: "", address: "paul@spiridus.sh" }, { name: "", address: "bob@example.com" }],
    cc: [{ name: "", address: "carol@example.com" }],
    mailboxAddress: "paul@spiridus.sh", replyTo: null, subject: "Hello", text: "line 1\nline 2",
    html: null, isRead: true, spamScore: null, authResults: null, verdict: null, status: "received", error: null,
    deleted: false, createdAt: "2026-11-06T10:00:00.000Z", attachments: [],
    ...over,
  };
}

beforeEach(() => {
  $mail.next(structuredClone(FRESH));
  wsSend.mockClear();
});

describe("mail handlers", () => {
  it("drops thread lists for a mailbox or folder the user already left", () => {
    $mail.getValue().selectedMailbox = "box";
    handlers["mail:threads"]({ mailboxId: "other", folder: "inbox", threads: [{ threadId: "x" }] });
    handlers["mail:threads"]({ mailboxId: "box", folder: "sent", threads: [{ threadId: "x" }] });
    expect($mail.getValue().threads).toEqual([]);
    handlers["mail:threads"]({ mailboxId: "box", folder: "inbox", threads: [{ threadId: "y" }] });
    expect($mail.getValue().threads).toEqual([{ threadId: "y" }]);
  });

  it("maps the catch-all (null) to its key", () => {
    $mail.getValue().selectedMailbox = CATCH_ALL_KEY;
    handlers["mail:threads"]({ mailboxId: null, folder: "inbox", threads: [{ threadId: "z" }] });
    expect($mail.getValue().threads).toEqual([{ threadId: "z" }]);
  });

  it("refetches mailboxes always, threads + open thread only for the affected mailbox", () => {
    batchSelect("box", "t1");
    handlers["mail:changed"]({ mailboxId: "other" });
    expect(wsSend.mock.calls.map((c) => c[0])).toEqual(["mail:mailboxes"]);
    wsSend.mockClear();
    handlers["mail:changed"]({ mailboxId: "box" });
    expect(wsSend.mock.calls.map((c) => c[0])).toEqual(["mail:mailboxes", "mail:threads", "mail:thread"]);
    expect(wsSend.mock.calls[2][1]).toEqual({ mailboxId: "box", threadId: "t1", markRead: false });
  });

  it("clears a selection whose mailbox disappeared", () => {
    batchSelect("gone", "t1");
    handlers["mail:mailboxes"]({ mailboxes: [{ id: "box", address: "paul@spiridus.sh", displayName: "", unread: 0 }], domain: "spiridus.sh" });
    expect($mail.getValue()).toMatchObject({ selectedMailbox: null, selectedThreadId: null, mailboxesLoaded: true });
  });
});

describe("startMailCompose", () => {
  it("replies to the sender (or Reply-To) from the address it was sent to", () => {
    startMailCompose("reply", msg({ replyTo: "noreply-reply@example.com" }));
    expect($mail.getValue().draft).toMatchObject({
      from: "paul@spiridus.sh", to: "noreply-reply@example.com", cc: "", subject: "Re: Hello", replyToMessageId: "m1",
    });
    expect($mail.getValue().draft?.text).toContain("> line 1\n> line 2");
  });

  it("reply-all keeps the other recipients but not ourselves", () => {
    startMailCompose("replyAll", msg({ subject: "RE: Hello" }));
    expect($mail.getValue().draft).toMatchObject({ to: "alice@example.com", cc: "bob@example.com, carol@example.com", subject: "RE: Hello" });
  });

  it("replying to our own sent message goes to its recipients", () => {
    startMailCompose("reply", msg({ direction: "out", fromAddress: "paul@spiridus.sh", to: [{ name: "", address: "x@y.co" }], cc: [] }));
    expect($mail.getValue().draft?.to).toBe("x@y.co");
  });

  it("forward starts a new thread with the original inline", () => {
    startMailCompose("forward", msg());
    const d = $mail.getValue().draft!;
    expect(d).toMatchObject({ to: "", subject: "Fwd: Hello", replyToMessageId: null });
    expect(d.text).toContain("---------- Forwarded message ---------");
    expect(d.text).toContain("line 1\nline 2");
  });

  it("new mail is sent from the selected mailbox", () => {
    $mail.getValue().mailboxes = [
      { id: "a", address: "a@spiridus.sh", displayName: "", unread: 0 },
      { id: "b", address: "b@spiridus.sh", displayName: "", unread: 0 },
    ];
    selectMailbox("b");
    startMailCompose("new");
    expect($mail.getValue().draft?.from).toBe("b@spiridus.sh");
  });
});

function batchSelect(box: string, thread: string) {
  const v = $mail.getValue();
  v.selectedMailbox = box;
  v.selectedThreadId = thread;
}
