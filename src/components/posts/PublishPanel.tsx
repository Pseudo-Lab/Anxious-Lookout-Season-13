"use client";

import { useState } from "react";
import Link from "next/link";
import type { FetchFailure } from "@/lib/api/client";
import { getPostPublicationPreview, listPostVersions, unpublishPost } from "@/lib/posts/api";
import { postErrorMessage } from "@/lib/posts/errors";
import { ignoreHeldEnter, pressOnce } from "@/lib/press";
import type { PublishOutcome } from "@/lib/posts/publish";
import type { Post, PostPublicationPreview, PostVersion } from "@/lib/posts/types";
import { usePublish } from "@/lib/posts/usePublish";
import { textOf } from "@/lib/posts/usePostDraft";
import { useMutation } from "@/lib/research/hooks";
import { usePagedList } from "@/lib/research/usePagedList";
import { formatDateTime } from "@/lib/research/format";
import { wasRepublished } from "@/lib/posts/format";
import { isReason } from "@/components/research/DocumentEditor";
import ErrorNotice from "@/components/research/ErrorNotice";
import Notice from "@/components/research/Notice";
import BodyDiff from "@/components/blocks/BodyDiff";
import ArchivedRefs from "./ArchivedRefs";
import PostMetaDiff from "./PostMetaDiff";
import PublicationPreview from "./PublicationPreview";
import PublishFailure from "./PublishFailure";
import { PUBLISH_COLORS } from "./publishButton";

// #28 발행본은 그 버전의 스냅샷이며 이후 편집과 무관하다.
// #153 F2: 화면에 보이는 최신 버전을 한 번에 발행한다. 미리보기는 선택이고, 이전 버전 발행은 접어 둔다.

const PUBLISH_CLASS = `rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50 ${PUBLISH_COLORS}`;
const PREVIEW_CLASS = "rounded-lg px-3 py-2 text-sm font-medium text-indigo-600 hover:text-indigo-800 disabled:opacity-50";

