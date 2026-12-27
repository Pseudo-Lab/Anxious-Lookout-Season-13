import type { ReactNode } from "react";

/** 글 쓰기 화면 공통 틀. 편집 중(data-editing)과 댓글이 옆에 놓일 때(data-comments)는 페이지 폭을 넓힌다. 읽는 글은 그 안에서 발행된 글과 같은 단에 놓인다(#157). */
export default function WriteFrame({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl has-[[data-comments]]:max-w-6xl has-[[data-editing]]:max-w-6xl">
      {children}
    </div>
  );
}
