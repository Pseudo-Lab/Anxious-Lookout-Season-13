"use client";

import { useCallback, useEffect, useRef } from "react";
import { listComments } from "@/lib/comments/api";
import type { PostComment, PostCommentList } from "@/lib/comments/types";
import { useLoad } from "@/lib/research/hooks";

/** 글 하나의 댓글 전체(#137). 쓰기 응답은 목록에 바로 반영하고, 판정 기준 버전이 달라졌으면 목록을 다시 읽는다. */
export function usePostComments(postId: string) {
  const { result, refreshFailure, reload, setResult } = useLoad(`post-comments:${postId}`, () => listComments(postId));
  // 요청 둘이 겹쳐 끝나도 앞 결과를 잃지 않게 마지막 목록을 기억한다
  const list = useRef<PostCommentList | null>(null);
  useEffect(() => {
    list.current = result?.ok ? result.data : null;
  }, [result]);

  const update = useCallback(
    (change: (items: PostComment[]) => PostComment[]) => {
      if (!list.current) return;
      const next = { ...list.current, items: change(list.current.items) };
      list.current = next;
      setResult({ ok: true, status: 200, data: next });
    },
    [setResult]
  );
  const put = useCallback(
    (comment: PostComment) => {
      const latest = list.current?.latestVersion.id;
      update((items) => (items.some((c) => c.id === comment.id) ? items.map((c) => (c.id === comment.id ? comment : c)) : [...items, comment]));
      if (latest !== comment.position.versionId) void reload();
    },
    [update, reload]
  );
  const remove = useCallback((id: string) => update((items) => items.filter((c) => c.id !== id)), [update]);

  return { list: result?.ok ? result.data : null, failure: result && !result.ok ? result.failure : refreshFailure, reload, put, remove };
}
export type CommentStore = ReturnType<typeof usePostComments>;
