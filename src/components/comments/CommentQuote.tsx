"use client";

import { useEffect, useRef, useState } from "react";

/** 댓글을 단 당시의 글자(#137 F4). 세 줄을 넘으면 접어 두고, 펼치면 공백과 줄바꿈까지 모두 보인다. */
export default function CommentQuote({ text, onLocate }: { text: string; onLocate?: () => void }) {
  const box = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const observer = new ResizeObserver(() => setLong(el.scrollHeight > el.clientHeight + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, text]);
  const quote = (
    <span ref={box} data-quote className={`whitespace-pre-wrap break-words ${open ? "block" : "line-clamp-3"}`}>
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
      {long && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-xs text-stone-500 hover:text-stone-800">
          {open ? "접기" : "펼치기"}
        </button>
      )}
    </>
  );
}
