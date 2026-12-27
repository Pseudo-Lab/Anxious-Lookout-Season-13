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
import CommentableBody from "@/components/comments/CommentableBody";
import { cardId } from "@/components/comments/CommentCard";
import CommentComposer from "@/components/comments/CommentComposer";
import CommentPanel, { type CommentTab } from "@/components/comments/CommentPanel";
import OldVersionComments from "@/components/comments/OldVersionComments";
import { useBeside } from "@/components/comments/useBeside";
import { useNewComment } from "@/components/comments/useNewComment";
import { usePostComments } from "@/components/comments/usePostComments";
import { commentErrorMessage } from "@/lib/comments/api";
import { strayCards } from "@/lib/comments/draft";
import { commentsOn, openCount } from "@/lib/comments/marks";
import type { PostComment } from "@/lib/comments/types";
import { VersionHistoryView, type VersionSource } from "@/components/research/VersionHistory";
import { ARTICLE_COLUMN, ARTICLE_TITLE, ARTICLE_WITH_SIDES } from "@/components/posts/articleLayout";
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
  const { result, refreshFailure, reload, reloadResult, setResult } = useLoad(`post:${id}`, () => getPost(id));
  const draftLoad = useLoad(`post-draft:${id}`, () => getPostDraftOf(id));
  const [editing, setEditing] = useState<{ draft: PostDraft | null; seed?: PostText } | null>(null);
  const [opening, setOpening] = useState(false);
  const [deleted, setDeleted] = useState(false);
  // #137 댓글. 조회가 실패해도(적용 전 503 등) 글 화면은 그대로 보인다.
  const comments = usePostComments(id);
  const fresh = useNewComment();
  const { target } = fresh;
  // #148 넓은 화면에서는 댓글마다 본문의 자기 글자 옆에 놓는다
  const beside = useBeside();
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
    if (!beside) return el.focus();
    // 이미 보이면 본문을 움직이지 않는다
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest" });
  }, [focusCard, oldShown, comments.list, beside]);
  // 빈 곳을 누르면 강조를 푼다(#148 R3). 누른 것이 화면에서 빠지기 전에 확인하도록 먼저 듣는다
  useEffect(() => {
    if (activeIds.length === 0) return;
    const onClick = (e: MouseEvent) => {
      if (!(e.target as Element).closest(".comment-card, .comment-mark, .comment-button, [aria-label='댓글 상태']")) setActiveIds([]);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [activeIds]);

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
  function closeEditor() {
    setEditing(null);
    void draftLoad.reload();
  }
  async function reloadPost(): Promise<Post | null> {
    const r = await reloadResult();
    return r?.ok ? r.data : null;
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
  // 목록을 받은 뒤에만 새 댓글을 단다. 아래 입력창으로 작성 중이면 다른 글자를 골라도 버튼이 나오지 않는다
  const canComment = comments.list !== null && !p.archived;
  const idle = !target || (target.beside && fresh.text === "");
  const commentable = (version: PostVersion, isBeside: boolean) => (
    <CommentableBody
      content={version.content}
      versionId={version.id}
      comments={items}
      activeIds={activeIds}
      showsResolved={tabs[version.id] === "resolved"}
      onOpen={(ids) => openComments(version.id, ids)}
      beside={isBeside}
      canWrite={canComment && (isBeside || idle)}
      fresh={fresh}
    />
  );
  // 고른 본문 옆에 그 버전의 댓글 자리가 있을 때만 거기서 쓴다. 쓰는 사이 그 자리가 없어지면 화면 아래로 옮긴다
  const besideMain = beside && !editing;
  const spot = !target?.beside || !beside ? null : target.versionId === v.id ? (besideMain ? v.id : null) : target.versionId === oldShown ? oldShown : null;
  const composer = target && (
    <CommentComposer
      postId={p.id}
      target={target}
      beside={spot !== null}
      fresh={fresh}
      store={comments}
      onCreated={(c) => {
        fresh.close();
        openComments(c.anchor.versionId, [c.id]);
      }}
    />
  );
  // 쓰던 입력이 있으면 마지막 댓글이 다른 곳에서 삭제돼도 모음을 닫지 않는다
  const hasCards = (versionId: string) => commentsOn(items, versionId).length > 0 || Object.values(comments.drafts).some((d) => d.base.anchor.versionId === versionId);
  const panelProps = ({ id: versionId, content }: PostVersion, isBeside: boolean) => ({
    items,
    versionId,
    content,
    store: comments,
    tab: tabs[versionId] ?? "open",
    onTab: (tab: CommentTab) => setTab(versionId, tab),
    activeIds,
    readOnly: p.archived,
    beside: isBeside,
    composer: target && spot === versionId ? { at: target, node: composer } : null,
    onActivate: (c: PostComment) => setActiveIds([c.id]),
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
        // 이 버전의 댓글은 위의 본문 옆에 있다
        commentable(version, false)
      ) : (
        <OldVersionComments
          versionId={version.id}
          beside={beside}
          onShow={setOldShown}
          panel={beside || hasCards(version.id) ? <CommentPanel {...panelProps(version, beside)} oldNumber={version.number} /> : null}
        >
          {commentable(version, beside)}
        </OldVersionComments>
      ),
    badge: (versionId) => {
      const count = openCount(items, versionId);
      return count > 0 && <span className="ml-2 inline-block rounded-full bg-amber-50 px-2 py-0.5 align-middle text-xs font-medium text-amber-800">열린 댓글 {count}</span>;
    },
    bodyDiff: (before, after) => <BodyDiff before={textOf(before).content} after={textOf(after).content} beforeTitle={before.title} afterTitle={after.title} />,
  };

  const hasPanel = hasCards(v.id) || stray.length > 0;
  // 이전 버전을 펼치면 버전 기록이 페이지 폭을 모두 쓴다(그 버전의 댓글 자리)
  const wideHistory = besideMain && oldShown !== null;
  // 읽는 동안에는 발행된 글과 같은 단에, 화면 가운데 놓는다(#157). 댓글은 남는 오른쪽에 두므로 댓글이 있든 없든, 고르거나 저장해도
  // 본문의 자리와 폭이 바뀌지 않는다(#148). 자리가 모자라면 폭을 줄이고(.comment-room), 더 좁으면 본문 아래에 둔다(useBeside).
  // 댓글이 본문보다 길면 마지막 줄(1fr)만 늘어나 제목과 본문은 제자리에 있다
  const sides = `comment-room ${ARTICLE_WITH_SIDES} items-start [&>*]:min-w-0 ${wideHistory ? "grid-rows-[auto_auto_1fr_auto]" : "grid-rows-[auto_auto_auto_1fr]"}`;
  const layout = editing ? "" : besideMain ? sides : ARTICLE_COLUMN;
  const middle = besideMain ? "col-start-2" : "";
  const newer = comments.list && comments.list.latestVersion.number > v.number ? comments.list.latestVersion : null;
  return (
    <article
      className={`space-y-10 ${layout}`}
      data-editing={editing ? true : undefined}
      data-comments={besideMain || undefined}
    >
      <header className={`space-y-2 ${middle}`}>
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
        <h1 className={editing ? "text-2xl font-bold text-stone-900" : ARTICLE_TITLE}>{v.title || "(제목 없음)"}</h1>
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
            onSaved={(post) => setResult({ ok: true, status: 200, data: post })}
            onClose={closeEditor}
            onDiscarded={closeEditor}
            onReloadPost={reloadPost}
          />
          {refreshFailure && <ErrorNotice failure={refreshFailure} prefix="최신 내용을 불러오지 못했습니다. 작성 중인 입력은 그대로 있습니다." />}
        </section>
      ) : (
        <section className={`space-y-3 ${middle}`}>
          {refreshFailure && <ErrorNotice failure={refreshFailure} prefix="최신 상태를 불러오지 못했습니다. 마지막으로 받은 내용을 표시합니다." />}
          {v.tags.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {v.tags.map((t) => (
                <TagBadge key={t} tag={t} />
              ))}
            </div>
          )}
          {commentable(v, beside)}
        </section>
      )}

      {(besideMain || hasPanel || comments.failure) && (
        <aside className={besideMain ? `comment-margin col-start-3 row-start-1 ml-(--comment-gap) w-(--comment-width) ${wideHistory ? "row-span-3" : "row-span-4"}` : undefined}>
          <div className="space-y-3">
            {comments.failure && <ErrorNotice failure={comments.failure} prefix="댓글을 불러오지 못했습니다." describe={commentErrorMessage} />}
            {(besideMain || hasPanel) && <CommentPanel {...panelProps(v, besideMain)} stray={stray} />}
          </div>
        </aside>
      )}

      {/* 편집 중에는 편집기의 발행만 둔다. 여기 발행은 화면의 입력이 아니라 저장된 버전을 공개한다(#153) */}
      {!editing && (
        <div className={middle}>
          <PublishPanel post={p} onChanged={reloadPost} />
        </div>
      )}
      <div className={wideHistory ? "col-span-full" : middle}>
        <VersionHistoryView
          source={source}
          latestVersionId={v.id}
          onRestore={!p.archived && !editing ? (old) => void openEditor(textOf(old)) : undefined}
          opened={openVersion}
          onOpened={setOpenVersion}
        />
      </div>
      {spot === null && composer}
    </article>
  );
}
