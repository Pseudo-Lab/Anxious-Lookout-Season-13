// #137 댓글 위치: 블록 문서의 글자 노드(leaf) id + 그 안의 글자 위치. 화면·DOM을 모르는 순수 계산만 둔다.
// 위치 단위는 Unicode 코드 포인트, 범위는 시작 포함·끝 제외다. 화면(DOM·JS 문자열)은 UTF-16이라 경계에서만 바꾼다.

import type { Block, BlockDocument, Run } from "@/lib/blocks/types";

export interface Point {
  blockId: string;
  offset: number;
}
export interface AnchorRange {
  start: Point;
  end: Point;
}
/** 자기 글자를 직접 가진 노드: 문단·소제목·코드, 캡션이 있는 이미지·영상. 목록 항목·칸·단은 안의 문단이 leaf다. */
export interface Leaf {
  id: string;
  text: string;
}

const runsText = (runs: readonly Run[]) => runs.map((r) => r.text).join("");

function collect(blocks: readonly Block[], out: Leaf[]) {
  for (const b of blocks) {
    switch (b.type) {
      case "paragraph":
      case "heading":
        out.push({ id: b.id, text: runsText(b.runs) });
        break;
      case "code":
        out.push({ id: b.id, text: b.text });
        break;
      case "image":
      case "embed":
        if (b.caption.length > 0) out.push({ id: b.id, text: runsText(b.caption) });
        break;
      case "quote":
        collect(b.blocks, out);
        break;
      case "list":
        for (const item of b.items) collect(item.blocks, out);
        break;
      case "table":
        for (const row of b.rows) for (const cell of row.cells) collect(cell.blocks, out);
        break;
      case "columns":
        for (const col of b.columns) collect(col.blocks, out);
        break;
      case "divider":
        break;
    }
  }
}

