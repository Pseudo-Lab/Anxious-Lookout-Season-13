"use client";

import { useLayoutEffect, type ReactNode } from "react";

/** 버전 기록에서 연 이전 버전의 본문과 그 버전의 댓글(#139). 넓으면 나란히, 좁으면 본문 아래에 둔다. */
export default function OldVersionComments({ versionId, onShow, panel, children }: {
  versionId: string;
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
      <div className={panel ? "space-y-6 @3xl:grid @3xl:grid-cols-[minmax(0,1fr)_20rem] @3xl:gap-x-8 @3xl:space-y-0" : undefined}>
        <div className="min-w-0">{children}</div>
        {panel && (
          <aside className="min-w-0">
            <div className="@3xl:sticky @3xl:top-[calc(var(--site-header-height,4.5rem)+1rem)] @3xl:max-h-[calc(100vh-var(--site-header-height,4.5rem)-2rem)] @3xl:overflow-y-auto @3xl:p-1">{panel}</div>
          </aside>
        )}
      </div>
    </div>
  );
}
