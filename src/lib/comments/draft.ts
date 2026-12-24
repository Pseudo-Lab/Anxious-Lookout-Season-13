import { commentsOn } from "./marks";
import type { PostComment } from "./types";

/**
 * 저장하지 않은 댓글 수정·답글 입력(#137). 시작할 때(또는 바뀐 내용을 확인한 때)의 댓글을 base로 들고 있어,
 * 목록을 다시 읽어도 base의 버전으로만 저장한다. 다른 곳의 변경을 모르는 채 덮어쓰지 않게 한다.
 */
export type CommentDraft = {
  kind: "body" | "reply" | "edit-reply";
  replyId?: string;
  base: PostComment;
  // 시작한 목록. 그 사이 다른 곳에서 해결돼도 입력하던 카드가 사라지지 않는다
  tab: PostComment["state"];
  text: string;
};
export type CommentDrafts = Readonly<Record<string, CommentDraft>>;

/** 고치는 대상의 글자. 새 답글은 "", 대상이 없으면 null. */
export function targetText({ kind, replyId }: Pick<CommentDraft, "kind" | "replyId">, c: PostComment): string | null {
  if (kind === "reply") return "";
  return kind === "body" ? c.body : (c.replies.find((r) => r.id === replyId)?.body ?? null);
}

export const startDraft = (c: PostComment, kind: CommentDraft["kind"], replyId?: string): CommentDraft => ({
  kind, replyId, base: c, tab: c.state, text: targetText({ kind, replyId }, c) ?? "",
});

/** current: 지금 목록의 댓글(없으면 삭제됨). 답글 추가는 버전을 확인하지 않는다(계약 4절). */
export function draftStatus(draft: CommentDraft, current: PostComment | undefined): "ready" | "changed" | "deleted" {
  if (!current || targetText(draft, current) === null) return "deleted";
  return draft.kind !== "reply" && current.version !== draft.base.version ? "changed" : "ready";
}

export type Card = { comment: PostComment; deleted: boolean };

/** 그 버전의 목록에 보일 카드. 입력 중인 댓글은 해결되거나 삭제돼도 시작한 목록에 남는다. */
export function cardsFor(items: readonly PostComment[], drafts: CommentDrafts, versionId: string, tab: PostComment["state"]): Card[] {
  const here = commentsOn(items, versionId).filter((c) => (drafts[c.id]?.tab ?? c.state) === tab).map((comment) => ({ comment, deleted: false }));
  const lost = Object.values(drafts).filter((d) => d.base.anchor.versionId === versionId && d.tab === tab && !items.some((c) => c.id === d.base.id));
  return [...here, ...lost.map((d) => ({ comment: d.base, deleted: true }))];
}

/** 화면에 없는 버전의 댓글에 쓰던 입력(#139). 새 버전이 저장돼 그 버전의 목록이 사라져도 입력을 잃지 않게 따로 보인다. */
export function strayCards(items: readonly PostComment[], drafts: CommentDrafts, shownVersionIds: readonly string[]): Card[] {
  return Object.values(drafts)
    .filter((d) => !shownVersionIds.includes(d.base.anchor.versionId))
    .map((d) => {
      const comment = items.find((c) => c.id === d.base.id);
      return { comment: comment ?? d.base, deleted: !comment };
    });
}
