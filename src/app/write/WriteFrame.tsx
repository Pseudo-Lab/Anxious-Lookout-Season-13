import type { ReactNode } from "react";

/** 글 쓰기 화면 공통 틀. 댓글이 있을 때(data-comments)와 편집 중(data-editing, 버전 기록의 댓글 자리)에는 넓힌다. 편집기는 그 안에서 발행된 글의 단에 놓인다(#155). */
export default function WriteFrame({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl has-[[data-comments]]:max-w-6xl has-[[data-editing]]:max-w-6xl">
      {children}
    </div>
  );
}
