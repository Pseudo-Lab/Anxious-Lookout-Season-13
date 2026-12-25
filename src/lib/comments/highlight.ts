// #148 본문 글자를 드래그한 것처럼 칠한다(globals.css의 ::highlight(comment-target)). DOM을 바꾸지 않으므로
// 사용자가 고른 선택이 풀리지 않고 줄바꿈도 그대로다. 지원하지 않는 브라우저에서는 칠하지 않는다.

let shared: Set<AbstractRange> | null | undefined;

function highlight(): Set<AbstractRange> | null {
  if (shared !== undefined) return shared;
  const registry = (CSS as { highlights?: unknown }).highlights as Map<string, unknown> | undefined;
  shared = registry && typeof Highlight === "function" ? (new Highlight() as unknown as Set<AbstractRange>) : null;
  if (shared) registry!.set("comment-target", shared);
  return shared;
}

/** 범위들을 칠하고, 그것만 지우는 함수를 돌려준다. 한 화면의 여러 본문이 함께 쓴다. */
export function paint(ranges: readonly Range[]): () => void {
  const set = ranges.length > 0 ? highlight() : null;
  for (const r of ranges) set?.add(r);
  return () => ranges.forEach((r) => set?.delete(r));
}
