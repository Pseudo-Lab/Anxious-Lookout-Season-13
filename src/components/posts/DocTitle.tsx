"use client";

import { getDocument } from "@/lib/research/api";
import { useLoad } from "@/lib/research/hooks";

/** 연결 문서 ID의 현재 제목(본인 문서). 읽지 못하면(보관·삭제·권한) 그렇다고 표시한다. visibility: 독자에게 보이는지도 표시한다. */
export default function DocTitle({ id, visibility = false }: { id: string; visibility?: boolean }) {
  const { result } = useLoad(`document:${id}`, () => getDocument(id));
  if (!result) return <span className="text-stone-500">문서 확인 중...</span>;
  if (!result.ok) return <span className="text-stone-500">(열 수 없는 문서)</span>;
  const title = (
    <>
      {result.data.title || "(제목 없음)"}
      {result.data.archived && <span className="ml-1 text-xs text-amber-700">(보관됨)</span>}
    </>
  );
  if (!visibility) return <span>{title}</span>;
  return (
    <span className="flex items-center gap-2">
      <span className="min-w-0 truncate">{title}</span>
      <span className="shrink-0 rounded-full bg-stone-200 px-2 py-0.5 text-xs text-stone-700">{result.data.publication ? "공개" : "비공개"}</span>
    </span>
  );
}
