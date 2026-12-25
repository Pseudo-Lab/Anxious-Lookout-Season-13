// #148 댓글이 가리키는 글자를 보이는 곳으로 옮긴다. 이미 일부라도 보이면 화면을 움직이지 않는다.

// 화면 위에 붙은 상단 바에 가려진 줄은 보이지 않는 것으로 친다
const HEADER = 80;
/** 그 안에서만 가로로 스크롤되는 상자(ScrollBox) */
const boxOf = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("pre, .table-scroll") ?? null;

export function reveal(range: Range) {
  const rects = [...range.getClientRects()].filter((r) => r.width > 0);
  if (rects.length === 0) return;
  if (!rects.some((r) => r.bottom > HEADER && r.top < window.innerHeight)) window.scrollBy({ top: rects[0].top - window.innerHeight / 3 });
  const box = boxOf(range.startContainer);
  if (!box || box !== boxOf(range.endContainer)) return;
  const frame = box.getBoundingClientRect();
  const seen = (r: DOMRect) => Math.min(r.right, frame.right) - Math.max(r.left, frame.left) >= Math.min(r.width, 24);
  if (!rects.some(seen)) box.scrollLeft += rects[0].left - frame.left - Math.max(16, (frame.width - rects[0].width) / 2);
}
