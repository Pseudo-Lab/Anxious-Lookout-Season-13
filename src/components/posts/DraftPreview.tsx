"use client";

import { useDeferredValue } from "react";
import { getPublicPost, ownImageUrl } from "@/lib/posts/api";
import { postErrorMessage } from "@/lib/posts/errors";
import type { Post, PostText, PublicPost } from "@/lib/posts/types";
import { textProjection } from "@/lib/blocks/projection";
import type { FetchResult } from "@/lib/api/client";
import { getDocument, getMaterial } from "@/lib/research/api";
import { useLoad } from "@/lib/research/hooks";
import { publicDocumentPath } from "@/lib/routes";
import ErrorNotice from "@/components/research/ErrorNotice";
import PublicationPreview from "./PublicationPreview";

async function loadRefs(documentIds: string[], materialIds: string[]) {
  const [documents, materials] = await Promise.all([
    Promise.all(
      documentIds.map(async (id) => {
        const r = await getDocument(id);
        return { id, title: r.ok ? r.data.title : "(열 수 없는 문서)", publicUrl: r.ok && r.data.publication ? publicDocumentPath(id) : null };
      })
    ),
    Promise.all(
      materialIds.map(async (id) => {
        const r = await getMaterial(id);
        return { id, title: r.ok ? r.data.title : "(열 수 없는 자료)", sourceUrl: r.ok ? r.data.sourceUrl : "" };
      })
    ),
  ]);
  return { ok: true as const, status: 200, data: { documents, materials } };
}

/** 편집기의 지금 입력을 발행했을 때의 모습(#153). 저장하지 않고 화면에서 만든다. */
export default function DraftPreview({ values, post, author }: { values: PostText; post: Post | null; author: string }) {
  const shown = useDeferredValue(values);
  const pub = post?.publication ?? null;
  const refs = useLoad(`draft-preview-refs:${shown.documentIds.join()}|${shown.materialIds.join()}`, () => loadRefs(shown.documentIds, shown.materialIds));
  const current = useLoad(`draft-preview-public:${pub?.id ?? ""}`, (): Promise<FetchResult<PublicPost | null>> =>
    pub ? getPublicPost(pub.slug) : Promise.resolve({ ok: true, status: 200, data: null })
  );
  return (
    <section aria-label="미리보기" className="space-y-3">
      {current.result && !current.result.ok && <ErrorNotice failure={current.result.failure} prefix="현재 공개본을 불러오지 못해 비교를 보일 수 없습니다." describe={postErrorMessage} />}
      {refs.result?.ok && current.result ? (
        <PublicationPreview
          next={{
            ...shown,
            ...refs.result.data,
            textProjection: textProjection(shown.content),
            coverImageUrl: shown.coverImageId ? ownImageUrl(shown.coverImageId) : null,
            author,
          }}
          current={current.result.ok ? current.result.data : null}
          authorDocs={pub?.documents}
        />
      ) : (
        <p role="status" className="text-sm text-stone-500">
          미리보기 불러오는 중...
        </p>
      )}
    </section>
  );
}