/** 문서 순서의 글자 노드(표는 행 → 칸, 단은 왼쪽 → 오른쪽). 화면에 그리는 순서와 같다. */
export function leaves(doc: BlockDocument): Leaf[] {
  const out: Leaf[] = [];
  collect(doc.blocks, out);
  return out;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

export const codePointLength = (s: string) => {
  let n = 0;
  for (const ch of s) n += ch ? 1 : 0;
  return n;
};

/** UTF-16 위치 → 코드 포인트 위치. 서로게이트 쌍 가운데면 그 글자의 앞("down") 또는 뒤("up")로 맞춘다. */
export function toCodePoints(text: string, utf16: number, round: "down" | "up" = "down"): number {
  let i = Math.min(Math.max(utf16, 0), text.length);
  if (i > 0 && i < text.length && isHigh(text.charCodeAt(i - 1)) && isLow(text.charCodeAt(i))) i += round === "up" ? 1 : -1;
  return codePointLength(text.slice(0, i));
}

/** 코드 포인트 위치 → UTF-16 위치(범위를 넘으면 끝). */
export function toUtf16(text: string, offset: number): number {
  let i = 0;
  for (let n = 0; n < offset && i < text.length; n++) i += text.codePointAt(i)! > 0xffff ? 2 : 1;
  return i;
}

/** 범위가 leaf마다 차지하는 부분(코드 포인트). 위치가 문서에 없거나 거꾸로면 null. */
export function slices(list: readonly Leaf[], range: AnchorRange): { leaf: Leaf; from: number; to: number }[] | null {
  const a = list.findIndex((l) => l.id === range.start.blockId);
  const b = list.findIndex((l) => l.id === range.end.blockId);
  if (a < 0 || b < a) return null;
  const out = list.slice(a, b + 1).map((leaf, i) => ({
    leaf,
    from: i === 0 ? range.start.offset : 0,
    to: a + i === b ? range.end.offset : codePointLength(leaf.text),
  }));
  const valid = out.every((s) => s.from >= 0 && s.from <= s.to && s.to <= codePointLength(s.leaf.text));
  return valid ? out : null;
}

/** 끝나는 자리의 문서 순서(같으면 시작하는 자리). 댓글을 본문과 같은 순서로 읽히게 한다(#148). */
export function byEnd(list: readonly Leaf[]): (a: AnchorRange, b: AnchorRange) => number {
  const index = new Map(list.map((l, i) => [l.id, i]));
  const point = (a: Point, b: Point) => (index.get(a.blockId) ?? -1) - (index.get(b.blockId) ?? -1) || a.offset - b.offset;
  return (a, b) => point(a.end, b.end) || point(a.start, b.start);
}

/** 범위의 원문: leaf 조각을 줄바꿈 하나로 잇는다. */
export function quoteOf(list: readonly Leaf[], range: AnchorRange): string | null {
  const parts = slices(list, range);
  return parts && parts.map((s) => s.leaf.text.slice(toUtf16(s.leaf.text, s.from), toUtf16(s.leaf.text, s.to))).join("\n");
}

/** 화면에서 고른 leaf별 조각(UTF-16) → 저장할 범위. 양 끝의 빈 조각은 버린다. 공백뿐이면 null. */
export function rangeFromParts(list: readonly Leaf[], parts: readonly { id: string; from: number; to: number }[]): AnchorRange | null {
  const used = parts.filter((p) => p.to > p.from);
  if (used.length === 0) return null;
  const first = used[0];
  const last = used[used.length - 1];
  const textOf = (id: string) => list.find((l) => l.id === id)?.text;
  const firstText = textOf(first.id);
  const lastText = textOf(last.id);
  if (firstText === undefined || lastText === undefined) return null;
  const range: AnchorRange = {
    start: { blockId: first.id, offset: toCodePoints(firstText, first.from, "down") },
    end: { blockId: last.id, offset: toCodePoints(lastText, last.to, "up") },
  };
  const quote = quoteOf(list, range);
  return quote !== null && quote.trim() !== "" ? range : null;
}

/** 본문에 표시할 댓글 */
export interface AnchoredComment extends AnchorRange {
  id: string;
}
/** leaf 글자의 한 구간(UTF-16)과 그 구간을 덮는 댓글들. 겹치는 댓글은 구간을 나눠 모두 담는다. */
export interface Segment {
  from: number;
  to: number;
  ids: string[];
  /** 이 구간에서 끝나는 댓글. 여기 바로 뒤에 댓글을 여는 버튼을 둔다(댓글마다 문서 전체에서 한 번). */
  ends: string[];
}

/** leaf id → 표시 구간(앞에서부터, 서로 겹치지 않음). 문서에 없는 위치의 댓글은 건너뛴다. */
export function segmentsByLeaf(list: readonly Leaf[], comments: readonly AnchoredComment[]): Map<string, Segment[]> {
  const spans = new Map<string, { from: number; to: number; id: string; last: boolean }[]>();
  for (const c of comments) {
    const used = (slices(list, c) ?? []).filter((s) => s.to > s.from);
    used.forEach((s, i) => {
      const span = { from: toUtf16(s.leaf.text, s.from), to: toUtf16(s.leaf.text, s.to), id: c.id, last: i === used.length - 1 };
      spans.set(s.leaf.id, [...(spans.get(s.leaf.id) ?? []), span]);
    });
  }
  const out = new Map<string, Segment[]>();
  for (const [leafId, own] of spans) {
    const cuts = [...new Set(own.flatMap((s) => [s.from, s.to]))].sort((a, b) => a - b);
    const segments: Segment[] = [];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const over = own.filter((s) => s.from <= cuts[i] && s.to >= cuts[i + 1]);
      const ends = over.filter((s) => s.last && s.to === cuts[i + 1]).map((s) => s.id);
      if (over.length > 0) segments.push({ from: cuts[i], to: cuts[i + 1], ids: over.map((s) => s.id), ends });
    }
    out.set(leafId, segments);
  }
  return out;
}

/** text(leaf 안 시작 위치 base)를 표시 구간 경계로 나눈다. 구간 밖 조각은 ids가 비어 있다. */
export function splitText(text: string, base: number, segments: readonly Segment[]): { text: string; ids: string[]; ends: string[] }[] {
  const out: { text: string; ids: string[]; ends: string[] }[] = [];
  let pos = 0;
  for (const s of segments) {
    const from = Math.max(s.from - base, pos);
    const to = Math.min(s.to - base, text.length);
    if (to <= from) continue;
    if (from > pos) out.push({ text: text.slice(pos, from), ids: [], ends: [] });
    out.push({ text: text.slice(from, to), ids: s.ids, ends: to === s.to - base ? s.ends : [] });
    pos = to;
  }
  if (pos < text.length) out.push({ text: text.slice(pos), ids: [], ends: [] });
  return out;
}
