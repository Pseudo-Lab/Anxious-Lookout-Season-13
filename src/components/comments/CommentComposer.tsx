"use client";

import ErrorNotice from "@/components/research/ErrorNotice";
import Notice from "@/components/research/Notice";
import { codePointLength } from "@/lib/comments/anchor";
import { commentErrorMessage, createComment, reasonMessage } from "@/lib/comments/api";
import { COMMENT_LIMITS, type PostComment } from "@/lib/comments/types";
import type { CommentTarget } from "./CommentableBody";
import CommentForm from "./CommentForm";
import type { CommentStore } from "./usePostComments";

const SCOPE = "new";

/** 새 댓글 작성(#137 F1). 본문 어디에서 골랐든 보이도록 화면 아래에 붙인다. */
export default function CommentComposer({
  postId,
  target,
  store,
  onCreated,
  onClose,
}: {
  postId: string;
  target: CommentTarget;
  store: CommentStore;
  // 저장한 뒤. 목록에는 이미 반영했다
  onCreated: (comment: PostComment) => void;
  onClose: () => void;
}) {
  const { busy, failure } = store.requestOf(SCOPE);
  const over = codePointLength(target.quote) > COMMENT_LIMITS.quote ? "quote_too_long" : target.blocks > COMMENT_LIMITS.blocks ? "too_many_blocks" : null;

  async function save(body: string) {
    const { versionId, start, end, quote } = target;
    const input = { versionId, start, end, quote, body };
    const mark = store.readMark();
    const res = await store.send(SCOPE, `post-comment:create:${postId}:${JSON.stringify(input)}`, (ctx) => createComment(postId, input, ctx));
    if (!res?.ok) return;
    store.add(res.data, mark);
    onCreated(res.data);
  }
  return (
    <section aria-label="새 댓글" className="fixed inset-x-0 bottom-0 z-40 mx-auto max-w-2xl space-y-3 rounded-t-xl bg-white p-4 shadow-2xl ring-1 ring-stone-300">
      <blockquote className="line-clamp-3 whitespace-pre-line break-words border-l-2 border-amber-600 pl-3 text-sm text-stone-600">{target.quote}</blockquote>
      {over && <Notice tone="warn">{reasonMessage(over)}</Notice>}
      {failure && <ErrorNotice failure={failure} prefix="댓글을 저장하지 못했습니다." describe={commentErrorMessage} />}
      <CommentForm
        label="댓글"
        submitLabel="댓글 달기"
        busy={busy}
        blocked={over !== null}
        onSubmit={(body) => void save(body)}
        onCancel={() => {
          store.clearFailure(SCOPE);
          onClose();
        }}
      />
    </section>
  );
}
