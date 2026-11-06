// One-time wiring of the mail domain, driven from the Mail panel's Setup view
// (superadmin):
//   1. SendGrid domain authentication: DKIM + return-path CNAMEs so mail sent
//      as @domain passes DMARC.
//   2. DNS at Namecheap: MX → mx.sendgrid.net, the SendGrid CNAMEs, and a
//      p=none DMARC record when the domain has none.
//   3. SendGrid Inbound Parse: hostname = domain → POST the raw MIME to the
//      manager's /api/mail/inbound/<secret>.
// Each step reports what it did; anything the API key or Namecheap can't do is
// shown as records / values to enter by hand.

import { resolveCname, resolveMx, resolveTxt } from "node:dns/promises";
import { createNamecheapClient, splitRegisteredDomain, type NamecheapHostRecord } from "../vps/namecheap-dns-client.js";
import { loadNamecheapConfig } from "../vps/do-domain.js";
import { mcpRestBaseUrl } from "../vps/mcp-config-merge.js";
import { getGlobalSetting, setGlobalSetting } from "../settings-service.js";
import { getMailSettings } from "./mail-service.js";
import { isMailStorageConfigured } from "./mail-storage.js";

const SENDGRID_API = "https://api.sendgrid.com/v3";
export const SENDGRID_MX = "mx.sendgrid.net";
const DOMAIN_AUTH_KEY = "mailSendgridDomainId";

export interface DnsRecord {
  /** Relative host ("@", "em123", "s1._domainkey"). */
  host: string;
  type: "MX" | "CNAME" | "TXT";
  value: string;
  mxPref?: number;
  /** Live DNS already answers with this value. */
  ok: boolean;
}

export interface MailSetupStatus {
  domain: string;
  webhookUrl: string;
  sendgridKey: boolean;
  storage: boolean;
  namecheap: boolean;
  /** MX hosts the domain currently resolves to. */
  mx: string[];
  domainAuth: { id: number; valid: boolean } | null;
  inboundParse: { url: string; sendRaw: boolean; matches: boolean } | null;
  /** Every record the domain needs, with a live check. */
  records: DnsRecord[];
  /** SendGrid API errors (e.g. the key lacks a scope) — shown, not fatal. */
  warnings: string[];
}

export function inboundWebhookUrl(secret: string): string {
  return `${mcpRestBaseUrl().replace(/\/+$/, "")}/api/mail/inbound/${secret}`;
}

