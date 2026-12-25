"use client";

import { useSyncExternalStore } from "react";

// Tailwind의 lg와 같다
const QUERY = "(min-width: 64rem)";
const subscribe = (notify: () => void) => {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
};

/** 본문 오른쪽에 댓글 자리가 들어가는 폭인지(#148). */
export const useBeside = () => useSyncExternalStore(subscribe, () => window.matchMedia(QUERY).matches, () => false);
