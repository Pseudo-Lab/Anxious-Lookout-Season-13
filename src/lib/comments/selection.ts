// #137 화면 선택(DOM Range) → 댓글 위치. BlockRenderer가 댓글 화면에서만 붙이는 data-leaf 요소를 기준으로 센다.
// 글자 수는 renderer와 같은 규칙이다: 텍스트 노드는 그 길이, <br>은 줄바꿈 1글자.

import { rangeFromParts, type AnchorRange, type Leaf } from "./anchor";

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

/**
 * 선택이 걸친 leaf마다 고른 구간을 구해 범위로 만든다. 경계가 leaf 밖(이미지, 다음 블록의 앞 등)이어도
 * 실제로 글자가 선택된 첫·마지막 leaf로 맞춘다. 한쪽 끝이 본문 밖이면(마지막 문단 세 번 누르기 등) 본문 끝까지로 본다.
 */
export function rangeFromSelection(root: Element, selection: Selection | null, list: readonly Leaf[]): AnchorRange | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) && !root.contains(range.endContainer)) return null;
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
