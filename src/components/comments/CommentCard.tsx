"use client";

import { useState } from "react";
import ErrorNotice from "@/components/research/ErrorNotice";
import type { FetchFailure, FetchResult } from "@/lib/api/client";
import { addReply, commentErrorMessage, deleteComment, deleteReply, editComment, editReply, isStale, setResolved } from "@/lib/comments/api";
import type { CommentReply, PostComment } from "@/lib/comments/types";
import type { MutationContext } from "@/lib/research/api";
import { formatDateTime } from "@/lib/research/format";
import { useMutation } from "@/lib/research/hooks";
import CommentForm from "./CommentForm";
import type { CommentStore } from "./usePostComments";

export const cardId = (commentId: string) => `comment-${commentId}`;

const POSITION_LABEL = { same: null, changed: "내용이 바뀜", missing: "위치를 찾을 수 없음" } as const;
const action = "text-stone-500 hover:text-stone-800 disabled:opacity-50";

type Editing = { kind: "body" } | { kind: "reply" } | { kind: "edit-reply"; id: string } | null;

export default function CommentCard({
  comment: c,
  store,
  active,
  readOnly,
  onLocate,
}: {
  comment: PostComment;
  store: CommentStore;
  active: boolean;
  readOnly: boolean;
  // 본문의 그 자리로 이동. 표시된 자리가 없으면 넘기지 않는다
  onLocate?: () => void;
}) {
  const { run, busy } = useMutation();
  const [editing, setEditing] = useState<Editing>(null);
  const [failure, setFailure] = useState<FetchFailure | null>(null);

  async function send<T>(name: string, fn: (ctx: MutationContext) => Promise<FetchResult<T>>, done: (data: T) => void) {
    const res = await run(`post-comment:${c.id}:${c.version}:${name}`, fn);
    if (res.ok) {
      setFailure(null);
      setEditing(null);
      done(res.data);
    } else {
      setFailure(res.failure);
      if (isStale(res.failure)) void store.reload();
    }
  }
  const change = (name: string, fn: (ctx: MutationContext) => Promise<FetchResult<PostComment>>) => void send(name, fn, store.put);
  function remove() {
    const replies = c.replies.length > 0 ? ` 답글 ${c.replies.length}개도 함께 삭제됩니다.` : "";
    if (window.confirm(`이 댓글을 삭제할까요?${replies}`)) void send("delete", (ctx) => deleteComment(c, ctx), () => store.remove(c.id));
  }
  function removeReply(r: CommentReply) {
    if (window.confirm("이 답글을 삭제할까요?")) change(`reply-delete:${r.id}`, (ctx) => deleteReply(c, r.id, ctx));
  }

  const position = POSITION_LABEL[c.position.state];
  const quote = <span className="line-clamp-3 whitespace-pre-line break-words">{c.anchor.quote}</span>;
  return (
    <li
      id={cardId(c.id)}
      tabIndex={-1}
      data-active={active || undefined}
      className="comment-card space-y-3 rounded-lg bg-white p-4 text-sm ring-1 ring-stone-200 focus:outline-none data-active:ring-2 data-active:ring-amber-600"
    >
      <div className="space-y-1">
        <p className="text-xs text-stone-500">
          v{c.anchor.versionNumber}
          {position && <span className="font-medium text-amber-800"> · {position}</span>}
        </p>
        <blockquote className="border-l-2 border-amber-600 pl-3 text-stone-600">
          {onLocate ? (
            <button type="button" onClick={onLocate} title="본문에서 보기" className="block w-full text-left hover:text-stone-900">
              {quote}
            </button>
          ) : (
            quote
          )}
        </blockquote>
      </div>

      {editing?.kind === "body" ? (
        <CommentForm label="댓글 수정" submitLabel="저장" initial={c.body} busy={busy} onSubmit={(body) => change(`edit:${body}`, (ctx) => editComment(c, body, ctx))} onCancel={() => setEditing(null)} />
      ) : (
        <div className="space-y-1">
          <p className="whitespace-pre-wrap break-words text-stone-900">{c.body}</p>
          <div className="flex flex-wrap items-center gap-x-3 text-xs">
            <time dateTime={c.createdAt} className="text-stone-500">
              {formatDateTime(c.createdAt)}
            </time>
            {!readOnly && (
              <>
                <button type="button" onClick={() => setEditing({ kind: "body" })} disabled={busy} className={action}>
                  수정
                </button>
                <button type="button" onClick={remove} disabled={busy} className={action}>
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
              {editing?.kind === "edit-reply" && editing.id === r.id ? (
                <CommentForm
                  label="답글 수정"
                  submitLabel="저장"
                  initial={r.body}
                  busy={busy}
                  onSubmit={(body) => change(`reply-edit:${r.id}:${body}`, (ctx) => editReply(c, r.id, body, ctx))}
                  onCancel={() => setEditing(null)}
                />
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
                          <button type="button" onClick={() => setEditing({ kind: "edit-reply", id: r.id })} disabled={busy} aria-label="답글 수정" className={action}>
                            수정
                          </button>
                        )}
                        <button type="button" onClick={() => removeReply(r)} disabled={busy} aria-label="답글 삭제" className={action}>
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

      {c.resolved && (
        <p className="text-xs text-emerald-800">
          해결{c.resolved.by === "agent" && " · 에이전트"}
          {c.resolved.versionNumber !== null && ` · v${c.resolved.versionNumber}`} · {formatDateTime(c.resolved.at)}
        </p>
      )}
      {failure && <ErrorNotice failure={failure} describe={commentErrorMessage} />}
      {!readOnly &&
        (editing?.kind === "reply" ? (
          <CommentForm label="답글" submitLabel="답글 달기" busy={busy} onSubmit={(body) => change(`reply:${body}`, (ctx) => addReply(c, body, ctx))} onCancel={() => setEditing(null)} />
        ) : (
          <div className="flex gap-4 font-medium">
            <button type="button" onClick={() => setEditing({ kind: "reply" })} disabled={busy} className="text-indigo-600 hover:text-indigo-800 disabled:opacity-50">
              답글
            </button>
            <button
              type="button"
              onClick={() => change(c.state === "open" ? "resolve" : "reopen", (ctx) => setResolved(c, c.state === "open", ctx))}
              disabled={busy}
              className="text-indigo-600 hover:text-indigo-800 disabled:opacity-50"
            >
              {c.state === "open" ? "해결" : "다시 열기"}
            </button>
          </div>
        ))}
    </li>
  );
}
