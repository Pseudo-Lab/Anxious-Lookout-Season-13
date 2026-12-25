// #137 댓글 위치 계산: 글자 노드 순서, 코드 포인트 ↔ UTF-16, 원문, 겹치는 표시 구간, 화면 선택 → 위치.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import BlockRenderer from "@/components/blocks/BlockRenderer";
import type { BlockDocument } from "@/lib/blocks/types";
import { byEnd, leaves, quoteOf, rangeFromParts, segmentsByLeaf, slices, splitText, toCodePoints, toUtf16 } from "./anchor";
import { charAt, offsetInLeaf, type NodeLike } from "./selection";

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const run = (text: string, marks: ("bold" | "italic")[] = []) => ({ text, marks });
const p = (n: number, ...runs: ReturnType<typeof run>[]) => ({ id: ID(n), type: "paragraph" as const, runs });
const FAMILY = "👨‍👩‍👧"; // 코드 포인트 5, UTF-16 8

const doc: BlockDocument = {
  format: "post-blocks",
  version: 1,
  blocks: [
    { id: ID(1), type: "heading", level: 2, runs: [run("제목")], align: "left" },
    { ...p(2, run("가"), run("😀나", ["bold"]), run("다\n라")), align: "left" },
    { id: ID(3), type: "divider" },
    { id: ID(4), type: "list", ordered: false, items: [{ id: ID(5), blocks: [p(6, run("항목")), { id: ID(7), type: "list", ordered: false, items: [{ id: ID(8), blocks: [p(9, run("안쪽"))] }] }] }] },
    { id: ID(10), type: "quote", blocks: [p(11, run("인용"))] },
    {
      id: ID(12),
      type: "table",
      rows: [1, 2].map((r) => ({
        id: ID(20 + r),
        header: false,
        cells: [1, 2].map((c) => ({ id: ID(20 + r * 10 + c), blocks: [p(100 + r * 10 + c, run(`칸${r}${c}`))], align: "left" as const })),
      })),
    },
    { id: ID(13), type: "code", text: `a\n${FAMILY}b`, language: "plain" },
    { id: ID(14), type: "image", imageId: ID(900), alt: "대체", caption: [], widthPercent: 100, align: "left" },
    { id: ID(15), type: "image", imageId: ID(900), alt: "대체", caption: [run("캡션")], widthPercent: 100, align: "left" },
    {
      id: ID(16),
      type: "columns",
      columns: [
        { id: ID(17), width: 1, blocks: [{ ...p(18), align: "left" }] },
        { id: ID(19), width: 1, blocks: [{ ...p(20, run("오른쪽")), align: "left" }] },
      ],
    },
  ],
};
const list = leaves(doc);
const at = (n: number, offset: number) => ({ blockId: ID(n), offset });

