"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listComments } from "@/lib/comments/api";
import type { CommentDraft, CommentDrafts } from "@/lib/comments/draft";
import { createReread, putComment } from "@/lib/comments/list";
import type { PostComment, PostCommentList } from "@/lib/comments/types";
import { useLoad } from "@/lib/research/hooks";
import { useCommentRequests } from "./useCommentRequests";

/** 글 하나의 모든 버전의 댓글(#137). 쓰기 응답은 목록에 바로 반영한다. 버전별로 나누는 것은 화면이 한다(#139). */
export function usePostComments(postId: string) {
  const { result, refreshFailure, reloadResult, setResult } = useLoad(`post-comments:${postId}`, () => listComments(postId));
  const { reread: reload, mark: readMark } = useMemo(() => createReread(reloadResult), [reloadResult]);
  // 요청 둘이 겹쳐 끝나도 앞 결과를 잃지 않게 마지막 목록을 기억한다
  const list = useRef<PostCommentList | null>(null);
  useEffect(() => {
    list.current = result?.ok ? result.data : null;
  }, [result]);

  const update = useCallback(
    (change: (prev: PostCommentList) => PostCommentList) => {
      if (!list.current) return;
      const next = change(list.current);
      list.current = next;
      setResult({ ok: true, status: 200, data: next });
    },
    [setResult]
  );
  /** 이미 있던 댓글의 쓰기 응답. 목록에 남아 있으면 true, 그 사이 삭제됐으면 false. */
  const put = useCallback(
    (comment: PostComment) => {
      update((prev) => putComment(prev, comment));
      return list.current?.items.some((c) => c.id === comment.id) ?? false;
    },
    [update]
  );
  /**
   * 새 댓글. mark는 보내기 전의 readMark(). 그 뒤 목록을 읽었으면 이 댓글이 없는 이유가 삭제인지 알 수 없으므로
   * 넣지 않고 다시 읽는다.
   */
  const add = useCallback(
    (comment: PostComment, mark: number) => {
      const unread = readMark() === mark;
      update((prev) => putComment(prev, comment, unread));
      if (!unread) void reload();
    },
    [update, reload, readMark]
  );
  const remove = useCallback((id: string) => update((prev) => ({ ...prev, items: prev.items.filter((c) => c.id !== id) })), [update]);

  const requests = useCommentRequests();
  // 카드가 다시 그려지거나 목록에서 빠져도 입력을 잃지 않게 여기 둔다(댓글마다 하나)
  const [drafts, setDrafts] = useState<CommentDrafts>({});
  const setDraft = useCallback(
    (id: string, draft: CommentDraft | null) =>
      setDrafts((prev) => {
        if (draft) return { ...prev, [id]: draft };
        const next = { ...prev };
        delete next[id];
        return next;
      }),
    []
  );
  // 사용자가 방금 연 입력만 초점을 받는다. 입력하던 카드가 다른 목록으로 옮겨 그려질 때는 화면을 움직이지 않는다
  const opened = useRef<string | null>(null);
  const openDraft = useCallback(
    (id: string, draft: CommentDraft) => {
      opened.current = id;
      setDraft(id, draft);
    },
    [setDraft]
  );
  const takeFocus = useCallback((id: string) => {
    if (opened.current !== id) return false;
    opened.current = null;
    return true;
  }, []);

  return { list: result?.ok ? result.data : null, failure: result && !result.ok ? result.failure : refreshFailure, reload, readMark, put, add, remove, drafts, setDraft, openDraft, takeFocus, ...requests };
}
export type CommentStore = ReturnType<typeof usePostComments>;
