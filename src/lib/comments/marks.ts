import { wholeLeaf, type AnchoredComment, type Leaf } from "./anchor";
import type { PostComment } from "./types";

/**
 * 이 버전의 본문에 표시할 열린 댓글(#137 F2). 최신 버전은 서버 판정 위치(내용이 바뀐 댓글은 남은 블록 전체),
 * 이전 버전은 그 버전에 단 댓글만 단 당시 위치로 표시한다.
 */
export function marksFor(comments: readonly PostComment[], versionId: string, list: readonly Leaf[]): AnchoredComment[] {
  const out: AnchoredComment[] = [];
  for (const c of comments) {
    if (c.state !== "open") continue;
    const { anchor, position } = c;
    if (position.versionId === versionId) {
      const ranges = position.state === "same" ? [{ start: position.start, end: position.end }] : position.blockIds.flatMap((id) => wholeLeaf(list, id) ?? []);
      if (ranges.length > 0) out.push({ id: c.id, ranges });
    } else if (anchor.versionId === versionId) {
      out.push({ id: c.id, ranges: [{ start: anchor.start, end: anchor.end }] });
    }
  }
  return out;
}
