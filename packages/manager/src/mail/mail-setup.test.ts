import { describe, it, expect } from "vitest";
import { mergeMailRecords } from "./mail-setup.js";

describe("mergeMailRecords", () => {
  const wanted = [
    { host: "@", type: "MX" as const, value: "mx.sendgrid.net", mxPref: 10 },
    { host: "em123", type: "CNAME" as const, value: "u1.wl.sendgrid.net" },
    { host: "s1._domainkey", type: "CNAME" as const, value: "s1.domainkey.u1.wl.sendgrid.net" },
    { host: "_dmarc", type: "TXT" as const, value: "v=DMARC1; p=none;" },
  ];

  it("keeps unrelated records, replaces root MX, adds CNAMEs and DMARC", () => {
    const next = mergeMailRecords(
      [
        { name: "@", type: "A", address: "1.2.3.4" },
        { name: "@", type: "MX", address: "eforward1.registrar-servers.com", mxPref: 10 },
        { name: "sub", type: "MX", address: "other.example", mxPref: 5 },
        { name: "em123", type: "A", address: "9.9.9.9" },
      ],
      wanted,
    );
    expect(next).toEqual([
      { name: "@", type: "A", address: "1.2.3.4" },
      { name: "sub", type: "MX", address: "other.example", mxPref: 5 },
      { name: "@", type: "MX", address: "mx.sendgrid.net", mxPref: 10, ttl: 1799 },
      { name: "em123", type: "CNAME", address: "u1.wl.sendgrid.net", ttl: 1799 },
      { name: "s1._domainkey", type: "CNAME", address: "s1.domainkey.u1.wl.sendgrid.net", ttl: 1799 },
      { name: "_dmarc", type: "TXT", address: "v=DMARC1; p=none;", ttl: 1799 },
    ]);
  });

  it("leaves an existing DMARC policy alone and is idempotent", () => {
    const existing = [{ name: "_dmarc", type: "TXT", address: "v=DMARC1; p=reject;" }];
    const once = mergeMailRecords(existing, wanted);
    expect(once.filter((r) => r.name === "_dmarc")).toEqual(existing);
    expect(mergeMailRecords(once, wanted)).toEqual(once);
  });
});
