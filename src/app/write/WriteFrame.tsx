import type { ReactNode } from "react";

/** 글 쓰기 화면 공통 틀. 편집 중(data-editing)과 댓글이 있을 때(data-comments)는 나란히 보도록 페이지 폭을 넓힌다. */
export default function WriteFrame({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl has-[[data-comments]]:max-w-6xl has-[[data-editing]]:max-w-6xl">
      {children}
    </div>
  );
}
