"use client";

import { cardsFor } from "@/lib/comments/draft";
import type { PostComment } from "@/lib/comments/types";
import CommentCard from "./CommentCard";
import type { CommentStore } from "./usePostComments";

export type CommentTab = PostComment["state"];
const TABS: { key: CommentTab; label: string }[] = [
  { key: "open", label: "열림" },
  { key: "resolved", label: "해결됨" },
];

/** 댓글 모음(#137 F3). 열린 것과 해결된 것을 나눠 보인다. */
export default function CommentPanel({
  items,
  store,
  tab,
  onTab,
  activeIds,
  readOnly,
  onLocate,
}: {
  items: PostComment[];
  store: CommentStore;
  tab: CommentTab;
  onTab: (tab: CommentTab) => void;
  activeIds: readonly string[];
  readOnly: boolean;
  // 본문에 표시된 자리로 이동한다. 그 댓글의 자리가 없으면 undefined
  onLocate: (c: PostComment) => (() => void) | undefined;
}) {
  return (
    <section aria-label="댓글" className="space-y-3">
      <div className="flex items-center gap-3">
        <h2 className="text-lg font-semibold text-stone-900">댓글</h2>
        <div role="group" aria-label="댓글 상태" className="flex gap-1 text-sm">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              aria-pressed={tab === t.key}
              onClick={() => onTab(t.key)}
              className="rounded-full px-3 py-1 text-stone-600 hover:bg-stone-100 aria-pressed:bg-stone-200 aria-pressed:font-medium aria-pressed:text-stone-900"
            >
              {t.label} {items.filter((c) => c.state === t.key).length}
            </button>
          ))}
        </div>
      </div>
      <ul className="space-y-3">
        {cardsFor(items, store.drafts, tab).map(({ comment: c, deleted }) => (
          <CommentCard
            key={c.id}
            comment={c}
            deleted={deleted}
            store={store}
            active={activeIds.includes(c.id)}
            readOnly={readOnly || deleted}
            onLocate={deleted ? undefined : onLocate(c)}
          />
        ))}
      </ul>
    </section>
  );
}
