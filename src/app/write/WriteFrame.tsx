import type { ReactNode } from "react";

/** 글 쓰기 화면 공통 틀. 편집 중에는 나란히 보기를 위해 페이지 폭을 넓힌다(data-editing). */
export default function WriteFrame({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto max-w-3xl has-[[data-editing]]:max-w-6xl">
      {children}
    </div>
  );
}
