"use client";

import { useSyncExternalStore } from "react";

// 가운데 놓인 글의 옆에 댓글이 들어가는 창 폭(#157). 폭은 globals.css의 .comment-room이 정한다. Tailwind의 xl과 같다
const QUERY = "(min-width: 80rem)";
const subscribe = (notify: () => void) => {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
};

/** 본문 오른쪽에 댓글 자리가 들어가는 폭인지(#148). */
export const useBeside = () => useSyncExternalStore(subscribe, () => window.matchMedia(QUERY).matches, () => false);
