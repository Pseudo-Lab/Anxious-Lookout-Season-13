"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import type { AnchorRange, Leaf } from "@/lib/comments/anchor";
import { endTop } from "@/lib/comments/selection";
import { stack } from "@/lib/comments/stack";

export const bodyOf = (versionId: string) => document.querySelector<HTMLElement>(`[data-version="${CSS.escape(versionId)}"]`);

/**
 * 목록의 항목을 각자 자기 범위의 마지막 글자가 있는 줄 옆에 놓는다(#148). anchors는 항목 순서와 같고, 자리가 없는 항목은 맨 위다.
 * 본문이나 항목의 크기가 바뀌면(이미지, 글꼴, 창, 답글) 다시 놓는다. 자리는 state가 아니라 style로 바로 쓴다.
 * 돌려주는 ref를 목록(ul)에 붙인다.
 */
export function useMargin(enabled: boolean, versionId: string, leaves: readonly Leaf[], anchors: readonly (AnchorRange | null)[], pinned: number, keys: string) {
  const list = useRef<HTMLUListElement>(null);
  const place = () => {
    const ul = list.current;
    if (!ul) return;
    if (!enabled) {
      ul.style.minHeight = "";
      return;
    }
    const body = bodyOf(versionId);
    const base = ul.getBoundingClientRect().top;
    const cards = [...ul.children] as HTMLElement[];
    const items = cards.map((el, i) => {
      const anchor = anchors[i];
      const top = body && anchor ? endTop(body, leaves, anchor) : null;
      return { top: top === null ? 0 : top - base, height: el.offsetHeight };
    });
    const { tops, height } = stack(items, pinned);
    cards.forEach((el, i) => (el.style.top = `${tops[i]}px`));
    ul.style.minHeight = `${height}px`;
  };
  const latest = useRef(place);
  useLayoutEffect(() => {
    latest.current = place;
    place();
  });
  useEffect(() => {
    const ul = list.current;
    if (!enabled || !ul) return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => latest.current());
    });
    // 본문 위의 알림이 생겨 본문만 내려가는 것은 글 전체의 높이로 안다
    for (const el of [ul.closest("article"), bodyOf(versionId), ...ul.children]) if (el) observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [enabled, versionId, keys]);
  return list;
}
