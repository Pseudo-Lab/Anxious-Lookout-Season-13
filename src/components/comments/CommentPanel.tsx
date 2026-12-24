"use client";

import type { ReactNode } from "react";
import { byEnd, type AnchorRange } from "@/lib/comments/anchor";
import { cardsFor, type Card } from "@/lib/comments/draft";
import { commentsOn } from "@/lib/comments/marks";
import { rangeOf } from "@/lib/comments/selection";
import type { PostComment } from "@/lib/comments/types";
import CommentCard from "./CommentCard";
import type { CommentStore } from "./usePostComments";
import { useLeaves } from "./useLeaves";
import { bodyOf, useMargin } from "./useMargin";

export type CommentTab = PostComment["state"];
const TABS: { key: CommentTab; label: string }[] = [
  { key: "open", label: "열림" },
  { key: "resolved", label: "해결됨" },
];
const NO_CARDS: Card[] = [];
const NEW = "new";

/** 한 버전의 댓글 모음(#137 F3, #139). 열린 것과 해결된 것을 나눠 보인다. beside면 각자 본문의 자기 글자 옆에 놓는다(#148). */
export default function CommentPanel({
  items,
  versionId,
  content,
  oldNumber,
  stray = NO_CARDS,
  store,
  tab,
  onTab,
  activeIds,
  readOnly,
  beside,
  composer,
  onActivate,
  onLocate,
  onSaved,
}: {
  // 글의 모든 댓글
  items: readonly PostComment[];
  versionId: string;
  // 그 버전의 본문
  content: unknown;
  // 버전 기록에서 연 이전 버전이면 그 번호
  oldNumber?: number;
  // 화면에 없는 버전의 댓글에 쓰던 입력. 저장하거나 취소할 때까지 여기 둔다
  stray?: Card[];
  store: CommentStore;
  tab: CommentTab;
  onTab: (tab: CommentTab) => void;
  activeIds: readonly string[];
  readOnly: boolean;
  beside: boolean;
  // 이 본문에서 고른 글자 옆에 놓을 입력칸
  composer: { at: AnchorRange; node: ReactNode } | null;
  onActivate: (c: PostComment) => void;
  // 본문에 표시된 자리로 이동한다. 그 댓글의 자리가 없으면 undefined
  onLocate: (c: PostComment) => (() => void) | undefined;
  onSaved: (c: PostComment) => void;
}) {
  const title = oldNumber === undefined ? "댓글" : `v${oldNumber} 댓글`;
  const Heading = oldNumber === undefined ? "h2" : "h3";
  const own = commentsOn(items, versionId);
  const leaves = useLeaves(content);

  function activate(c: PostComment, reveal: boolean) {
    onActivate(c);
    const body = reveal && c.anchor.versionId === versionId && bodyOf(versionId);
    const rects = body ? [...(rangeOf(body, leaves, c.anchor)?.getClientRects() ?? [])] : [];
    // 80: 화면 위에 붙은 상단 바에 가려진 줄은 보이지 않는 것으로 친다
    const visible = rects.some((r) => r.bottom > 80 && r.top < window.innerHeight);
    if (rects.length > 0 && !visible) window.scrollBy({ top: rects[0].top - window.innerHeight / 3 });
  }
  const row = ({ comment: c, deleted }: Card, isStray: boolean): { key: string; at: AnchorRange | null; node: ReactNode } => ({
    key: c.id,
    at: isStray ? null : c.anchor,
    node: (
      <CommentCard
        key={c.id}
        comment={c}
        deleted={deleted}
        store={store}
        active={activeIds.includes(c.id)}
        readOnly={readOnly || deleted}
        showVersion={isStray}
        beside={beside}
        onActivate={deleted ? undefined : (reveal) => activate(c, reveal)}
        onLocate={deleted ? undefined : onLocate(c)}
        onSaved={onSaved}
      />
    ),
  });
  const strays = stray.map((x) => row(x, true));
  const rows = cardsFor(items, store.drafts, versionId, tab).map((x) => row(x, false));
  const empty = strays.length + rows.length + own.length === 0;
  if (beside) {
    if (composer) rows.push({ key: NEW, at: composer.at, node: <li key={NEW} className="absolute inset-x-0 z-10">{composer.node}</li> });
    // 읽는 순서를 본문 순서와 맞춘다. 화면에서의 자리는 useMargin이 정한다
    const compare = byEnd(leaves);
    rows.sort((a, b) => compare(a.at!, b.at!));
  }
  const all = [...strays, ...rows];
  const pinned = all.findIndex((r) => r.key === (composer ? NEW : activeIds[0]));
  const list = useMargin(beside, versionId, leaves, all.map((r) => r.at), pinned, all.map((r) => r.key).join(" "));

  return (
    <section aria-label={empty ? undefined : title} className="space-y-3">
      {/* 첫 댓글이 생겨 제목이 나와도 쓰던 자리가 움직이지 않게 비워 둔다 */}
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 ${beside ? "min-h-7" : ""}`}>
        {!empty && (
          <>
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
          </>
        )}
      </div>
      {/* 한 목록에 이어 그려야 카드가 다른 버전의 것이 되는 순간에도 입력 중인 초점이 유지된다 */}
      <ul ref={list} className={beside ? "relative" : "space-y-3"}>
        {all.map((r) => r.node)}
      </ul>
    </section>
  );
}