export default function PublishPanel({ post, onChanged }: { post: Post; onChanged: () => Promise<Post | null> }) {
  const latest = post.latestVersion;
  const versions = usePagedList(`post-versions:${post.id}:${latest.id}`, (cursor) => listPostVersions(post.id, cursor));
  const older = versions.items.filter((v) => v.id !== latest.id);
  const [picked, setPicked] = useState<string | null>(null);
  const old = older.find((v) => v.id === picked) ?? older[0] ?? null;
  const [opened, setOpened] = useState<PostPublicationPreview | null>(null);
  const [working, setWorking] = useState<null | "publish" | "preview">(null);
  const [failure, setFailure] = useState<FetchFailure | null>(null);
  const [trouble, setTrouble] = useState<Exclude<PublishOutcome, { kind: "published" }> | null>(null);
  // 발행을 멈추게 한 새 버전과 비교할, 그때까지 보이던 버전
  const [before, setBefore] = useState<PostVersion | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirmUnpublish, setConfirmUnpublish] = useState(false);
  const publishVersion = usePublish(onChanged);
  const { run, busy } = useMutation();
  const pub = post.publication;
  const pubVersion = pub && versions.items.find((v) => v.id === pub.versionId);
  // 지금 화면의 글에서 연 미리보기만 보인다(글이 바뀌면 닫힌다)
  const preview = opened && opened.expectedVersion === post.version && (opened.versionId === latest.id || opened.versionId === old?.id) ? opened : null;
  const locked = working !== null || busy;

  function clear() {
    setFailure(null);
    setTrouble(null);
    setBefore(null);
    setNote(null);
  }

  async function loadPreview(versionId: string) {
    const r = await getPostPublicationPreview(post.id, versionId);
    if (!r.ok) {
      setOpened(null);
      setFailure(r.failure);
      return;
    }
    setOpened(r.data);
    // 그사이 글이 바뀌었으면 화면도 함께 맞춘다
    if (r.data.expectedVersion !== post.version) await onChanged();
  }

  async function togglePreview(versionId: string) {
    if (preview?.versionId === versionId) return setOpened(null);
    clear();
    setWorking("preview");
    await loadPreview(versionId);
    setWorking(null);
  }

  async function publish(version: PostVersion) {
    clear();
    setWorking("publish");
    const shown = preview?.versionId === version.id ? preview : null;
    const out = await publishVersion(post, version.id, { preview: shown });
    if (out.kind === "published") {
      setOpened(null);
      setNote(`발행했습니다 · v${version.number}`);
    } else {
      setTrouble(out);
      if (out.kind === "moved") {
        if (out.now && out.now.latestVersion.id !== latest.id) setBefore(latest);
        // 펼쳐 둔 미리보기는 이미 옛 상태다. 바뀐 상태를 다시 보이고, 발행은 사용자가 다시 누른다
        else if (shown) await loadPreview(version.id);
      }
    }
    setWorking(null);
  }

  async function unpublish() {
    clear();
    const res = await run(`post:unpublish:${post.id}:${post.version}`, (ctx) => unpublishPost(post.id, post.version, ctx));
    setConfirmUnpublish(false);
    if (res.ok) {
      setNote("발행을 취소했습니다. 공개 주소는 더 이상 열리지 않으며, 같은 주소로 다시 발행할 수 있습니다.");
      await onChanged();
      return;
    }
    setFailure(res.failure);
    if (isReason(res.failure, "post_version")) await onChanged();
  }

  const previewButton = (version: PostVersion, label: string) => (
    <button type="button" onClick={() => void togglePreview(version.id)} disabled={locked} aria-expanded={preview?.versionId === version.id} className={PREVIEW_CLASS}>
      {preview?.versionId === version.id ? "미리보기 닫기" : label}
    </button>
  );

  return (
    <section aria-label="발행" className="space-y-3 rounded-2xl bg-white p-5 shadow-sm ring-1 ring-stone-200/60">
      <h2 className="font-semibold text-stone-900">발행</h2>
      {pub ? (
        <p className="text-sm text-stone-900">
          <span className="font-medium text-emerald-700">발행 중</span> · {pubVersion ? `v${pubVersion.number}` : "발행한 버전"} ·{" "}
          {/* #80 F5: publication.updatedAt(마지막 발행)은 글의 updatedAt(편집 시각)과 다르다 */}
          {pub.updatedAt && wasRepublished(pub.publishedAt, pub.updatedAt)
            ? `최초 발행 ${formatDateTime(pub.publishedAt)} · 다시 발행 ${formatDateTime(pub.updatedAt)}`
            : formatDateTime(pub.publishedAt)}{" "}
          ·{" "}
          <Link href={`/posts/${encodeURIComponent(pub.slug)}/`} className="text-indigo-600 hover:text-indigo-800">
            공개 글 보기
          </Link>
          {pub.versionId !== latest.id && <span className="ml-1 text-xs text-amber-800">· 최신 v{latest.number} 미발행</span>}
        </p>
      ) : (
        <>
          {/* #119 O7(PM: #109의 예외): 발행할 때 나갈 주소를 링크 없이 보인다. 발행 후에는 위 '공개 글 보기' 링크다. */}
          <p className="break-words text-sm text-stone-900">
            <span className="font-medium text-stone-700">미발행</span>
            {latest.slug && (
              <>
                {" "}· 발행 주소 <span className="font-mono text-xs">/posts/{latest.slug}/</span>
              </>
            )}
          </p>
        </>
      )}
      {post.archived ? (
        <p className="text-xs text-stone-500">삭제한 글은 발행할 수 없습니다.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={(e) => pressOnce(e, () => void publish(latest))} onKeyDown={ignoreHeldEnter} disabled={locked} className={PUBLISH_CLASS}>
            {working === "publish" ? "발행 중..." : pub ? "다시 발행" : "발행"}
          </button>
          {previewButton(latest, "미리보기")}
          <span className="text-xs text-stone-500">v{latest.number}</span>
        </div>
      )}
      {note && <Notice tone="success">{note}</Notice>}
      {trouble?.kind === "blocked" ? (
        <ArchivedRefs documentIds={trouble.preview.documentIds} materialIds={trouble.preview.materialIds} stopped="발행" always />
      ) : (
        trouble && <PublishFailure outcome={trouble} />
      )}
      {before && before.id !== latest.id && (
        <div className="space-y-2 rounded-lg p-3 ring-1 ring-indigo-200">
          <p className="text-xs text-stone-900">
            v{before.number}에서 v{latest.number}(으)로 바뀐 내용입니다.
          </p>
          <PostMetaDiff before={before} after={latest} />
          <BodyDiff before={textOf(before).content} after={textOf(latest).content} beforeTitle={before.title} afterTitle={latest.title} />
        </div>
      )}
      {failure && <ErrorNotice failure={failure} prefix="발행 작업을 하지 못했습니다." describe={postErrorMessage} />}
      {!post.archived && old && (
        <details className="text-sm">
          <summary className="cursor-pointer text-stone-500 hover:text-stone-800">이전 버전 발행</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label className="flex max-w-full items-center gap-1">
              <span className="shrink-0 text-stone-900">발행할 버전</span>
              <select value={old.id} onChange={(e) => setPicked(e.target.value)} disabled={locked} className="min-w-0 rounded border border-stone-300 px-2 py-1">
                {older.map((v) => (
                  <option key={v.id} value={v.id}>
                    v{v.number}
                    {pub?.versionId === v.id ? " · 발행 중" : ""} · {formatDateTime(v.createdAt)}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" onClick={(e) => pressOnce(e, () => void publish(old))} onKeyDown={ignoreHeldEnter} disabled={locked} className="rounded-lg border border-emerald-600 px-3 py-1.5 text-sm font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50">
              이 버전 발행
            </button>
            {previewButton(old, "이 버전 미리보기")}
            {versions.nextCursor && (
              <button type="button" onClick={() => void versions.loadMore()} className="text-xs text-stone-500 underline">
                이전 버전 더 불러오기
              </button>
            )}
          </div>
        </details>
      )}
      {preview && (
        <PublicationPreview
          key={preview.versionId}
          current={preview.currentPublication}
          authorDocs={pub?.documents}
          next={{
            ...preview,
            coverImageUrl: preview.images.find((i) => i.id === preview.coverImageId)?.url ?? null,
            author: preview.author.login,
          }}
        />
      )}
      {pub &&
        (confirmUnpublish ? (
          <span className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-stone-900">발행을 취소할까요? 공개 주소가 바로 닫힙니다(글과 버전은 그대로).</span>
            <button type="button" onClick={() => void unpublish()} disabled={locked} className="font-medium text-red-700 underline hover:no-underline">
              발행 취소
            </button>
            <button type="button" onClick={() => setConfirmUnpublish(false)} className="text-stone-900 underline hover:no-underline">
              그대로 두기
            </button>
          </span>
        ) : (
          <button type="button" onClick={() => setConfirmUnpublish(true)} disabled={locked} className="text-sm text-stone-500 hover:text-red-700">
            발행 취소…
          </button>
        ))}
    </section>
  );
}
