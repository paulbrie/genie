// The signature a server's mail can carry. Made by the manager, never by the
// caller: mail_send, mail_reply and mail_respond take `signature:
// "chief_of_staff"` and nothing more, and the manager adds under the caller's
// text "Spiridush (Chief of Staff) on <the server>": in the text part after the
// usual "-- " line, and in the HTML part beside the blinking wisp
// (wisp-gif.ts), fetched from the manager's public URL (mail-assets.ts). The
// server is named by what the manager knows of the token's own instance (the
// host of its public origin, vps-sso-origin.ts), else by its mailbox's name;
// never by anything the caller sends. Callers send no HTML: the HTML part of
// every outgoing mail is the text escaped (textToHtml), and a signed one adds
// only this file's markup, its words escaped. Pure.

import { textToHtml } from "./mail-format.js";
import { WISP_GIF_PATH } from "./mail-assets.js";
import { WISP_GIF_SHOWN } from "./wisp-gif.js";

/** Who may sign, by the `signature` argument's value. */
export const SIGNATURE_ROLES = { chief_of_staff: "Chief of Staff" } as const;
export type SignatureKind = keyof typeof SIGNATURE_ROLES;
export const SIGNATURE_KINDS = Object.keys(SIGNATURE_ROLES) as SignatureKind[];

export interface MailSignature {
  kind: SignatureKind;
  /** Who signs: "Chief of Staff". */
  role: string;
  /** The server: its public host, or its mailbox's name. */
  place: string;
  /** The wisp's URL; null without a public http(s) base (the words alone). */
  imageUrl: string | null;
}

/** The `signature` argument: null when absent, else a known kind; throws on anything else. */
export function signatureKind(v: unknown): SignatureKind | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "string" && (SIGNATURE_KINDS as string[]).includes(v)) return v as SignatureKind;
  throw new Error(`signature must be ${SIGNATURE_KINDS.map((k) => `"${k}"`).join(" or ")}, or left out`);
}

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** One line of at most `max` characters, without control or invisible characters. */
function oneLine(s: string, max: number): string {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** How a signature names the server: its public host when the manager knows
 *  one, else its mailbox's display name (the project, and the server's label
 *  when it has several), else its address. */
export function serverPlace(publicHost: string | null | undefined, box: { displayName: string; address: string }): string {
  const host = (publicHost ?? "").trim().toLowerCase();
  if (HOST_RE.test(host)) return host;
  return oneLine(box.displayName, 80) || box.address;
}

/** The wisp's URL under the manager's public base, or null when that isn't http(s). */
export function wispUrl(publicBase: string): string | null {
  try {
    const u = new URL(publicBase);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}${WISP_GIF_PATH}`;
  } catch {
    return null;
  }
}

export function buildSignature(kind: SignatureKind, place: string, publicBase: string): MailSignature {
  return { kind, role: SIGNATURE_ROLES[kind], place, imageUrl: wispUrl(publicBase) };
}

/** "Spiridush (Chief of Staff) on paul.cloud.example.com" */
export function signatureLine(sig: MailSignature): string {
  return `Spiridush (${oneLine(sig.role, 60)}) on ${oneLine(sig.place, 120)}`;
}

/** The text part: the caller's text, the "-- " line, the signature. */
export function signText(text: string, sig: MailSignature): string {
  return `${text.trimEnd()}\n\n-- \n${signatureLine(sig)}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The signature's HTML: a one-row table (as mail clients lay out best), the
 *  wisp at 13 × 20 px, then the line. No colours: the client's own text colour,
 *  on its own ground, light or dark. */
export function signatureHtml(sig: MailSignature): string {
  const { width, height } = WISP_GIF_SHOWN;
  const img = sig.imageUrl
    ? `<td style="padding:0 6px 0 0;vertical-align:middle;line-height:0"><img src="${escapeHtml(sig.imageUrl)}" width="${width}" height="${height}" alt="Spiridush wisp" style="display:block;border:0;outline:none;width:${width}px;height:${height}px"/></td>`
    : "";
  const words = `<strong>Spiridush</strong> (${escapeHtml(oneLine(sig.role, 60))}) on ${escapeHtml(oneLine(sig.place, 120))}`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px;border-collapse:collapse"><tr>${img}<td style="vertical-align:middle;font-family:sans-serif;font-size:13px;line-height:20px">${words}</td></tr></table>`;
}

/** The HTML part: the caller's text escaped, as unsigned mail has it, then the signature. */
export function signHtml(text: string, sig: MailSignature): string {
  return `${textToHtml(text.trimEnd())}${signatureHtml(sig)}`;
}
