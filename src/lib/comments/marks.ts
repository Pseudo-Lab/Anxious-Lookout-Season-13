import type { AnchoredComment } from "./anchor";
import type { PostComment } from "./types";

/** 그 버전에 단 댓글(#139). 다른 버전으로 넘어가지 않는다. */
export const commentsOn = (comments: readonly PostComment[], versionId: string) => comments.filter((c) => c.anchor.versionId === versionId);
export const openCount = (comments: readonly PostComment[], versionId: string) => commentsOn(comments, versionId).filter((c) => c.state === "open").length;

/** 이 버전의 본문에 표시할 열린 댓글. 언제나 단 자리에 표시한다. */
export const marksFor = (comments: readonly PostComment[], versionId: string): AnchoredComment[] =>
  commentsOn(comments, versionId)
    .filter((c) => c.state === "open")
    .map(({ id, anchor: { start, end } }) => ({ id, start, end }));
