"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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
import OldVersionComments from "@/components/comments/OldVersionComments";
import { usePostComments } from "@/components/comments/usePostComments";
import { commentErrorMessage } from "@/lib/comments/api";
import { strayCards } from "@/lib/comments/draft";
import { commentsOn, openCount } from "@/lib/comments/marks";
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
  // 버전마다 댓글 모음이 따로 있다(#139)
  const [tabs, setTabs] = useState<Readonly<Record<string, CommentTab>>>({});
  const setTab = useCallback((versionId: string, tab: CommentTab) => setTabs((prev) => ({ ...prev, [versionId]: tab })), []);
  // 버전 기록에서 펼친 버전과, 그중 본문을 불러와 댓글이 실제로 보이는 이전 버전
  const [openVersion, setOpenVersion] = useState<string | null>(null);
  const [oldShown, setOldShown] = useState<string | null>(null);
  const latestId = result?.ok ? result.data.latestVersion.id : null;
  // 저장 응답은 화면의 버전이 바뀐 뒤에 올 수 있어, 그때의 화면을 여기서 읽는다
  const shownVersions = useRef<(string | null)[]>([]);
  useEffect(() => {
    shownVersions.current = [latestId, oldShown];
  }, [latestId, oldShown]);
  // 초점을 옮길 카드. 이전 버전을 펼치거나 목록을 다시 읽는 중이면 카드가 그려진 뒤에 한 번 옮긴다
  const [focusCard, setFocusCard] = useState<{ id: string } | null>(null);
  const focused = useRef<{ id: string } | null>(null);
  useEffect(() => {
    if (!focusCard || focused.current === focusCard) return;
    const el = document.getElementById(cardId(focusCard.id));
    if (!el) return;
    focused.current = focusCard;
    el.focus();
  }, [focusCard, oldShown, comments.list]);

  // 화면의 글이 다른 버전으로 바뀌면(v2 보기, 직접 저장, 발행 등) 그 사이 다른 곳에서 바뀐 댓글도 다시 읽는다(#139).
  // 처음에는 댓글을 글보다 먼저 읽어 기준 버전이 뒤처졌을 때만 읽는다.
  const shownNumber = result?.ok ? result.data.latestVersion.number : 0;
  const basedNumber = comments.list?.latestVersion.number ?? null;
  const syncedId = useRef<string | null>(null);
  const reloadComments = comments.reload;
  useEffect(() => {
    if (!latestId || syncedId.current === latestId) return;
    if (syncedId.current === null && basedNumber === null) return;
    const changed = syncedId.current !== null || shownNumber > basedNumber!;
    syncedId.current = latestId;
    if (changed) void reloadComments();
  }, [latestId, shownNumber, basedNumber, reloadComments]);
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
  const isShown = (versionId: string) => shownVersions.current.includes(versionId);
  function openComments(versionId: string, ids: string[], tab: CommentTab = "open") {
    setTab(versionId, tab);
    setActiveIds(ids);
    setFocusCard({ id: ids[0] });
    if (!isShown(versionId)) setOpenVersion(versionId);
  }
  // 화면에 없는 버전의 댓글에 저장했으면, 사라진 것처럼 보이지 않게 그 버전을 펼쳐 보인다
  function showSaved(c: PostComment) {
    if (!isShown(c.anchor.versionId)) openComments(c.anchor.versionId, [c.id], c.state);
  }
  function locate(c: PostComment) {
    const { versionId } = c.anchor;
    if (c.state !== "open" || !(versionId === v.id ? !editing : versionId === oldShown)) return undefined;
    return () => {
      setActiveIds([c.id]);
      document.querySelector<HTMLElement>(`[data-version="${CSS.escape(versionId)}"] [data-comment-end~="${CSS.escape(c.id)}"]`)?.focus();
    };
  }
  // 목록을 받은 뒤에만 새 댓글을 단다. 작성 중에는 다른 글자를 골라도 대상을 바꾸지 않는다
  const start = comments.list && !p.archived && !target ? setTarget : undefined;
  const commentable = (version: PostVersion) => (
    <CommentableBody
      content={version.content}
      versionId={version.id}
      comments={items}
      activeIds={activeIds}
      onOpen={(ids) => openComments(version.id, ids)}
      onStart={start}
    />
  );
  // 쓰던 입력이 있으면 마지막 댓글이 다른 곳에서 삭제돼도 모음을 닫지 않는다
  const hasCards = (versionId: string) => commentsOn(items, versionId).length > 0 || Object.values(comments.drafts).some((d) => d.base.anchor.versionId === versionId);
  const panelProps = (versionId: string) => ({
    items,
    versionId,
    store: comments,
    tab: tabs[versionId] ?? "open",
    onTab: (tab: CommentTab) => setTab(versionId, tab),
    activeIds,
    readOnly: p.archived,
    onLocate: locate,
    onSaved: showSaved,
  });
  const stray = strayCards(items, comments.drafts, oldShown ? [v.id, oldShown] : [v.id]);

  const source: VersionSource<PostVersion> = {
    key: `post:${p.id}`,
    list: (cursor) => listPostVersions(p.id, cursor),
    get: (versionId) => getPostVersion(p.id, versionId),
    meta: versionMeta,
    metaDiff: (before, after) => <PostMetaDiff before={before} after={after} />,
    ownImages: true,
    body: (version) =>
      version.id === v.id ? (
        commentable(version)
      ) : (
        <OldVersionComments
          versionId={version.id}
          onShow={setOldShown}
          panel={hasCards(version.id) ? <CommentPanel {...panelProps(version.id)} oldNumber={version.number} /> : null}
        >
          {commentable(version)}
        </OldVersionComments>
      ),
    badge: (versionId) => {
      const count = openCount(items, versionId);
      return count > 0 && <span className="ml-2 inline-block rounded-full bg-amber-50 px-2 py-0.5 align-middle text-xs font-medium text-amber-800">열린 댓글 {count}</span>;
    },
    bodyDiff: (before, after) => <BodyDiff before={textOf(before).content} after={textOf(after).content} beforeTitle={before.title} afterTitle={after.title} />,
  };

  const hasPanel = hasCards(v.id) || stray.length > 0;
  // 펼친 이전 버전에 댓글이 있으면 버전 기록이 페이지 폭을 모두 쓴다
  const wideHistory = !editing && oldShown !== null && hasCards(oldShown);
  const sideBySide = !editing && (hasPanel || wideHistory);
  const sideColumn = `lg:col-start-2 lg:row-start-1 ${wideHistory ? "lg:row-span-3" : "lg:row-span-4"}`;
  const newer = comments.list && comments.list.latestVersion.number > v.number ? comments.list.latestVersion : null;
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
        {/* 읽거나 쓰던 버전을 말없이 바꾸지 않는다(#139) */}
        {newer && !editing && (
          <Notice tone="info">
            새 버전이 저장되었습니다.{" "}
            <button type="button" onClick={() => void reload()} className="font-medium text-indigo-600 hover:text-indigo-800">
              v{newer.number} 보기
            </button>
          </Notice>
        )}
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
          {commentable(v)}
        </section>
      )}

      {(hasPanel || comments.failure) && (
        <aside className={sideBySide ? sideColumn : undefined}>
          <div className={sideBySide ? "space-y-3 lg:sticky lg:top-[calc(var(--site-header-height,4.5rem)+1rem)] lg:max-h-[calc(100vh-var(--site-header-height,4.5rem)-2rem)] lg:overflow-y-auto lg:p-1" : "space-y-3"}>
            {comments.failure && <ErrorNotice failure={comments.failure} prefix="댓글을 불러오지 못했습니다." describe={commentErrorMessage} />}
            {hasPanel && <CommentPanel {...panelProps(v.id)} stray={stray} />}
          </div>
        </aside>
      )}

      {/* 최신 버전에 댓글이 없어도 본문이 오른쪽 자리까지 넓어지지 않게 한다 */}
      {wideHistory && !hasPanel && !comments.failure && <div className={`hidden lg:block ${sideColumn}`} />}

      <PublishPanel post={p} onChanged={reload} />
      <div className={wideHistory ? "lg:col-span-2" : undefined}>
        <VersionHistoryView
          source={source}
          latestVersionId={v.id}
          onRestore={!p.archived && !editing ? (old) => void openEditor(textOf(old)) : undefined}
          opened={openVersion}
          onOpened={setOpenVersion}
        />
      </div>
      {target && (
        <CommentComposer
          key={`${target.versionId}:${target.start.blockId}:${target.start.offset}:${target.end.blockId}:${target.end.offset}`}
          postId={p.id}
          target={target}
          store={comments}
          onClose={() => setTarget(null)}
          onCreated={(c) => {
            setTarget(null);
            openComments(c.anchor.versionId, [c.id]);
          }}
        />
      )}
    </article>
  );
}
