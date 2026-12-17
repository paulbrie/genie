// POST /api/mail/inbound/<secret>: SendGrid Inbound Parse delivers each email
// to the mail domain here as multipart/form-data. The unguessable path secret
// (mail settings) is the auth (SendGrid's signed posts aren't used yet). Whoever
// has the secret can post any mail, but not a sender verdict: the manager checks
// the sender itself on the raw mail (mail-verify.ts), not SendGrid's summary.
//
// Status codes matter: SendGrid retries any non-2xx for up to 3 days, so a
// transient failure (DB down) answers 5xx to get the mail again, while a
// payload we can never parse answers 400... and is logged, since SendGrid
// gives up on it eventually. Re-deliveries are de-duplicated by Message-ID.

import type http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { parseSendgridInbound } from "./mail-inbound.js";
import { getMailSettings, ingestInbound, mailboxAudience } from "./mail-service.js";

/** SendGrid's own cap is 30 MB per message; leave room for the multipart framing. */
const MAX_BODY_BYTES = 40 * 1024 * 1024;

export const MAIL_INBOUND_PATH_RE = /^\/api\/mail\/inbound\/([A-Za-z0-9_-]{16,128})\/?$/;

export interface MailInboundContext {
  /** Tell these users' clients that a mailbox has new mail. */
  notify: (userIds: string[], mailboxId: string | null) => void;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        reject(Object.assign(new Error("Body too large"), { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!aborted) resolve(Buffer.concat(chunks)); });
    req.on("error", reject);
  });
}

function secretMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function handleMailInbound(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  secret: string,
  ctx: MailInboundContext,
): Promise<void> {
  const reply = (status: number, body: Record<string, unknown>) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "POST") {
    reply(405, { error: "Method not allowed" });
    return;
  }

  let settings;
  try {
    settings = await getMailSettings();
  } catch (err: unknown) {
    console.error("[mail] inbound: settings unavailable:", err instanceof Error ? err.message : String(err));
    reply(503, { error: "Unavailable" });
    return;
  }
  if (!secretMatches(secret, settings.inboundSecret)) {
    req.resume();
    reply(403, { error: "Forbidden" });
    return;
  }

  let body: Buffer;
  try {
    body = await readBody(req);
  } catch (err: unknown) {
    reply((err as { status?: number }).status ?? 400, { error: err instanceof Error ? err.message : String(err) });
    return;
  }

  let parsed;
  try {
    parsed = await parseSendgridInbound(body, String(req.headers["content-type"] ?? ""));
  } catch (err: unknown) {
    console.warn(`[mail] inbound: unparseable post (${body.length} bytes):`, err instanceof Error ? err.message : String(err));
    reply(400, { error: "Unparseable" });
    return;
  }

  try {
    // The sender check runs inside and never throws: only a failure to store answers 5xx.
    const result = await ingestInbound(parsed);
    const verdicts = [...new Set(result.stored.map((s) => s.verdict.code))].join(", ");
    console.log(
      `[mail] inbound from ${parsed.from.address} to ${parsed.envelopeTo.join(", ")}: ` +
        `${result.stored.length} stored${verdicts ? ` (sender: ${verdicts})` : ""}, ${result.duplicates} duplicate(s)`,
    );
    reply(200, { ok: true });
    // After the 200: a failed notification must not make SendGrid redeliver.
    for (const s of result.stored) {
      try {
        ctx.notify(await mailboxAudience(s.mailboxId), s.mailboxId);
      } catch (err: unknown) {
        console.warn("[mail] inbound: notify failed:", err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err: unknown) {
    console.error("[mail] inbound: store failed:", err instanceof Error ? err.message : String(err));
    reply(500, { error: "Store failed" });
  }
}
