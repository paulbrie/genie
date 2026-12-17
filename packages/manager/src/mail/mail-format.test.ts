import { describe, it, expect } from "vitest";
import {
  addressSlug,
  buildReferences,
  extractMessageIds,
  htmlToText,
  makeSnippet,
  normalizeDomain,
  normalizeSubject,
  parseRecipientList,
  replySubject,
  safeFilename,
  serverLocalPart,
} from "./mail-format.js";

describe("parseRecipientList", () => {
  it("parses bare and named addresses, lowercases and de-duplicates", () => {
    expect(parseRecipientList('a@x.com, "Bob B" <Bob@Y.com>; a@x.com\nc@z.io')).toEqual([
      { name: "", address: "a@x.com" },
      { name: "Bob B", address: "bob@y.com" },
      { name: "", address: "c@z.io" },
    ]);
  });

  it("accepts an array and ignores blanks", () => {
    expect(parseRecipientList(["a@x.com", " "])).toEqual([{ name: "", address: "a@x.com" }]);
    expect(parseRecipientList(undefined)).toEqual([]);
  });

  it("names the invalid entry", () => {
    expect(() => parseRecipientList("ok@x.com, nope")).toThrow("Invalid email address: nope");
  });
});

describe("subjects", () => {
  it("strips stacked reply/forward prefixes", () => {
    expect(normalizeSubject("Re: Fwd: AW:  Hello   World")).toBe("hello world");
    expect(normalizeSubject("RE[2]: hi")).toBe("hi");
    expect(normalizeSubject(undefined)).toBe("");
  });

  it("adds one Re: only", () => {
    expect(replySubject("Hello")).toBe("Re: Hello");
    expect(replySubject("re: Hello")).toBe("re: Hello");
  });
});

describe("message ids", () => {
  it("extracts ids in order without duplicates", () => {
    expect(extractMessageIds("<a@x> <b@x>", "<b@x>", null)).toEqual(["<a@x>", "<b@x>"]);
  });

  it("builds References from the parent", () => {
    expect(buildReferences("<a@x>", "<b@x>")).toBe("<a@x> <b@x>");
    expect(buildReferences(null, null)).toBeNull();
  });
});

describe("text helpers", () => {
  it("turns HTML into readable text", () => {
    expect(htmlToText("<style>p{}</style><p>Hi&nbsp;<b>there</b></p><p>a &lt; b</p>")).toBe("Hi there\na < b");
  });

  it("drops quoted lines from snippets and truncates", () => {
    expect(makeSnippet("Thanks!\n> old stuff\nBye")).toBe("Thanks! Bye");
    expect(makeSnippet("x".repeat(200), 10)).toBe(`${"x".repeat(9)}…`);
  });

  it("normalizes domains and filenames", () => {
    expect(normalizeDomain(" @Spiridus.SH. ")).toBe("spiridus.sh");
    expect(normalizeDomain("not a domain")).toBeNull();
    expect(safeFilename("../../etc/pass wd.txt")).toBe("etc_pass_wd.txt");
  });
});

describe("serverLocalPart", () => {
  it("names a server after its project, with its label when the project has several", () => {
    expect(addressSlug("Shop Front V2")).toBe("shop-front-v2");
    expect(addressSlug("Café Ünïcode!")).toBe("cafe-unicode");
    expect(serverLocalPart("Shop Front", "production", false)).toBe("shop-front");
    expect(serverLocalPart("Shop Front", "Staging", true)).toBe("shop-front-staging");
    expect(serverLocalPart("shop", "shop", true)).toBe("shop");
  });

  it("never hands out an empty, over-long or reserved name", () => {
    expect(serverLocalPart("🚀🚀", "", false)).toBe("server");
    expect(serverLocalPart("a".repeat(80), "", false)).toHaveLength(30);
    expect(serverLocalPart("Support", "", false)).toBe("support-server");
    expect(serverLocalPart("postmaster", "", false)).toBe("postmaster-server");
  });
});
