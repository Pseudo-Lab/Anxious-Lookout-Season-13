// #137 화면 선택(DOM Range) → 댓글 위치. BlockRenderer가 댓글 화면에서만 붙이는 data-leaf 요소를 기준으로 센다.
// 글자 수는 renderer와 같은 규칙이다: 텍스트 노드는 그 길이, <br>은 줄바꿈 1글자.

import { rangeFromParts, slices, toUtf16, type AnchorRange, type Leaf } from "./anchor";

export const LEAF_ATTR = "data-leaf";

/** 위치 계산에 쓰는 DOM Node의 부분(단위 테스트는 같은 모양의 객체로 한다). */
export interface NodeLike {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  childNodes: ArrayLike<NodeLike>;
}

const TEXT_NODE = 3;

function lengthOf(node: NodeLike): number {
  if (node.nodeType === TEXT_NODE) return node.nodeValue?.length ?? 0;
  if (node.nodeName === "BR") return 1;
  let n = 0;
  for (let i = 0; i < node.childNodes.length; i++) n += lengthOf(node.childNodes[i]);
  return n;
}

/** leaf 안 DOM 경계점(node, offset)의 UTF-16 글자 위치. leaf 밖이면 null. */
export function offsetInLeaf(leaf: NodeLike, node: NodeLike, offset: number): number | null {
  if (leaf === node) {
    if (node.nodeType === TEXT_NODE) return Math.min(offset, lengthOf(node));
    let n = 0;
    for (let i = 0; i < Math.min(offset, node.childNodes.length); i++) n += lengthOf(node.childNodes[i]);
    return n;
  }
  let before = 0;
  for (let i = 0; i < leaf.childNodes.length; i++) {
    const child = leaf.childNodes[i];
    const inner = offsetInLeaf(child, node, offset);
    if (inner !== null) return before + inner;
    before += lengthOf(child);
  }
  return null;
}

/** leaf의 index번째 글자(UTF-16)가 있는 노드와 그 안의 위치. offsetInLeaf의 반대다. 줄바꿈은 그 <br>이고, 글자가 없으면 null. */
export function charAt(leaf: NodeLike, index: number): { node: NodeLike; offset: number } | null {
  if (index < 0 || index >= lengthOf(leaf)) return null;
  if (leaf.nodeType === TEXT_NODE || leaf.nodeName === "BR") return { node: leaf, offset: index };
  let left = index;
  for (let i = 0; i < leaf.childNodes.length; i++) {
    const n = lengthOf(leaf.childNodes[i]);
    if (left < n) return charAt(leaf.childNodes[i], left);
    left -= n;
  }
  return null;
}

/** 저장된 위치 → 화면의 범위(#148). 첫 글자의 앞부터 마지막 글자의 뒤까지다. 본문에 그 글자가 없으면 null. */
export function rangeOf(root: Element, list: readonly Leaf[], range: AnchorRange): Range | null {
  const parts = (slices(list, range) ?? []).filter((s) => s.to > s.from);
  if (parts.length === 0) return null;
  const [first, last] = [parts[0], parts[parts.length - 1]];
  const at = ({ leaf }: { leaf: Leaf }, index: number) => {
    const el = root.querySelector(`[${LEAF_ATTR}="${CSS.escape(leaf.id)}"]`);
    return el && (charAt(el, index) as { node: Node; offset: number } | null);
  };
  const from = at(first, toUtf16(first.leaf.text, first.from));
  const to = at(last, toUtf16(last.leaf.text, last.to) - 1);
  if (!from || !to) return null;
  const out = document.createRange();
  if (from.node.nodeType === TEXT_NODE) out.setStart(from.node, from.offset);
  else out.setStartBefore(from.node);
  if (to.node.nodeType === TEXT_NODE) out.setEnd(to.node, to.offset + 1);
  else out.setEndAfter(to.node);
  return out;
}

/** 범위의 마지막 글자가 있는 줄의 위쪽(화면 좌표). 댓글을 그 줄 옆에 놓는 데 쓴다(#148). */
export function endTop(root: Element, list: readonly Leaf[], range: AnchorRange): number | null {
  const whole = rangeOf(root, list, range);
  if (!whole) return null;
  const last = whole.cloneRange();
  if (last.endContainer.nodeType === TEXT_NODE) last.setStart(last.endContainer, last.endOffset - 1);
  // 줄바꿈이나 접힌 공백으로 끝나면 그 글자의 자리가 없을 수 있다
  const rect = [...last.getClientRects()].at(-1) ?? [...whole.getClientRects()].at(-1);
  return rect ? rect.top : null;
}

/** 두 조각 사이에 댓글 버튼만 있고 건너뛴 글자가 없다. */
function continues(before: Range, after: Range): boolean {
  const gap = document.createRange();
  gap.setStart(before.endContainer, before.endOffset);
  gap.setEnd(after.startContainer, after.startOffset);
  const skipped = gap.cloneContents();
  return skipped.querySelector(".comment-button") !== null && skipped.querySelector("br") === null && skipped.textContent === "";
}

/**
 * 본문에서 고른 범위. Firefox는 한 번에 끈 선택도 글자를 고를 수 없는 댓글 버튼에서 여러 조각으로 나누므로 이어 붙인다.
 * 따로 고른 조각(Ctrl+드래그)은 합치지 않고 본문의 첫 조각만 쓴다.
 */
export function selectedRange(root: Element, selection: Selection | null): Range | null {
  if (!selection || selection.isCollapsed) return null;
  const ranges = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i));
  const first = ranges.findIndex((r) => root.contains(r.startContainer) || root.contains(r.endContainer));
  if (first < 0) return null;
  const whole = ranges[first].cloneRange();
  for (const next of ranges.slice(first + 1)) {
    if (!continues(whole, next)) break;
    whole.setEnd(next.endContainer, next.endOffset);
  }
  return whole;
}

/**
 * 선택이 걸친 leaf마다 고른 구간을 구해 범위로 만든다. 경계가 leaf 밖(이미지, 다음 블록의 앞 등)이어도
 * 실제로 글자가 선택된 첫·마지막 leaf로 맞춘다. 한쪽 끝이 본문 밖이면(마지막 문단 세 번 누르기 등) 본문 끝까지로 본다.
 */
export function rangeFromSelection(root: Element, selection: Selection | null, list: readonly Leaf[]): AnchorRange | null {
  const range = selectedRange(root, selection);
  if (!range) return null;
  const parts: { id: string; from: number; to: number }[] = [];
  for (const el of root.querySelectorAll(`[${LEAF_ATTR}]`)) {
    if (!range.intersectsNode(el)) continue;
    parts.push({
      id: el.getAttribute(LEAF_ATTR)!,
      from: offsetInLeaf(el, range.startContainer, range.startOffset) ?? 0,
      to: offsetInLeaf(el, range.endContainer, range.endOffset) ?? lengthOf(el),
    });
  }
  return rangeFromParts(list, parts);
}
