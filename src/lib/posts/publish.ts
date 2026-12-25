// #153 한 번에 발행. 서버 검증(previewToken, expectedVersion)에 쓸 미리보기를 발행 직전에 받는다.
// 방금 받은 expectedVersion을 그대로 보내면 버전 충돌이 언제나 통과하므로, 화면이 아는 글과 다르면 보내지 않는다.

import type { FetchFailure, FetchResult } from "@/lib/api/client";
import { isUncertain } from "@/lib/research/idempotency";
import type { Post, PostPublicationPreview, PublicPost } from "./types";

export type PublishOutcome =
  | { kind: "published"; slug: string }
  // 화면을 연 뒤 글이나 연결 문서·자료가 바뀌었다. now: 다시 읽은 글(못 읽었으면 null)
  | { kind: "moved"; now: Post | null }
  // 보관한 문서·자료가 연결되어 있다
  | { kind: "blocked"; preview: PostPublicationPreview }
  // uncertain: 서버에 반영됐는지 모른다
  | { kind: "failed"; failure: FetchFailure; uncertain: boolean };

export interface PublishIo {
  preview: (postId: string, versionId: string) => Promise<FetchResult<PostPublicationPreview>>;
  send: (preview: PostPublicationPreview) => Promise<FetchResult<PublicPost>>;
  // 화면의 글을 다시 읽는다
  reload: () => Promise<Post | null>;
}

/** post: 화면이 보이는 글. shown: 화면에 펼쳐 둔 미리보기(있으면 그 상태로 발행한다). */
export async function publishVersion(post: Post, versionId: string, io: PublishIo, shown: PostPublicationPreview | null = null): Promise<PublishOutcome> {
  // 응답을 잃은 앞선 발행이 실제로는 끝났으면 다시 읽은 글에서 드러난다
  const landed = (now: Post | null) => {
    const pub = now?.publication;
    return pub && pub.versionId === versionId && pub.id !== post.publication?.id ? ({ kind: "published", slug: pub.slug } as const) : null;
  };
  const moved = async (): Promise<PublishOutcome> => {
    const now = await io.reload();
    return landed(now) ?? { kind: "moved", now };
  };

  let preview = shown;
  if (!preview) {
    const r = await io.preview(post.id, versionId);
    if (!r.ok) return { kind: "failed", failure: r.failure, uncertain: false };
    preview = r.data;
  }
  if (preview.versionId !== versionId || preview.expectedVersion !== post.version) return moved();
  if (!preview.publishable) return { kind: "blocked", preview };

  const sent = await io.send(preview);
  if (sent.ok) {
    await io.reload();
    return { kind: "published", slug: sent.data.slug };
  }
  const { failure } = sent;
  if (failure.kind === "http" && failure.code === "conflict" && (failure.reason === "preview_changed" || failure.reason === "post_version")) return moved();
  if (!isUncertain(failure)) return { kind: "failed", failure, uncertain: false };
  return landed(await io.reload()) ?? { kind: "failed", failure, uncertain: true };
}
