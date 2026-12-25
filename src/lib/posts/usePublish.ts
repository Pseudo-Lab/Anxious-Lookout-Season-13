"use client";

import { getPostPublicationPreview, publishPost } from "@/lib/posts/api";
import type { Post, PostPublicationPreview } from "@/lib/posts/types";
import { useMutation } from "@/lib/research/hooks";
import { publishVersion } from "./publish";

/** 화면의 글을 한 번에 발행한다(#153). reload: 화면의 글을 다시 읽는다. */
export function usePublish(reload: () => Promise<Post | null>) {
  const { run } = useMutation();
  return (post: Post, versionId: string, shown: PostPublicationPreview | null = null) =>
    publishVersion(
      post,
      versionId,
      {
        preview: getPostPublicationPreview,
        // 같은 상태의 previewToken은 같으므로, 결과를 모르는 발행을 다시 누르면 같은 Idempotency-Key로 간다
        send: (p) => run(`post:publish:${p.postId}:${p.versionId}:${p.previewToken}`, (ctx) => publishPost(p, ctx)),
        reload,
      },
      shown
    );
}
