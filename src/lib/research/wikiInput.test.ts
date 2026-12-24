import { describe, expect, it } from "vitest";
import { checkEvidence, evidencePayload, readSummary, savedPayload, toDraft, type EvidenceDraft } from "@/lib/research/wikiInput";

const emoji = (n: number) => "😀".repeat(n);
const row = (patch: Partial<EvidenceDraft>): EvidenceDraft => ({ key: 1, itemId: "a", versionId: "v", locator: "", quote: "", attachmentId: "", page: "", ...patch });

describe("readSummary (code points)", () => {
  it("accepts 300 and rejects 301 code points", () => {
    expect(readSummary(emoji(300))).toEqual({ ok: true, value: emoji(300) });
    expect(readSummary(emoji(301)).ok).toBe(false);
  });
  it("trims, treats blank as null, rejects newlines", () => {
    expect(readSummary("  요약  ")).toEqual({ ok: true, value: "요약" });
    expect(readSummary("   ")).toEqual({ ok: true, value: null });
    expect(readSummary("a\nb").ok).toBe(false);
  });
});

describe("checkEvidence (code points)", () => {
  it("locator 100 ok, 101 rejected", () => {
    expect(checkEvidence([row({ locator: emoji(100) })])).toBeNull();
    expect(checkEvidence([row({ locator: emoji(101) })])).toMatch(/위치는 100자/);
  });
  it("quote 500 ok, 501 rejected", () => {
    expect(checkEvidence([row({ quote: emoji(500) })])).toBeNull();
    expect(checkEvidence([row({ quote: emoji(501) })])).toMatch(/인용문은 500자/);
  });
  it("needs a version and a locator or quote", () => {
    expect(checkEvidence([row({ versionId: "", locator: "p.1" })])).toMatch(/버전/);
    expect(checkEvidence([row({ locator: "  " })])).toMatch(/하나는/);
  });
  it("rejects more than 20 rows and exact duplicates", () => {
    expect(checkEvidence(Array.from({ length: 21 }, (_, i) => row({ key: i, locator: `p.${i}` })))).toMatch(/20개/);
    expect(checkEvidence([row({ key: 1, locator: "p.1" }), row({ key: 2, locator: " p.1 " })])).toMatch(/두 번/);
  });
});

describe("evidence attachments (#106)", () => {
  const saved = { itemId: "a", versionId: "v", versionNumber: 1, locator: null, quote: null, attachment: { id: "x", page: 12, fileName: "p.pdf", version: 1, deleted: true } };
  it("an attachment with a page is enough on its own", () => {
    expect(checkEvidence([row({ attachmentId: "x", page: " 12 " })])).toBeNull();
    expect(evidencePayload([row({ attachmentId: "x", page: " 12 " })])).toEqual([{ itemId: "a", versionId: "v", locator: null, quote: null, attachment: { id: "x", page: 12 } }]);
  });
  it.each(["", "0", "5001", "1.5", "p.3"])("rejects page %j", (page) => {
    expect(checkEvidence([row({ attachmentId: "x", page, locator: "p.1" })])).toMatch(/쪽을/);
  });
  it("different pages of one attachment are different evidence", () => {
    expect(checkEvidence([row({ key: 1, attachmentId: "x", page: "12" }), row({ key: 2, attachmentId: "x", page: "15" })])).toBeNull();
    expect(checkEvidence([row({ key: 1, attachmentId: "x", page: "12" }), row({ key: 2, attachmentId: "x", page: "012" })])).toMatch(/두 번/);
  });
  it("an untouched saved row, deleted attachment included, is sent back unchanged", () => {
    expect(evidencePayload([toDraft(saved)])).toEqual(savedPayload([saved]));
  });
  it("omits the field when there is no attachment", () => {
    expect("attachment" in evidencePayload([row({ locator: "p.1", page: "3" })])[0]).toBe(false);
    expect("attachment" in savedPayload([{ ...saved, attachment: null }])[0]).toBe(false);
  });
});