describe("leaves", () => {
  it("walks text nodes in document order and skips dividers and empty captions", () => {
    expect(list.map((l) => l.id)).toEqual([1, 2, 6, 9, 11, 111, 112, 121, 122, 13, 15, 18, 20].map(ID));
  });
  it("matches the order of data-leaf elements on screen", () => {
    const html = renderToStaticMarkup(createElement(BlockRenderer, { content: doc, comments: { items: [], onOpen: () => {} } }));
    expect([...html.matchAll(/data-leaf="([^"]+)"/g)].map((m) => m[1])).toEqual(list.map((l) => l.id));
  });
});

describe("offset units", () => {
  it("counts code points", () => {
    expect(toCodePoints("가😀나", 3)).toBe(2);
    expect(toUtf16("가😀나", 2)).toBe(3);
    expect(toCodePoints(FAMILY, FAMILY.length)).toBe(5);
    expect(toUtf16(FAMILY, 5)).toBe(8);
  });
  it("never splits a surrogate pair", () => {
    expect(toCodePoints("가😀나", 2, "down")).toBe(1);
    expect(toCodePoints("가😀나", 2, "up")).toBe(2);
  });
});

describe("ranges", () => {
  it("quotes inside one block across formatting and line breaks", () => {
    expect(quoteOf(list, { start: at(2, 1), end: at(2, 5) })).toBe("😀나다\n");
  });
  it("quotes across blocks with one line feed per text node", () => {
    expect(quoteOf(list, { start: at(2, 5), end: at(9, 1) })).toBe("라\n항목\n안");
    expect(quoteOf(list, { start: at(112, 1), end: at(13, 3) })).toBe(`12\n칸21\n칸22\na\n${FAMILY.slice(0, 2)}`);
    expect(quoteOf(list, { start: at(15, 0), end: at(20, 1) })).toBe("캡션\n\n오");
  });
  it("rejects positions that are not in the document", () => {
    expect(slices(list, { start: at(999, 0), end: at(2, 1) })).toBeNull();
    expect(slices(list, { start: at(6, 0), end: at(2, 1) })).toBeNull();
    expect(slices(list, { start: at(2, 0), end: at(2, 99) })).toBeNull();
    expect(slices(list, { start: at(2, 3), end: at(2, 1) })).toBeNull();
  });
  it("trims empty ends of a selection (triple click ends at the next block)", () => {
    const range = rangeFromParts(list, [
      { id: ID(1), from: 2, to: 2 },
      { id: ID(2), from: 0, to: 7 },
      { id: ID(6), from: 0, to: 0 },
    ]);
    expect(range).toEqual({ start: at(2, 0), end: at(2, 6) });
  });
  it("ignores empty and whitespace-only selections", () => {
    expect(rangeFromParts(list, [])).toBeNull();
    expect(rangeFromParts(list, [{ id: ID(2), from: 5, to: 6 }])).toBeNull();
  });
});

describe("marks", () => {
  it("splits overlapping comments into segments that keep every id", () => {
    const segments = segmentsByLeaf(list, [
      { id: "a", start: at(2, 0), end: at(2, 3) },
      { id: "b", start: at(2, 1), end: at(6, 1) },
      { id: "gone", start: at(999, 0), end: at(999, 1) },
    ]);
    expect(segments.get(ID(2))).toEqual([
      { from: 0, to: 1, ids: ["a"], ends: [] },
      { from: 1, to: 4, ids: ["a", "b"], ends: ["a"] },
      { from: 4, to: 7, ids: ["b"], ends: [] },
    ]);
    expect(segments.get(ID(6))).toEqual([{ from: 0, to: 1, ids: ["b"], ends: ["b"] }]);
    expect(segments.size).toBe(2);
  });
  it("splits a run by the segments that touch it", () => {
    const segments = [{ from: 2, to: 5, ids: ["a"], ends: ["a"] }, { from: 5, to: 6, ids: ["b"], ends: ["b"] }];
    expect(splitText("abcd", 1, segments)).toEqual([
      { text: "a", ids: [], ends: [] },
      { text: "bcd", ids: ["a"], ends: ["a"] },
    ]);
    // 구간이 다음 run까지 이어지면 끝은 다음 run에서 한 번만 나온다
    expect(splitText("ab", 1, segments)[1]).toEqual({ text: "b", ids: ["a"], ends: [] });
    expect(splitText("xy", 6, segments)).toEqual([{ text: "xy", ids: [], ends: [] }]);
  });
  it("puts one button per comment end, outside links", () => {
    const linked: BlockDocument = {
      ...doc,
      blocks: [{ id: ID(1), type: "paragraph", align: "left", runs: [run("앞"), { ...run("링크글자", ["bold"]), link: "https://example.com/" }, run("뒤")] }],
    };
    const items = [
      { id: "in", start: at(1, 1), end: at(1, 3) },
      { id: "over", start: at(1, 0), end: at(1, 5) },
      { id: "after", start: at(1, 4), end: at(1, 6) },
    ];
    const html = renderToStaticMarkup(createElement(BlockRenderer, { content: linked, comments: { items, onOpen: () => {} } }));
    const link = html.match(/<a [^>]*>.*?<\/a>/)![0];
    expect(link).toContain("<mark");
    expect(link).not.toContain("<button");
    expect([...html.matchAll(/data-comment-end="([^"]+)"/g)].map((m) => m[1])).toEqual(["in over", "after"]);
    expect(html).toContain('</a><button type="button" class="comment-button" data-comment-end="in over" aria-label="댓글 2개 열기">');
  });
  it("marks text without changing what is written", () => {
    const text = (html: string) => html.replace(/<br\/?>/g, "\n").replace(/<[^>]+>/g, "");
    const plain = renderToStaticMarkup(createElement(BlockRenderer, { content: doc }));
    const marked = renderToStaticMarkup(
      createElement(BlockRenderer, { content: doc, comments: { items: [{ id: "a", start: at(2, 1), end: at(13, 3) }], activeIds: ["a"], onOpen: () => {} } }),
    );
    expect(text(marked)).toBe(text(plain));
    expect(marked).toContain('<strong><mark class="comment-mark" data-comments="a" data-active="true">😀나</mark></strong>');
  });
  it("leaves no trace on screens without comments (public post, publish preview)", () => {
    const html = renderToStaticMarkup(createElement(BlockRenderer, { content: doc }));
    expect(html).not.toMatch(/data-leaf|comment|<mark/);
  });
});

describe("offsetInLeaf", () => {
  const text = (nodeValue: string): NodeLike => ({ nodeType: 3, nodeName: "#text", nodeValue, childNodes: [] });
  const el = (nodeName: string, ...childNodes: NodeLike[]): NodeLike => ({ nodeType: 1, nodeName, nodeValue: null, childNodes });
  const bold = text("😀나");
  const tail = text("라");
  const br = el("BR");
  const span = el("SPAN", text("다"), br, tail);
  const leaf = el("P", text("가"), el("STRONG", bold), span);

  it("counts text and line breaks before the boundary", () => {
    expect(offsetInLeaf(leaf, bold, 2)).toBe(3);
    expect(offsetInLeaf(leaf, tail, 0)).toBe(6);
    expect(offsetInLeaf(leaf, span, 1)).toBe(5);
    expect(offsetInLeaf(leaf, span, 2)).toBe(6);
    expect(offsetInLeaf(leaf, leaf, 3)).toBe(7);
  });
  it("is null outside the leaf", () => {
    expect(offsetInLeaf(leaf, text("밖"), 0)).toBeNull();
  });
  it("charAt finds the node of every character and is its inverse", () => {
    expect(charAt(leaf, 3)).toEqual({ node: bold, offset: 2 });
    expect(charAt(leaf, 5)).toEqual({ node: br, offset: 0 });
    for (const i of [0, 1, 2, 3, 4, 6]) {
      const found = charAt(leaf, i)!;
      expect(offsetInLeaf(leaf, found.node, found.offset)).toBe(i);
    }
    expect(charAt(leaf, 7)).toBeNull();
    expect(charAt(leaf, -1)).toBeNull();
  });
});

describe("byEnd", () => {
  it("orders by where the range ends, then by where it starts", () => {
    const range = (start: [number, number], end: [number, number]) => ({ start: { blockId: ID(start[0]), offset: start[1] }, end: { blockId: ID(end[0]), offset: end[1] } });
    const long = range([1, 0], [6, 2]);
    const early = range([2, 0], [2, 3]);
    const late = range([6, 1], [6, 2]);
    expect([late, long, early].sort(byEnd(leaves(doc)))).toEqual([early, long, late]);
  });
});
