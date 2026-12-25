// #148 본문에서 시작한 드래그가 옆(댓글·여백)으로 벗어나도 그 줄의 끝까지만 고르게 한다. 브라우저는 벗어난 자리에서
// 가까운 글자를 옆 댓글에서 찾아 문서 끝까지 고른다. 옆자리는 globals.css의 data-selecting이 본문의 것으로 만들어 막고,
// 그 바깥은 여기서 선택의 끝을 되돌린다.

type Caret = { node: Node; offset: number } | null;
function caretAt(x: number, y: number): Caret {
  const position = document.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = document.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

/** 드래그를 시작할 때 부른다. 손을 떼면 스스로 끝난다. */
export function holdDrag(root: HTMLElement, start: { x: number; y: number }) {
  let { x, y } = start;
  const fix = () => {
    const box = root.getBoundingClientRect();
    if ((x >= box.left && x <= box.right) || y < box.top || y > box.bottom) return;
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !root.contains(selection.anchorNode)) return;
    const at = caretAt(Math.min(Math.max(x, box.left + 1), box.right - 1), y);
    if (!at || !root.contains(at.node) || (selection.focusNode === at.node && selection.focusOffset === at.offset)) return;
    selection.extend(at.node, at.offset);
  };
  const onMove = (e: PointerEvent) => ({ clientX: x, clientY: y } = e);
  const html = document.documentElement;
  const done = () => {
    fix();
    html.removeAttribute("data-selecting");
    document.removeEventListener("selectionchange", fix);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", done);
    window.removeEventListener("pointercancel", done);
  };
  html.setAttribute("data-selecting", "");
  document.addEventListener("selectionchange", fix);
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", done);
  window.addEventListener("pointercancel", done);
}