async function sendgrid<T>(method: string, path: string, body?: unknown): Promise<T> {
  const key = process.env.SENDGRID_API_KEY;
  if (!key) throw new Error("SENDGRID_API_KEY not configured on the manager");
  const res = await fetch(`${SENDGRID_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const errs = (json as { errors?: { message?: string }[] } | null)?.errors?.map((e) => e.message).filter(Boolean).join("; ");
    const hint = res.status === 403 ? " (the SENDGRID_API_KEY lacks the scope for this; widen it or do this step in the SendGrid UI)" : "";
    throw new Error(`SendGrid ${method} ${path}: HTTP ${res.status}${errs ? ` — ${errs}` : ""}${hint}`);
  }
  return json as T;
}

interface SgDomainAuth {
  id: number;
  domain: string;
  subdomain?: string;
  valid: boolean;
  dns: Record<string, { host: string; type: string; data: string; valid: boolean }>;
}

interface SgParseSetting {
  hostname: string;
  url: string;
  spam_check: boolean;
  send_raw: boolean;
}

async function findDomainAuth(domain: string): Promise<SgDomainAuth | null> {
  const storedId = await getGlobalSetting<number>(DOMAIN_AUTH_KEY);
  if (storedId) {
    try {
      const d = await sendgrid<SgDomainAuth>("GET", `/whitelabel/domains/${storedId}`);
      if (d.domain === domain) return d;
    } catch { /* deleted in SendGrid — look it up again */ }
  }
  const list = await sendgrid<SgDomainAuth[]>("GET", `/whitelabel/domains?domain=${encodeURIComponent(domain)}`);
  const hit = list.find((d) => d.domain === domain) ?? null;
  if (hit) await setGlobalSetting(DOMAIN_AUTH_KEY, hit.id);
  return hit;
}

async function getParseSetting(domain: string): Promise<SgParseSetting | null> {
  const res = await sendgrid<{ result?: SgParseSetting[] }>("GET", "/user/webhooks/parse/settings");
  return res.result?.find((s) => s.hostname === domain) ?? null;
}

function relativeHost(fqdn: string, domain: string): string {
  const h = fqdn.toLowerCase().replace(/\.$/, "");
  if (h === domain) return "@";
  return h.endsWith(`.${domain}`) ? h.slice(0, -(domain.length + 1)) : h;
}

function fqdnOf(host: string, domain: string): string {
  return host === "@" ? domain : `${host}.${domain}`;
}

/** The records the domain should have (unchecked). */
function wantedRecords(domain: string, auth: SgDomainAuth | null): Omit<DnsRecord, "ok">[] {
  const out: Omit<DnsRecord, "ok">[] = [{ host: "@", type: "MX", value: SENDGRID_MX, mxPref: 10 }];
  for (const r of Object.values(auth?.dns ?? {})) {
    const type = r.type.toUpperCase();
    if (type !== "CNAME" && type !== "TXT" && type !== "MX") continue;
    out.push({ host: relativeHost(r.host, domain), type, value: r.data.replace(/\.$/, "") });
  }
  out.push({ host: "_dmarc", type: "TXT", value: "v=DMARC1; p=none;" });
  return out;
}

async function checkRecord(r: Omit<DnsRecord, "ok">, domain: string): Promise<boolean> {
  const name = fqdnOf(r.host, domain);
  try {
    if (r.type === "MX") return (await resolveMx(name)).some((m) => m.exchange.toLowerCase().replace(/\.$/, "") === r.value);
    if (r.type === "CNAME") return (await resolveCname(name)).some((c) => c.toLowerCase().replace(/\.$/, "") === r.value.toLowerCase());
    // DMARC: any DMARC policy counts — we only add one when there is none.
    const txt = (await resolveTxt(name)).map((parts) => parts.join(""));
    return r.host === "_dmarc" ? txt.some((t) => t.startsWith("v=DMARC1")) : txt.includes(r.value);
  } catch {
    return false;
  }
}

export async function getSetupStatus(): Promise<MailSetupStatus> {
  const { domain, inboundSecret } = await getMailSettings();
  const webhookUrl = inboundWebhookUrl(inboundSecret);
  const nc = await loadNamecheapConfig();
  const status: MailSetupStatus = {
    domain,
    webhookUrl,
    sendgridKey: !!process.env.SENDGRID_API_KEY,
    storage: isMailStorageConfigured(),
    namecheap: !!(nc.apiUser && nc.apiKey && nc.userName && nc.clientIp),
    mx: [],
    domainAuth: null,
    inboundParse: null,
    records: [],
    warnings: [],
  };
  if (!domain) return status;

  try {
    status.mx = (await resolveMx(domain)).sort((a, b) => a.priority - b.priority).map((m) => m.exchange);
  } catch { /* no MX yet */ }

  let auth: SgDomainAuth | null = null;
  if (status.sendgridKey) {
    try {
      auth = await findDomainAuth(domain);
      if (auth) status.domainAuth = { id: auth.id, valid: auth.valid };
    } catch (err: unknown) {
      status.warnings.push(errMsg(err));
    }
    try {
      const p = await getParseSetting(domain);
      if (p) status.inboundParse = { url: p.url, sendRaw: p.send_raw, matches: p.url === webhookUrl };
    } catch (err: unknown) {
      status.warnings.push(errMsg(err));
    }
  }
  const wanted = wantedRecords(domain, auth);
  status.records = await Promise.all(wanted.map(async (r) => ({ ...r, ok: await checkRecord(r, domain) })));
  return status;
}

/** Step 1: create (or reuse) the SendGrid domain authentication. */
export async function ensureDomainAuth(): Promise<string> {
  const { domain } = await getMailSettings();
  if (!domain) throw new Error("Set the mail domain first");
  const existing = await findDomainAuth(domain);
  if (existing) return `SendGrid domain authentication for ${domain} already exists (id ${existing.id}).`;
  const created = await sendgrid<SgDomainAuth>("POST", "/whitelabel/domains", { domain, automatic_security: true, default: false });
  await setGlobalSetting(DOMAIN_AUTH_KEY, created.id);
  return `Created SendGrid domain authentication for ${domain} (id ${created.id}).`;
}

/** Step 2: write MX, the SendGrid CNAMEs and DMARC at Namecheap in one
 *  read-modify-write. Replaces every existing MX on the root (mail for the
 *  domain is SendGrid's from now on) and switches Namecheap's email mode to
 *  custom MX, which turns off Namecheap email forwarding. */
export async function applyNamecheapDns(): Promise<string> {
  const { domain } = await getMailSettings();
  if (!domain) throw new Error("Set the mail domain first");
  const cfg = await loadNamecheapConfig();
  if (!(cfg.apiUser && cfg.apiKey && cfg.userName && cfg.clientIp)) {
    throw new Error("Namecheap API credentials aren't configured (Settings → Deploy) or MANAGER_PUBLIC_IP is unset");
  }
  let auth: SgDomainAuth | null = null;
  try { auth = await findDomainAuth(domain); } catch { /* MX + DMARC still apply */ }

  const nc = createNamecheapClient(cfg);
  const { sld, tld } = splitRegisteredDomain(domain);
  const { records } = await nc.getHosts(sld, tld);
  const next = mergeMailRecords(records, wantedRecords(domain, auth));
  await nc.setHosts(sld, tld, next, "MX");
  const cnames = auth ? Object.keys(auth.dns).length : 0;
  return `Namecheap DNS for ${domain} updated: MX → ${SENDGRID_MX}${cnames ? `, ${cnames} SendGrid record(s)` : " (no SendGrid domain authentication yet — run step 1 and apply again)"}, DMARC. DNS can take a few minutes to propagate.`;
}

/** Merge the wanted mail records into a Namecheap host list. Pure; exported for tests. */
export function mergeMailRecords(existing: NamecheapHostRecord[], wanted: Omit<DnsRecord, "ok">[]): NamecheapHostRecord[] {
  // Every root MX goes; ours replaces it.
  let next = existing.filter((r) => !(r.type.toUpperCase() === "MX" && r.name === "@"));
  for (const w of wanted) {
    if (w.type === "MX") {
      next.push({ name: w.host, type: "MX", address: w.value, mxPref: w.mxPref ?? 10, ttl: 1799 });
    } else if (w.type === "CNAME") {
      // A host can hold one CNAME and nothing else.
      next = next.filter((r) => r.name.toLowerCase() !== w.host.toLowerCase());
      next.push({ name: w.host, type: "CNAME", address: w.value, ttl: 1799 });
    } else if (w.host === "_dmarc") {
      const hasDmarc = next.some((r) => r.name.toLowerCase() === "_dmarc" && r.type.toUpperCase() === "TXT" && r.address.startsWith("v=DMARC1"));
      if (!hasDmarc) next.push({ name: "_dmarc", type: "TXT", address: w.value, ttl: 1799 });
    } else if (!next.some((r) => r.name === w.host && r.type.toUpperCase() === "TXT" && r.address === w.value)) {
      next.push({ name: w.host, type: "TXT", address: w.value, ttl: 1799 });
    }
  }
  return next;
}

/** Ask SendGrid to re-check the domain authentication records. */
export async function validateDomainAuth(): Promise<string> {
  const { domain } = await getMailSettings();
  const auth = await findDomainAuth(domain);
  if (!auth) throw new Error("No SendGrid domain authentication yet — run step 1");
  const res = await sendgrid<{ valid: boolean; validation_results?: Record<string, { valid: boolean; reason: string | null }> }>(
    "POST", `/whitelabel/domains/${auth.id}/validate`,
  );
  if (res.valid) return `SendGrid verified ${domain}: outgoing mail is DKIM-signed for the domain.`;
  const reasons = Object.entries(res.validation_results ?? {})
    .filter(([, v]) => !v.valid)
    .map(([k, v]) => `${k}: ${v.reason ?? "not found"}`);
  return `Not verified yet${reasons.length ? ` — ${reasons.join("; ")}` : ""}. DNS may still be propagating; try again in a few minutes.`;
}

/** Step 3: point SendGrid Inbound Parse for the domain at the manager webhook. */
export async function ensureInboundParse(): Promise<string> {
  const { domain, inboundSecret } = await getMailSettings();
  if (!domain) throw new Error("Set the mail domain first");
  const url = inboundWebhookUrl(inboundSecret);
  const body = { url, spam_check: true, send_raw: true };
  const existing = await getParseSetting(domain);
  if (existing) {
    await sendgrid("PATCH", `/user/webhooks/parse/settings/${encodeURIComponent(domain)}`, body);
    return `Updated SendGrid Inbound Parse for ${domain}.`;
  }
  await sendgrid("POST", "/user/webhooks/parse/settings", { hostname: domain, ...body });
  return `Created SendGrid Inbound Parse for ${domain} → the manager webhook.`;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
