"use client";

import { useEffect, useRef, useState } from "react";
import type { FetchFailure } from "@/lib/api/client";
import Link from "next/link";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { archivePost, getPost, getPostDraftOf, getPostVersion, listPostVersions } from "@/lib/posts/api";
import { postErrorMessage } from "@/lib/posts/errors";
import type { Post, PostDraft, PostText, PostVersion } from "@/lib/posts/types";
import { textOf } from "@/lib/posts/usePostDraft";
import { useLoad, useMutation } from "@/lib/research/hooks";
import { formatDateTime } from "@/lib/research/format";
import ErrorNotice from "@/components/research/ErrorNotice";
import Notice from "@/components/research/Notice";
import BodyDiff from "@/components/blocks/BodyDiff";
import CommentableBody, { type CommentTarget } from "@/components/comments/CommentableBody";
import { cardId } from "@/components/comments/CommentCard";
import CommentComposer from "@/components/comments/CommentComposer";
import CommentPanel, { type CommentTab } from "@/components/comments/CommentPanel";
import { usePostComments } from "@/components/comments/usePostComments";
import { commentErrorMessage } from "@/lib/comments/api";
import type { PostComment } from "@/lib/comments/types";
import { VersionHistoryView, type VersionSource } from "@/components/research/VersionHistory";
import PostEditor from "@/components/posts/PostEditor";
import PostMetaDiff from "@/components/posts/PostMetaDiff";
import PublishPanel from "@/components/posts/PublishPanel";
import TagBadge from "@/components/posts/TagBadge";

// #37: 글의 보관(archive API)은 되돌리는 화면이 없어 사용자에게는 삭제와 같으므로 '삭제'라고 부른다.
// 동작은 그대로다(발행 해제 + 내 글 목록에서 숨김). 끝나면 이 화면에서 완료와 목록 링크를 보인다(글을 다시 불러와 삭제 상태로).
function DeletePost({ post, onDeleted }: { post: Post; onDeleted: () => void }) {
  const { run, busy } = useMutation();
  const [failure, setFailure] = useState<FetchFailure | null>(null);
  async function remove() {
    const pub = post.publication ? " 발행 중인 글이라 발행도 함께 취소됩니다." : " 발행 중이었다면 발행도 함께 취소됩니다.";
    if (!window.confirm(`이 글을 삭제할까요? 내 글 목록에서 사라지고 더 이상 수정·발행할 수 없습니다.${pub}`)) return;
    const res = await run(`post:archive:${post.id}:${post.version}`, (ctx) => archivePost(post.id, post.version, ctx));
    if (res.ok) onDeleted();
    else setFailure(res.failure);
  }
  return (
    <>
      {/* #119 O5: 파괴적 동작은 붉은 테두리로 구분하고 '내용 수정'과 떨어뜨린다(오른쪽 끝) */}
      <button
        onClick={() => void remove()}
        disabled={busy}
        className="rounded-lg border border-red-200 px-3 py-1 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50"
      >
        삭제
      </button>
      {failure && <ErrorNotice failure={failure} prefix="삭제하지 못했습니다." describe={postErrorMessage} />}
    </>
  );
}

const LIST_HREF = "/write/";

const versionMeta = (v: PostVersion) => (
  <p className="text-xs text-stone-500">
    {v.tags.length > 0 && `태그 ${v.tags.join(", ")} · `}연결 문서 {v.documentIds.length}개 · 자료 {v.materialIds.length}개
  </p>
);

const NO_COMMENTS: PostComment[] = [];

