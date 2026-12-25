"use client";

import { useDeferredValue } from "react";
import { getPublicPost, ownImageUrl } from "@/lib/posts/api";
import { postErrorMessage } from "@/lib/posts/errors";
import type { PublishRefs } from "@/lib/posts/publish";
import type { Post, PostText, PublicPost } from "@/lib/posts/types";
import { textProjection } from "@/lib/blocks/projection";
import type { FetchResult } from "@/lib/api/client";
import { getDocument, getMaterial } from "@/lib/research/api";
import { useLoad } from "@/lib/research/hooks";
import { publicDocumentPath } from "@/lib/routes";
import ErrorNotice from "@/components/research/ErrorNotice";
import PublicationPreview from "./PublicationPreview";

async function loadRefs(documentIds: string[], materialIds: string[]): Promise<FetchResult<PublishRefs>> {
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
  return { ok: true, status: 200, data: { documents, materials } };
}

/** 미리보기에 보이는 연결 문서·자료. 발행할 때 이것과 실제로 공개될 것을 견준다(F3). 펼치지 않았으면 읽지 않고 null이다. */
export function usePreviewRefs(open: boolean, { documentIds, materialIds }: PostText) {
  const { result, reload, setResult } = useLoad(open ? `draft-preview-refs:${documentIds.join()}|${materialIds.join()}` : "closed", (): Promise<FetchResult<PublishRefs | null>> =>
    open ? loadRefs(documentIds, materialIds) : Promise.resolve({ ok: true, status: 200, data: null })
  );
  return { shown: open && result?.ok ? result.data : null, reload, show: (refs: PublishRefs) => setResult({ ok: true, status: 200, data: refs }) };
}

/**
 * 편집기의 지금 입력을 발행했을 때의 모습(#153). 저장하지 않고 화면에서 만든다.
 * refs가 오면 바로 보인다(그때부터 발행할 수 있다). 현재 공개본이 늦거나 실패하면 비교만 없다.
 */
export default function DraftPreview({ values, refs, post, author }: { values: PostText; refs: PublishRefs | null; post: Post | null; author: string }) {
  const shown = useDeferredValue(values);
  const pub = post?.publication ?? null;
  const current = useLoad(`draft-preview-public:${pub?.id ?? ""}`, (): Promise<FetchResult<PublicPost | null>> =>
    pub ? getPublicPost(pub.slug) : Promise.resolve({ ok: true, status: 200, data: null })
  );
  return (
    <section aria-label="미리보기" className="space-y-3">
      {current.result && !current.result.ok && <ErrorNotice failure={current.result.failure} prefix="현재 공개본을 불러오지 못해 비교를 보일 수 없습니다." describe={postErrorMessage} />}
      {refs ? (
        <PublicationPreview
          next={{
            ...shown,
            ...refs,
            textProjection: textProjection(shown.content),
            coverImageUrl: shown.coverImageId ? ownImageUrl(shown.coverImageId) : null,
            author,
          }}
          current={current.result?.ok ? current.result.data : null}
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
