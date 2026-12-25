"use client";

import { useState } from "react";
import type { PublicPost, PublicPostDocument, PublicPostMaterial } from "@/lib/posts/types";
import { parseBlockDocument } from "@/lib/blocks/document";
import { formatDateTime } from "@/lib/research/format";
import TextDiff from "@/components/research/TextDiff";
import BodyDiff from "@/components/blocks/BodyDiff";
import PostArticle from "./PostArticle";
import PostMetaDiff from "./PostMetaDiff";

/** 발행하면 공개될 내용. 저장한 버전의 서버 미리보기나 편집기의 지금 입력에서 만든다. */
export interface PreviewContent {
  title: string;
  description: string;
  content: unknown;
  textProjection: string;
  tags: string[];
  coverImageUrl: string | null;
  // 비공개 문서 포함(publicUrl이 null)
  documents: PublicPostDocument[];
  materials: PublicPostMaterial[];
  author: string;
}

/**
 * 독자 화면 미리보기와 현재 공개본 비교(#153: 누르지 않아도 발행할 수 있다).
 * #119 F4(issue119 §F4): 독자에게는 지금 공개 중인 바탕 문서만 보인다(비공개 문서는 제목도 보이지 않고, 나중에 공개하면 그때 링크된다).
 * authorDocs: 현재 공개본의 작성자용 연결 문서(비공개 포함, Post.publication.documents). 없으면(이전 API) 공개 응답의 문서로 비교한다.
 */
export default function PublicationPreview({ next, current, authorDocs }: { next: PreviewContent; current: PublicPost | null; authorDocs?: { id: string }[] }) {
  const [mode, setMode] = useState<"diff" | "page">("page");
  return (
    <div className="space-y-3">
      {next.documents.length > 0 && (
        <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900 ring-1 ring-amber-200">
          <p className="font-medium">바탕이 된 참고 문서 ({next.documents.length})</p>
          <ul className="mt-2 space-y-0.5 text-xs">
            {next.documents.map((d) => (
              <li key={d.id}>
                · {d.title || "(제목 없음)"} — {d.publicUrl ? "링크" : "숨김(비공개)"}
              </li>
            ))}
          </ul>
        </div>
      )}
      {next.materials.length > 0 && (
        <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900 ring-1 ring-amber-200">
          <p className="font-medium">함께 공개되는 자료 ({next.materials.length})</p>
          <ul className="mt-2 space-y-0.5 break-words text-xs">
            {next.materials.map((m) => (
              <li key={m.id}>
                · {m.title || "(제목 없음)"} — {m.sourceUrl || "원본 주소 없음"}
              </li>
            ))}
          </ul>
        </div>
      )}
      {current && (
        <div role="group" aria-label="미리보기 방식" className="flex gap-1 text-xs">
          <button type="button" aria-pressed={mode === "page"} onClick={() => setMode("page")} className={`rounded px-2 py-1 ${mode === "page" ? "bg-indigo-100 font-medium text-indigo-800" : "text-stone-900"}`}>
            독자 화면
          </button>
          <button type="button" aria-pressed={mode === "diff"} onClick={() => setMode("diff")} className={`rounded px-2 py-1 ${mode === "diff" ? "bg-indigo-100 font-medium text-indigo-800" : "text-stone-900"}`}>
            현재 공개본과 비교
          </button>
        </div>
      )}
      {mode === "diff" && current ? (
        <div className="space-y-2">
          <p className="text-xs text-stone-900">현재 공개본({formatDateTime(current.updatedAt ?? current.publishedAt)} 발행)에서 이번 발행으로 바뀌는 내용입니다.</p>
          <PostMetaDiff
            before={{
              ...current,
              coverImageId: current.coverImageUrl,
              // 저장된 연결끼리 비교한다(앞: 현재 공개본의 작성자용 연결, 뒤: 이번 내용의 연결)
              documentIds: (authorDocs ?? current.documents).map((d) => d.id),
              materialIds: current.materials.map((m) => m.id),
              materialTitles: Object.fromEntries(current.materials.map((m) => [m.id, m.title])),
            }}
            after={{
              ...next,
              coverImageId: next.coverImageUrl,
              documentIds: next.documents.map((d) => d.id),
              materialIds: next.materials.map((m) => m.id),
              materialTitles: Object.fromEntries(next.materials.map((m) => [m.id, m.title])),
            }}
          />
          <PublishedBodyDiff current={current} next={next} />
        </div>
      ) : (
        <div className="max-h-[70vh] overflow-auto rounded-lg bg-white p-4 ring-1 ring-stone-200">
          <PostArticle
            post={{
              ...next,
              // 독자에게 보이는 그대로(공개 문서만)
              documents: next.documents.filter((d) => d.publicUrl),
              author: { name: next.author },
              publishedAt: null,
            }}
          />
        </div>
      )}
    </div>
  );
}

// 현재 공개본 → 이번 발행 본문 비교. 둘 다 블록 문서로 읽히면 서식 변화까지, 아니면 projection 글자만 비교한다.
function PublishedBodyDiff({ current, next }: { current: PublicPost; next: PreviewContent }) {
  const before = parseBlockDocument(current.content);
  const after = parseBlockDocument(next.content);
  if (before.ok && after.ok) return <BodyDiff before={before.doc} after={after.doc} beforeTitle={current.title} afterTitle={next.title} />;
  return <TextDiff before={current.textProjection ?? ""} after={next.textProjection} beforeTitle={current.title} afterTitle={next.title} />;
}