export default function PostDetail({ id }: { id: string }) {
  const { result, refreshFailure, reload, setResult } = useLoad(`post:${id}`, () => getPost(id));
  const draftLoad = useLoad(`post-draft:${id}`, () => getPostDraftOf(id));
  const [editing, setEditing] = useState<{ draft: PostDraft | null; seed?: PostText } | null>(null);
  const [opening, setOpening] = useState(false);
  const [deleted, setDeleted] = useState(false);
  // #137 댓글. 조회가 실패해도(적용 전 503 등) 글 화면은 그대로 보인다.
  const comments = usePostComments(id);
  const [target, setTarget] = useState<CommentTarget | null>(null);
  const [activeIds, setActiveIds] = useState<string[]>([]);
  const [tab, setTab] = useState<CommentTab>("open");
  const latestBody = useRef<HTMLDivElement>(null);
  // 댓글 모음에서 초점을 옮길 카드. 목록에 그려진 뒤에 옮긴다
  const [focusCard, setFocusCard] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (focusCard) document.getElementById(cardId(focusCard.id))?.focus();
  }, [focusCard]);

  // 댓글 위치는 최신 버전 기준이다. 화면의 글과 기준이 다르면 뒤처진 쪽을 한 번 다시 읽는다(편집 중에는 글을 바꾸지 않는다).
  const shown = result?.ok ? result.data.latestVersion : null;
  const based = comments.list?.latestVersion ?? null;
  const synced = useRef("");
  const reloadComments = comments.reload;
  useEffect(() => {
    if (!shown || !based || shown.id === based.id) return;
    const pair = `${shown.id}:${based.id}`;
    if (synced.current === pair) return;
    if (based.number > shown.number) {
      if (editing) return;
      synced.current = pair;
      void reload();
    } else {
      synced.current = pair;
      void reloadComments();
    }
  }, [shown, based, editing, reload, reloadComments]);
  // #119 A3: 공개 글 탭(글 제목만)과 구분되게 "· 내 글"
  useDocumentTitle(result?.ok ? `${result.data.latestVersion.title || "(제목 없음)"} · 내 글` : null);

  if (!result) return <p className="text-sm text-stone-500">불러오는 중...</p>;
  if (!result.ok) return <ErrorNotice failure={result.failure} prefix="글을 불러오지 못했습니다." describe={postErrorMessage} />;
  const p = result.data;
  const v = p.latestVersion;
  const activeDraft = draftLoad.result?.ok ? draftLoad.result.data.draft : null;

  async function openEditor(seed?: PostText) {
    setOpening(true);
    const r = await getPostDraftOf(p.id);
    setOpening(false);
    setEditing({ draft: r.ok ? r.data.draft : null, seed });
  }
  function finish(post?: Post) {
    if (post) setResult({ ok: true, status: 200, data: post });
    setEditing(null);
    void draftLoad.reload();
  }

  const items = comments.list?.items ?? NO_COMMENTS;
  function openComments(ids: string[]) {
    setTab("open");
    setActiveIds(ids);
    setFocusCard({ id: ids[0] });
  }
  function locate(c: PostComment) {
    if (editing || c.state !== "open" || c.position.versionId !== v.id || c.position.state === "missing") return undefined;
    return () => {
      setActiveIds([c.id]);
      latestBody.current?.querySelector<HTMLElement>(`[data-comment-end~="${CSS.escape(c.id)}"]`)?.focus();
    };
  }
  // 목록을 받은 뒤에만 새 댓글을 단다. 작성 중에는 다른 글자를 골라도 대상을 바꾸지 않는다
  const start = comments.list && !p.archived && !target ? setTarget : undefined;
  const commentable = (version: PostVersion) => (
    <CommentableBody content={version.content} versionId={version.id} comments={items} activeIds={activeIds} onOpen={openComments} onStart={start} />
  );

  const source: VersionSource<PostVersion> = {
    key: `post:${p.id}`,
    list: (cursor) => listPostVersions(p.id, cursor),
    get: (versionId) => getPostVersion(p.id, versionId),
    meta: versionMeta,
    metaDiff: (before, after) => <PostMetaDiff before={before} after={after} />,
    ownImages: true,
    body: commentable,
    bodyDiff: (before, after) => <BodyDiff before={textOf(before).content} after={textOf(after).content} beforeTitle={before.title} afterTitle={after.title} />,
  };

  // 쓰던 입력이 있으면 마지막 댓글이 다른 곳에서 삭제돼도 모음을 닫지 않는다
  const hasPanel = items.length > 0 || Object.keys(comments.drafts).length > 0;
  const sideBySide = hasPanel && !editing;
  return (
    // 댓글이 있으면 넓은 화면에서 댓글 모음을 본문 오른쪽에 붙여 둔다(편집 중에는 아래로 내린다)
    <article
      className={`space-y-10${sideBySide ? " lg:grid lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-x-8 lg:[&>*]:min-w-0" : ""}`}
      data-editing={editing ? true : undefined}
      data-comments={sideBySide || undefined}
    >
      <header className="space-y-2">
        {/* #39: 예전 글 화면(/write/?id=)은 목록과 같은 경로라 직접 열거나 새로고침한 뒤 next/link 이동이 되지 않아 문서 전체를 다시 열었다.
            #119 B2로 글 화면이 /write/<id>/(다른 경로)가 되어 next/link로 돌아간다. */}
        <Link href={LIST_HREF} className="text-sm text-stone-500 hover:text-stone-800">
          ← 내 글
        </Link>
        {deleted && (
          <Notice tone="success">
            글을 삭제했습니다. 발행 중이었다면 공개 주소도 닫혔습니다.{" "}
            <Link href={LIST_HREF} className="font-medium underline hover:no-underline">
              내 글 목록으로
            </Link>
          </Notice>
        )}
        {p.archived && <Notice tone="info">삭제한 글입니다.</Notice>}
        <h1 className="text-2xl font-bold text-stone-900">{v.title || "(제목 없음)"}</h1>
        {/* #109: 공개 주소는 발행 패널의 '공개 글 보기' 링크(발행 중일 때만)로 보여 주므로 여기서는 버전·수정 시각만 둔다. */}
        <p className="text-xs text-stone-500">
          v{v.number} · 수정 {formatDateTime(p.updatedAt)}
        </p>
        {!p.archived && !editing && (
          <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
            <button onClick={() => void openEditor()} disabled={opening} className="text-sm font-medium text-indigo-600 hover:text-indigo-800 disabled:opacity-50">
              {activeDraft ? "초안 이어서 편집" : "내용 수정"}
            </button>
            <DeletePost
              post={p}
              onDeleted={() => {
                setDeleted(true);
                void reload();
              }}
            />
          </div>
        )}
        {!editing && activeDraft && (
          <Notice tone="info">
            저장하지 않은 초안이 있습니다 · {formatDateTime(activeDraft.updatedAt)}
          </Notice>
        )}
      </header>

      {editing ? (
        <section className="space-y-3">
          <PostEditor
            post={p}
            draft={editing.draft}
            seed={editing.seed}
            onCommitted={finish}
            onClose={() => finish()}
            onDiscarded={() => finish()}
            onReloadPost={reload}
          />
          {refreshFailure && <ErrorNotice failure={refreshFailure} prefix="최신 내용을 불러오지 못했습니다. 작성 중인 입력은 그대로 있습니다." />}
        </section>
      ) : (
        <section className="space-y-3">
          {refreshFailure && <ErrorNotice failure={refreshFailure} prefix="최신 상태를 불러오지 못했습니다. 마지막으로 받은 내용을 표시합니다." />}
          {v.tags.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {v.tags.map((t) => (
                <TagBadge key={t} tag={t} />
              ))}
            </div>
          )}
          <div ref={latestBody}>{commentable(v)}</div>
        </section>
      )}

      {(hasPanel || comments.failure) && (
        <aside className={sideBySide ? "lg:col-start-2 lg:row-span-4 lg:row-start-1" : undefined}>
          <div className={sideBySide ? "space-y-3 lg:sticky lg:top-[calc(var(--site-header-height,4.5rem)+1rem)] lg:max-h-[calc(100vh-var(--site-header-height,4.5rem)-2rem)] lg:overflow-y-auto lg:p-1" : "space-y-3"}>
            {comments.failure && <ErrorNotice failure={comments.failure} prefix="댓글을 불러오지 못했습니다." describe={commentErrorMessage} />}
            {hasPanel && <CommentPanel items={items} store={comments} tab={tab} onTab={setTab} activeIds={activeIds} readOnly={p.archived} onLocate={locate} />}
          </div>
        </aside>
      )}

      <PublishPanel post={p} onChanged={reload} />
      <VersionHistoryView
        source={source}
        latestVersionId={v.id}
        onRestore={!p.archived && !editing ? (old) => void openEditor(textOf(old)) : undefined}
      />
      {target && (
        <CommentComposer
          key={`${target.versionId}:${target.start.blockId}:${target.start.offset}:${target.end.blockId}:${target.end.offset}`}
          postId={p.id}
          target={target}
          store={comments}
          onClose={() => setTarget(null)}
          onCreated={(c) => {
            setTarget(null);
            comments.put(c);
            openComments([c.id]);
          }}
        />
      )}
    </article>
  );
}
