"use client";

import { cardsFor, type Card } from "@/lib/comments/draft";
import { commentsOn } from "@/lib/comments/marks";
import type { PostComment } from "@/lib/comments/types";
import CommentCard from "./CommentCard";
import type { CommentStore } from "./usePostComments";

export type CommentTab = PostComment["state"];
const TABS: { key: CommentTab; label: string }[] = [
  { key: "open", label: "열림" },
  { key: "resolved", label: "해결됨" },
];
const NO_CARDS: Card[] = [];

/** 한 버전의 댓글 모음(#137 F3, #139). 열린 것과 해결된 것을 나눠 보인다. */
export default function CommentPanel({
  items,
  versionId,
  oldNumber,
  stray = NO_CARDS,
  store,
  tab,
  onTab,
  activeIds,
  readOnly,
  onLocate,
  onSaved,
}: {
  // 글의 모든 댓글
  items: readonly PostComment[];
  versionId: string;
  // 버전 기록에서 연 이전 버전이면 그 번호
  oldNumber?: number;
  // 화면에 없는 버전의 댓글에 쓰던 입력. 저장하거나 취소할 때까지 여기 둔다
  stray?: Card[];
  store: CommentStore;
  tab: CommentTab;
  onTab: (tab: CommentTab) => void;
  activeIds: readonly string[];
  readOnly: boolean;
  // 본문에 표시된 자리로 이동한다. 그 댓글의 자리가 없으면 undefined
  onLocate: (c: PostComment) => (() => void) | undefined;
  onSaved: (c: PostComment) => void;
}) {
  const title = oldNumber === undefined ? "댓글" : `v${oldNumber} 댓글`;
  const Heading = oldNumber === undefined ? "h2" : "h3";
  const own = commentsOn(items, versionId);
  const card = ({ comment: c, deleted }: Card, showVersion: boolean) => (
    <CommentCard
      key={c.id}
      comment={c}
      deleted={deleted}
      store={store}
      active={activeIds.includes(c.id)}
      readOnly={readOnly || deleted}
      showVersion={showVersion}
      onLocate={deleted ? undefined : onLocate(c)}
      onSaved={onSaved}
    />
  );
  return (
    <section aria-label={title} className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Heading className="text-lg font-semibold text-stone-900">{title}</Heading>
        <div role="group" aria-label="댓글 상태" className="flex gap-1 text-sm">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              aria-pressed={tab === t.key}
              onClick={() => onTab(t.key)}
              className="rounded-full px-3 py-1 text-stone-600 hover:bg-stone-100 aria-pressed:bg-stone-200 aria-pressed:font-medium aria-pressed:text-stone-900"
            >
              {t.label} {own.filter((c) => c.state === t.key).length}
            </button>
          ))}
        </div>
      </div>
      {/* 한 목록에 이어 그려야 카드가 다른 버전의 것이 되는 순간에도 입력 중인 초점이 유지된다 */}
      <ul className="space-y-3">{[...stray.map((x) => card(x, true)), ...cardsFor(items, store.drafts, versionId, tab).map((x) => card(x, false))]}</ul>
    </section>
  );
}
