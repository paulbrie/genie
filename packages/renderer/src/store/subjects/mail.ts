import { DeepSubject } from "subjecto";
import type { MailState } from "../types/mail";

export const $mail = new DeepSubject<MailState>({
  domain: "",
  mailboxes: [],
  mailboxesLoaded: false,
  selectedMailbox: null,
  folder: "inbox",
  threads: [],
  threadsLoading: false,
  selectedThreadId: null,
  messages: [],
  threadLoading: false,
  error: null,
  draft: null,
  setupOpen: false,
  setup: null,
  setupBusy: null,
  setupLog: [],
  users: [],
  adminError: null,
});
