"use client";

import { useEffect, useState } from "react";

/** 댓글을 단 당시의 글자(#137 F4). 세 줄을 넘으면 접어 두고, 펼치면 공백과 줄바꿈까지 모두 보인다. 바로 옆에 원문이 있으면(compact) 한 줄만 보인다(#148). */
export default function CommentQuote({ text, compact = false, onLocate }: { text: string; compact?: boolean; onLocate?: () => void }) {
  // 이동 버튼이 생기거나 없어지면 글자 노드가 새로 그려지므로, ref가 아니라 state로 두고 그때마다 다시 잰다
  const [box, setBox] = useState<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useEffect(() => {
    if (!box || open || compact) return;
    const observer = new ResizeObserver(() => setLong(box.scrollHeight > box.clientHeight + 1));
    observer.observe(box);
    return () => observer.disconnect();
  }, [box, open, text, compact]);
  const quote = (
    <span ref={setBox} data-quote className={`whitespace-pre-wrap break-words ${compact ? "line-clamp-1" : open ? "block" : "line-clamp-3"}`}>
      {text}
    </span>
  );
  return (
    <>
      <blockquote className="border-l-2 border-amber-600 pl-3 text-stone-600">
        {onLocate ? (
          <button type="button" onClick={onLocate} title="본문에서 보기" className="block w-full text-left hover:text-stone-900">
            {quote}
          </button>
        ) : (
          quote
        )}
      </blockquote>
      {long && !compact && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-xs text-stone-500 hover:text-stone-800">
          {open ? "접기" : "펼치기"}
        </button>
      )}
    </>
  );
}
