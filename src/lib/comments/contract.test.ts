// #137 back과 함께 쓰는 댓글 위치 예시(backend/contracts/post-comments-v1/anchors.json): 글자 노드, 원문, 화면 위치 왕복, 거부 예시.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseBlockDocument } from "@/lib/blocks/document";
import { leaves, quoteOf, rangeFromParts, slices, toUtf16, type AnchorRange } from "./anchor";

type Example = AnchorRange & { name: string; quote: string; reason?: string };
const shared = JSON.parse(readFileSync("backend/contracts/post-comments-v1/anchors.json", "utf8")) as { document: unknown; textNodes: string[]; valid: Example[]; rejected: Example[] };
const parsed = parseBlockDocument(shared.document);
const list = parsed.ok ? leaves(parsed.doc) : [];

/** 화면에서 그 범위를 골랐을 때의 leaf별 UTF-16 구간 → 저장할 범위 */
const fromScreen = (range: AnchorRange) =>
  rangeFromParts(list, (slices(list, range) ?? []).map((s) => ({ id: s.leaf.id, from: toUtf16(s.leaf.text, s.from), to: toUtf16(s.leaf.text, s.to) })));

describe("shared anchor examples", () => {
  it("has the same text nodes in the same order", () => {
    expect(list.map((l) => l.id)).toEqual(shared.textNodes);
  });
  it.each(shared.valid.map((e) => [e.name, e] as const))("%s: same quote, same offsets from the screen", (_n, { start, end, quote }) => {
    expect(quoteOf(list, { start, end })).toBe(quote);
    expect(fromScreen({ start, end })).toEqual({ start, end });
  });
  it.each(shared.rejected.map((e) => [e.name, e] as const))("%s: never sent", (_n, { start, end, quote }) => {
    const sent = fromScreen({ start, end });
    expect(sent && { ...sent, quote: quoteOf(list, sent) }).not.toEqual({ start, end, quote });
  });
});
