// The manager's signature on a server's mail (pure), and the wisp it shows,
// served publicly with a year's cache.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect } from "vitest";
import { textToHtml } from "./mail-format.js";
import { handleMailAsset, WISP_GIF_PATH } from "./mail-assets.js";
import { buildSignature, serverPlace, signatureHtml, signatureKind, signatureLine, signHtml, signText, wispUrl } from "./mail-signature.js";
import { makeWispGif } from "./wisp-gif.js";

const box = { displayName: "Shop Front", address: "shop-front@spiridus.sh" };
const sig = buildSignature("chief_of_staff", "paul.cloud.example.com", "https://api.genie.example.com");

describe("signatureKind", () => {
  it("takes the known kinds and nothing else", () => {
    expect(signatureKind("chief_of_staff")).toBe("chief_of_staff");
    for (const none of [undefined, null, ""]) expect(signatureKind(none)).toBeNull();
    for (const bad of ["Chief of Staff", "ceo", true, { role: "Chief of Staff" }, "toString"]) {
      expect(() => signatureKind(bad)).toThrow('signature must be "chief_of_staff", or left out');
    }
  });
});

describe("serverPlace", () => {
  it("is the server's public host when the manager knows one, else its mailbox's name", () => {
    expect(serverPlace("Paul.Cloud.Example.com", box)).toBe("paul.cloud.example.com");
    expect(serverPlace(null, box)).toBe("Shop Front");
    expect(serverPlace("not a host", box)).toBe("Shop Front");
    expect(serverPlace("localhost", box)).toBe("Shop Front");
    expect(serverPlace(undefined, { displayName: `Shop${String.fromCodePoint(0x202e)}\nFront`, address: box.address })).toBe("Shop Front");
    expect(serverPlace(undefined, { displayName: " ", address: box.address })).toBe("shop-front@spiridus.sh");
  });
});

describe("wispUrl", () => {
  it("is the GIF under the manager's public base, sub-path mounts kept", () => {
    expect(wispUrl("https://api.genie.example.com")).toBe(`https://api.genie.example.com${WISP_GIF_PATH}`);
    expect(wispUrl("https://host.example.com/genie-api/")).toBe(`https://host.example.com/genie-api${WISP_GIF_PATH}`);
    for (const bad of ["", "ftp://x.example.com", "javascript:alert(1)", "https://u:p@x.example.com", "https://x.example.com/?a=1"]) expect(wispUrl(bad)).toBeNull();
  });
});

describe("signing", () => {
  it("adds the line after the usual '-- ' in the text", () => {
    expect(signatureLine(sig)).toBe("Spiridush (Chief of Staff) on paul.cloud.example.com");
    expect(signText("Done, see the ticket.\n\n", sig)).toBe("Done, see the ticket.\n\n-- \nSpiridush (Chief of Staff) on paul.cloud.example.com");
  });

  it("puts the text, escaped as unsigned mail has it, above the wisp and the line", () => {
    const html = signHtml("Hi <b>Ana</b> & co\nline 2\n", sig);
    expect(html.startsWith(textToHtml("Hi <b>Ana</b> & co\nline 2"))).toBe(true);
    expect(html).toContain("Hi &lt;b&gt;Ana&lt;/b&gt; &amp; co<br/>line 2");
    expect(html).toContain(`<img src="https://api.genie.example.com${WISP_GIF_PATH}" width="13" height="20" alt="Spiridush wisp"`);
    expect(html).toContain("<strong>Spiridush</strong> (Chief of Staff) on paul.cloud.example.com</td>");
    // Only the manager's markup: no tag from the text survives.
    expect(html.match(/<[a-z]+/g)).toEqual(["<div", "<br", "<table", "<tr", "<td", "<img", "<td", "<strong"]);
  });

  it("escapes a mailbox name, and leaves the wisp out without a public base", () => {
    const odd = buildSignature("chief_of_staff", serverPlace(null, { displayName: `"><img src=x onerror=alert(1)>`, address: box.address }), "not a url");
    const html = signatureHtml(odd);
    expect(html).not.toContain("<img");
    expect(html).toContain("on &quot;&gt;&lt;img src=x onerror=alert(1)&gt;</td>");
  });
});

describe("handleMailAsset", () => {
  it("serves the wisp to anyone, cached for a year, and nothing else", async () => {
    const srv = http.createServer((req, res) => {
      if (!handleMailAsset(req, res)) res.writeHead(418).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${base}${WISP_GIF_PATH}?from=gmail`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/gif");
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(makeWispGif()))).toBe(true);

      const etag = res.headers.get("etag")!;
      expect((await fetch(`${base}${WISP_GIF_PATH}`, { headers: { "if-none-match": etag } })).status).toBe(304);
      const head = await fetch(`${base}${WISP_GIF_PATH}`, { method: "HEAD" });
      expect([head.status, head.headers.get("content-length")]).toEqual([200, String(makeWispGif().byteLength)]);
      expect((await fetch(`${base}${WISP_GIF_PATH}`, { method: "POST" })).status).toBe(405);
      expect((await fetch(`${base}/api/public/mail/other.gif`)).status).toBe(418);
    } finally {
      srv.close();
    }
  });
});
