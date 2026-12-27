"use client";

import { useLayoutEffect, type ReactNode } from "react";

/** 버전 기록에서 연 이전 버전의 본문과 그 버전의 댓글(#139). 넓으면 나란히, 좁으면 본문 아래에 둔다. beside면 댓글이 각자 글자 옆에 놓인다(#148). */
export default function OldVersionComments({ versionId, beside, onShow, panel, children }: {
  versionId: string;
  beside: boolean;
  // 그 버전의 댓글이 이 자리에 보이는 동안만 versionId, 닫히면 null
  onShow: (versionId: string | null) => void;
  panel: ReactNode;
  children: ReactNode;
}) {
  // 쓰던 입력이 두 곳에 함께 그려지거나 어디에도 없는 순간이 보이지 않게 화면을 그리기 전에 알린다
  useLayoutEffect(() => {
    onShow(versionId);
    return () => onShow(null);
  }, [versionId, onShow]);
  return (
    <div className="@container">
      <div className={beside ? "comment-room-wide grid grid-cols-[minmax(0,1fr)_var(--comment-width)] items-start gap-x-(--comment-gap)" : panel ? "space-y-6 @3xl:grid @3xl:grid-cols-[minmax(0,1fr)_20rem] @3xl:gap-x-8 @3xl:space-y-0" : undefined}>
        {/* 위를 댓글 제목의 높이만큼 비워, 첫 줄의 댓글도 그 줄 옆에 놓인다 */}
        <div className={`min-w-0 ${beside ? "pt-10" : ""}`}>{children}</div>
        {panel && (
          <aside className="comment-margin min-w-0">
            <div className={beside ? undefined : "@3xl:sticky @3xl:top-[calc(var(--site-header-height,4.5rem)+1rem)] @3xl:max-h-[calc(100vh-var(--site-header-height,4.5rem)-2rem)] @3xl:overflow-y-auto @3xl:p-1"}>{panel}</div>
          </aside>
        )}
      </div>
    </div>
  );
}
