"use client";

import { Suspense, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { getPost, getPostDraft } from "@/lib/posts/api";
import type { Post, PostDraft } from "@/lib/posts/types";
import { useAddressedDraft, type DraftLookup } from "@/lib/research/useAddressedDraft";
import AuthGate from "@/components/research/AuthGate";
import Notice from "@/components/research/Notice";
import { ARTICLE_COLUMN } from "@/components/posts/articleLayout";
import PostEditor from "@/components/posts/PostEditor";
import { writePostPath } from "@/lib/routes";

// #28 새 글: 입력은 서버 초안(postId 없음)으로 자동 저장되고 주소(?draft=)로 복구된다. 임시저장·발행이 글과 첫 버전을 만든다.
// #153: 저장한 뒤에도 이 화면에서 이어 쓴다. 새로고침하면 그 글 화면으로 간다(lookup).

const NEW_PATH = "/write/new/";

async function lookup(id: string): Promise<DraftLookup<PostDraft>> {
  const r = await getPostDraft(id);
  if (r.ok && r.data.state === "active" && r.data.postId === null) return { kind: "active", draft: r.data };
  // 이미 글이 된 초안이거나, 저장한 뒤 이어 쓴 그 글의 초안
  if (r.ok && r.data.state !== "discarded" && r.data.postId) return { kind: "committed", href: writePostPath(r.data.postId) };
  return { kind: "missing" };
}

function NewPostEditorFromAddress() {
  return <NewPostEditor param={useSearchParams().get("draft")} />;
}

function NewPostEditor({ param }: { param: string | null }) {
  const { view, onDraft, onDiscarded } = useAddressedDraft({ param, newPath: NEW_PATH, lookup });
  if (!view) return <p className="text-sm text-stone-500">초안을 불러오는 중...</p>;
  const key = view.key;
  return (
    <div className="space-y-4">
      {view.note && <Notice tone="info">{view.note}</Notice>}
      <NewPostForm key={key} draft={view.draft} onDraft={(d) => onDraft(key, d)} onDiscarded={() => onDiscarded("초안을 버렸습니다.")} />
    </div>
  );
}

function NewPostForm({ draft, onDraft, onDiscarded }: { draft: PostDraft | null; onDraft: (d: PostDraft) => void; onDiscarded: () => void }) {
  const router = useRouter();
  const [post, setPost] = useState<Post | null>(null);
  // 첫 저장에 이어 바로 발행하는 동안에도 방금 만든 글을 다시 읽는다(렌더 시점의 post는 아직 null)
  const postId = useRef<string | null>(null);
  function show(p: Post) {
    postId.current = p.id;
    setPost(p);
  }
  async function reloadPost() {
    if (!postId.current) return null;
    const r = await getPost(postId.current);
    if (!r.ok) return null;
    show(r.data);
    return r.data;
  }
  const openPost = post ? () => router.push(writePostPath(post.id)) : undefined;
  return <PostEditor post={post} draft={draft} onDraft={onDraft} onSaved={show} onClose={openPost} onDiscarded={openPost ?? onDiscarded} onReloadPost={reloadPost} />;
}

export default function NewPostPage() {
  return (
    <div className={ARTICLE_COLUMN}>
      <Link href="/write/" className="text-sm text-stone-500 hover:text-stone-800">
        ← 내 글
      </Link>
      <h1 className="mb-6 mt-2 text-2xl font-bold text-stone-900">새 글</h1>
      <AuthGate>
        <Suspense>
          <NewPostEditorFromAddress />
        </Suspense>
      </AuthGate>
    </div>
  );
}
