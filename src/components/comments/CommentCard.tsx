"use client";

import ErrorNotice from "@/components/research/ErrorNotice";
import Notice from "@/components/research/Notice";
import type { FetchResult } from "@/lib/api/client";
import { addReply, commentErrorMessage, deleteComment, deleteReply, editComment, editReply, isStale, reasonMessage, setResolved } from "@/lib/comments/api";
import { draftStatus, startDraft, targetText } from "@/lib/comments/draft";
import type { CommentReply, PostComment } from "@/lib/comments/types";
import type { MutationContext } from "@/lib/research/api";
import { formatDateTime } from "@/lib/research/format";
import CommentForm from "./CommentForm";
import CommentQuote from "./CommentQuote";
import type { CommentStore } from "./usePostComments";

export const cardId = (commentId: string) => `comment-${commentId}`;

const action = "text-stone-500 hover:text-stone-800 disabled:opacity-50";

export default function CommentCard({
  comment: c,
  deleted,
  store,
  active,
  readOnly,
  showVersion = false,
  beside,
  onActivate,
  onLocate,
  onSaved,
}: {
  comment: PostComment;
  // 입력하는 사이 다른 곳에서 삭제됨. 입력만 남겨 보인다
  deleted: boolean;
  store: CommentStore;
  active: boolean;
  readOnly: boolean;
  // 자기 글자 옆에 놓인다(#148). 자리는 useMargin이 정한다
  beside: boolean;
  // 카드를 누름. reveal이면 가리키는 글자가 보이게 한다(버튼이나 입력칸을 눌렀으면 화면을 옮기지 않는다)
  onActivate?: (reveal: boolean) => void;
  // 본문의 그 자리로 이동. 표시된 자리가 없으면 넘기지 않는다
  onLocate?: () => void;
  // 다른 버전의 목록에 섞여 보일 때 어느 버전의 댓글인지 알린다(#139)
  showVersion?: boolean;
  // 입력을 저장한 뒤. 저장하는 사이 이 카드가 화면에서 빠졌어도 부르고, 댓글이 삭제됐으면 부르지 않는다
  onSaved: (comment: PostComment) => void;
}) {
  const { busy, failure } = store.requestOf(c.id);
  const draft = store.drafts[c.id] ?? null;
  const status = draft && draftStatus(draft, deleted ? undefined : c);
  // 입력 중에는 다른 동작으로 입력이 닫히거나 댓글 버전이 오르지 않게 한다
  const locked = busy || draft !== null;

  async function send<T>(name: string, base: PostComment, fn: (ctx: MutationContext) => Promise<FetchResult<T>>, done: (data: T) => void) {
    // 응답이 늦게 와서 이 카드가 이미 사라졌어도 결과는 store에 반영된다
    const res = await store.send(base.id, `post-comment:${base.id}:${base.version}:${name}`, fn);
    if (res?.ok) {
      store.setDraft(base.id, null);
      done(res.data);
    } else if (res && isStale(res.failure)) void store.reload();
  }
  function close() {
    store.clearFailure(c.id);
    store.setDraft(c.id, null);
  }
  function remove() {
    const replies = c.replies.length > 0 ? ` 답글 ${c.replies.length}개도 함께 삭제됩니다.` : "";
    if (window.confirm(`이 댓글을 삭제할까요?${replies}`)) void send("delete", c, (ctx) => deleteComment(c, ctx), () => store.remove(c.id));
  }
  function removeReply(r: CommentReply) {
    if (window.confirm("이 답글을 삭제할까요?")) void send(`reply-delete:${r.id}`, c, (ctx) => deleteReply(c, r.id, ctx), store.put);
  }
  function save(text: string) {
    if (!draft) return;
    const { kind, replyId = "", base } = draft;
    void send(
      `${kind}:${replyId}:${text}`,
      base,
      (ctx) => (kind === "body" ? editComment(base, text, ctx) : kind === "reply" ? addReply(base, text, ctx) : editReply(base, replyId, text, ctx)),
      (saved) => {
        if (store.put(saved)) onSaved(saved);
      }
    );
  }

  const now = draft && !deleted ? targetText(draft, c) : null;
  const form = draft && (
    <div className="space-y-2">
      {status === "changed" && (
        <>
          <Notice tone="warn">{reasonMessage("comment_version")}</Notice>
          {now !== targetText(draft, draft.base) && <blockquote className="whitespace-pre-wrap break-words border-l-2 border-stone-300 pl-3 text-stone-900">{now}</blockquote>}
          <button
            type="button"
            onClick={() => {
              store.clearFailure(c.id);
              store.openDraft(c.id, { ...draft, base: c });
            }}
            className="font-medium text-indigo-600 hover:text-indigo-800"
          >
            이어서 수정
          </button>
        </>
      )}
      {status === "deleted" && <Notice tone="warn">{deleted ? "삭제된 댓글입니다." : "삭제된 답글입니다."}</Notice>}
      <CommentForm
        // 바뀐 내용을 확인하면 입력을 유지한 채 다시 초점을 준다
        key={draft.base.version}
        label={{ body: "댓글 수정", reply: "답글", "edit-reply": "답글 수정" }[draft.kind]}
        submitLabel={draft.kind === "reply" ? "답글 달기" : "저장"}
        initial={draft.text}
        original={targetText(draft, draft.base) ?? ""}
        busy={busy}
        blocked={status !== "ready"}
        takeFocus={() => store.takeFocus(c.id)}
        onChange={(text) => store.setDraft(c.id, { ...draft, text })}
        onSubmit={save}
        onCancel={close}
      />
    </div>
  );
  return (
    <li
      id={cardId(c.id)}
      tabIndex={-1}
      data-active={active || undefined}
      onClick={(e) => {
        const control = (e.target as Element).closest("button, textarea") !== null;
        // 댓글의 글자를 드래그해 고른 것은 누른 것이 아니다
        if (control || window.getSelection()?.isCollapsed !== false) onActivate?.(!control);
      }}
      className={`comment-card space-y-3 rounded-lg bg-white p-4 text-sm ring-1 ring-stone-200 focus:outline-none data-active:ring-2 data-active:ring-amber-600 ${beside ? "absolute inset-x-0" : ""}`}
    >
      <div className="space-y-1">
        {showVersion && <p className="text-xs text-stone-500">v{c.anchor.versionNumber}</p>}
        <CommentQuote text={c.anchor.quote} compact={beside} onLocate={onLocate} />
      </div>

      {draft?.kind === "body" ? (
        form
      ) : (
        <div className="space-y-1">
          <p className="whitespace-pre-wrap break-words text-stone-900">{c.body}</p>
          <div className="flex flex-wrap items-center gap-x-3 text-xs">
            <time dateTime={c.createdAt} className="text-stone-500">
              {formatDateTime(c.createdAt)}
            </time>
            {!readOnly && (
              <>
                <button type="button" onClick={() => store.openDraft(c.id, startDraft(c, "body"))} disabled={locked} className={action}>
                  수정
                </button>
                <button type="button" onClick={remove} disabled={locked} className={action}>
                  삭제
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {c.replies.length > 0 && (
        <ul aria-label="답글" className="space-y-3 border-l border-stone-200 pl-3">
          {c.replies.map((r) => (
            <li key={r.id} className="space-y-1">
              {draft?.kind === "edit-reply" && draft.replyId === r.id ? (
                form
              ) : (
                <>
                  <p className="whitespace-pre-wrap break-words text-stone-900">{r.body}</p>
                  <div className="flex flex-wrap items-center gap-x-3 text-xs">
                    {r.author === "agent" && <span className="rounded-full bg-indigo-50 px-2 py-0.5 font-medium text-indigo-700">에이전트</span>}
                    <time dateTime={r.createdAt} className="text-stone-500">
                      {formatDateTime(r.createdAt)}
                    </time>
                    {!readOnly && (
                      <>
                        {r.author === "human" && (
                          <button type="button" onClick={() => store.openDraft(c.id, startDraft(c, "edit-reply", r.id))} disabled={locked} aria-label="답글 수정" className={action}>
                            수정
                          </button>
                        )}
                        <button type="button" onClick={() => removeReply(r)} disabled={locked} aria-label="답글 삭제" className={action}>
                          삭제
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {draft?.kind === "edit-reply" && !c.replies.some((r) => r.id === draft.replyId) && form}

      {c.resolved && (
        <p className="text-xs text-emerald-800">
          해결{c.resolved.by === "agent" && " · 에이전트"}
          {c.resolved.versionNumber !== null && ` · v${c.resolved.versionNumber}`} · {formatDateTime(c.resolved.at)}
        </p>
      )}
      {failure && !(isStale(failure) && status && status !== "ready") && <ErrorNotice failure={failure} describe={commentErrorMessage} />}
      {draft?.kind === "reply"
        ? form
        : !readOnly && (
            <div className="flex gap-4 font-medium">
              <button type="button" onClick={() => store.openDraft(c.id, startDraft(c, "reply"))} disabled={locked} className="text-indigo-600 hover:text-indigo-800 disabled:opacity-50">
                답글
              </button>
              <button
                type="button"
                onClick={() => void send(c.state === "open" ? "resolve" : "reopen", c, (ctx) => setResolved(c, c.state === "open", ctx), store.put)}
                disabled={locked}
                className="text-indigo-600 hover:text-indigo-800 disabled:opacity-50"
              >
                {c.state === "open" ? "해결" : "다시 열기"}
              </button>
            </div>
          )}
    </li>
  );
}
