// Test-only DKIM: RSA keys, a signer written from RFC 6376 on node:crypto (so
// the tests never sign with the library that verifies), and a stub DNS.
// Nothing here touches the network.

import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";

export interface TestKey {
  privateKey: KeyObject;
  /** The DNS TXT record publishing it: "v=DKIM1; k=rsa; p=…". */
  record: string;
  bits: number;
}

const keyCache = new Map<number, TestKey>();

/** An RSA key of `bits` bits (cached per size: generating 2048-bit keys is slow). */
export function rsaKey(bits = 2048): TestKey {
  const cached = keyCache.get(bits);
  if (cached) return cached;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  const p = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const key = { privateKey: createPrivateKey(privateKey.export({ type: "pkcs8", format: "pem" })), record: `v=DKIM1; k=rsa; p=${p}`, bits };
  keyCache.set(bits, key);
  return key;
}

/** A second, different key of the same size (for "signed with the wrong key"). */
export function otherRsaKey(bits = 2048): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  return { privateKey, record: `v=DKIM1; k=rsa; p=${publicKey.export({ type: "spki", format: "der" }).toString("base64")}`, bits };
}

/** A mail as lines joined with CRLF; `body` may hold 8-bit bytes. */
export function mail(headers: string[], body: string | Buffer = "Hello,\r\n\r\nplease look at this.\r\n"): Buffer {
  return Buffer.concat([Buffer.from(`${headers.join("\r\n")}\r\n\r\n`, "latin1"), typeof body === "string" ? Buffer.from(body, "utf8") : body]);
}

function splitMessage(raw: Buffer): { headerText: string; body: Buffer } {
  const end = raw.indexOf("\r\n\r\n");
  if (end < 0) return { headerText: raw.toString("latin1"), body: Buffer.alloc(0) };
  return { headerText: raw.subarray(0, end + 2).toString("latin1"), body: raw.subarray(end + 4) };
}

/** Header fields in order: [name, full field text without the final CRLF]. */
function fields(headerText: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of headerText.split("\r\n")) {
    if (line === "") continue;
    if (/^[ \t]/.test(line) && out.length > 0) out[out.length - 1][1] += `\r\n${line}`;
    else out.push([line.slice(0, line.indexOf(":")).trim().toLowerCase(), line]);
  }
  return out;
}

function relaxedHeader(field: string): string {
  const colon = field.indexOf(":");
  const name = field.slice(0, colon).trim().toLowerCase();
  const value = field.slice(colon + 1).replace(/\r\n(?=[ \t])/g, "").replace(/[ \t]+/g, " ").trim();
  return `${name}:${value}`;
}

function relaxedBody(body: Buffer): Buffer {
  const lines = body.toString("latin1").split("\r\n").map((l) => l.replace(/[ \t]+/g, " ").replace(/ $/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return Buffer.from(lines.length === 0 ? "" : `${lines.join("\r\n")}\r\n`, "latin1");
}

export interface SignOptions {
  domain: string;
  selector?: string;
  key?: TestKey;
  /** h= as written, e.g. "from:to:subject:date" or Gmail's list with names twice. */
  h?: string;
  /** l= (body length). */
  l?: number | "full";
  /** t= and x= in seconds since the epoch. */
  t?: number;
  x?: number;
  /** Sign as if the body were this (to break the body hash). */
  signBody?: Buffer;
}

/** Prepend a DKIM-Signature (rsa-sha256, relaxed/relaxed) made per RFC 6376 5. */
export function signMail(raw: Buffer, o: SignOptions): Buffer {
  const key = o.key ?? rsaKey();
  const { headerText, body } = splitMessage(raw);
  const canonBody = relaxedBody(o.signBody ?? body);
  const l = o.l === "full" ? canonBody.length : o.l;
  const bh = createHash("sha256").update(l === undefined ? canonBody : canonBody.subarray(0, l)).digest("base64");
  const h = o.h ?? "from:to:cc:subject:date:message-id:reply-to:mime-version:content-type";
  const tags = [
    "v=1",
    "a=rsa-sha256",
    "c=relaxed/relaxed",
    `d=${o.domain}`,
    `s=${o.selector ?? "s1"}`,
    `t=${o.t ?? Math.floor(Date.now() / 1000)}`,
    ...(o.x !== undefined ? [`x=${o.x}`] : []),
    ...(l !== undefined ? [`l=${l}`] : []),
    `h=${h}`,
    `bh=${bh}`,
    "b=",
  ];
  const unsigned = `DKIM-Signature: ${tags.join("; ")}`;

  // Each name in h= takes the last not yet used field of that name (5.4.2).
  const all = fields(headerText);
  const used = new Set<number>();
  const parts: string[] = [];
  for (const name of h.split(":").map((n) => n.trim().toLowerCase()).filter(Boolean)) {
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i][0] === name && !used.has(i)) {
        used.add(i);
        parts.push(`${relaxedHeader(all[i][1])}\r\n`);
        break;
      }
    }
  }
  parts.push(relaxedHeader(unsigned));
  const b = cryptoSign("sha256", Buffer.from(parts.join(""), "latin1"), key.privateKey).toString("base64");
  return Buffer.concat([Buffer.from(`${unsigned}${b}\r\n`, "latin1"), raw]);
}

export interface StubDns {
  resolver: (name: string, rrtype: string) => Promise<string[][]>;
  /** Names looked up, in order. */
  lookups: string[];
}

/** DNS from a table: name → TXT record (or a function, to fail or hang). */
export function stubDns(table: Record<string, string | (() => Promise<string[][]>)>): StubDns {
  const lookups: string[] = [];
  return {
    lookups,
    resolver: async (name: string, rrtype: string) => {
      lookups.push(name);
      const entry = table[name.toLowerCase()];
      if (typeof entry === "function") return entry();
      if (rrtype !== "TXT" || entry === undefined) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
      return [[entry]];
    },
  };
}

/** A DNS error with a c-ares code (ETIMEOUT, ESERVFAIL…). */
export function dnsError(code: string): Error {
  return Object.assign(new Error(`queryTxt ${code}`), { code });
}
