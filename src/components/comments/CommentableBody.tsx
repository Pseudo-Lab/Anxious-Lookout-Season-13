"use client";

import { memo, useEffect, useId, useMemo, useRef, useState, type PointerEvent } from "react";
import BlockRenderer from "@/components/blocks/BlockRenderer";
import { quoteOf, slices, type AnchorRange } from "@/lib/comments/anchor";
import { paint } from "@/lib/comments/highlight";
import { commentsOn, marksFor } from "@/lib/comments/marks";
import { rangeFromSelection, rangeOf } from "@/lib/comments/selection";
import type { PostComment } from "@/lib/comments/types";
import { useLeaves } from "./useLeaves";
import type { CommentTarget, NewComment } from "./useNewComment";

const BUTTON_WIDTH = 96;
// 글자를 고르거나 옆에서 댓글을 쓰는 동안 본문을 다시 그리지 않는다
const Body = memo(BlockRenderer);
// 다른 입력칸에 쓰는 동안에도 본문의 선택이 남아 있는 브라우저가 있다(Firefox)
const isTyping = () => document.activeElement?.matches("input, textarea, select") ?? false;

/**
 * 댓글을 달 수 있는 본문(#137 F1·F2). 본문 옆에 자리가 있으면(beside) 고르는 대로 입력칸이 따라오고(#148),
 * 없으면 고른 글자 아래에 버튼이 나온다. 마우스·터치·키보드 선택이 같은 경로다.
 */
export default function CommentableBody({
  content,
  versionId,
  comments,
  activeIds,
  showsResolved,
  onOpen,
  beside,
  canWrite,
  fresh,
}: {
  content: unknown;
  versionId: string;
  comments: readonly PostComment[];
  activeIds: readonly string[];
  // 해결된 목록을 보는 중이면 누른 댓글의 범위도 칠한다(본문 표시는 열린 댓글에만 있다)
  showsResolved: boolean;
  onOpen: (ids: string[]) => void;
  // 이 본문의 댓글이 오른쪽에 놓인다
  beside: boolean;
  // 새 댓글을 달 수 있다(삭제한 글, 아래 입력창으로 작성 중이면 아니다)
  canWrite: boolean;
  fresh: NewComment;
}) {
  const root = useRef<HTMLDivElement>(null);
  const source = useId();
  const list = useLeaves(content);
  const latestOpen = useRef(onOpen);
  useEffect(() => {
    latestOpen.current = onOpen;
  });
  const marks = useMemo(() => ({ items: marksFor(comments, versionId), activeIds, onOpen: (ids: string[]) => latestOpen.current(ids) }), [comments, versionId, activeIds]);
  const { target, pick, write, start } = fresh;
  const mode = !canWrite ? "off" : beside ? "beside" : "button";

  // 쓰는 대상과, 눌러 둔 해결된 댓글의 범위
  const own = target?.source === source ? target : null;
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const resolved = showsResolved ? commentsOn(comments, versionId).filter((c) => c.state === "resolved" && activeIds.includes(c.id)).map((c) => c.anchor) : [];
    return paint([...(own ? [own] : []), ...resolved].flatMap((a) => rangeOf(el, list, a) ?? []));
  }, [own, showsResolved, comments, versionId, activeIds, list]);

  const [picked, setPicked] = useState<{ range: AnchorRange; top: number; left: number } | null>(null);
  // 버튼을 누르는 동안에는 선택이 풀려도(터치) 고른 범위를 유지한다
  const pressing = useRef(false);
  useEffect(() => {
    if (mode === "off") return;
    const targetOf = (range: AnchorRange): CommentTarget | null => {
      const quote = quoteOf(list, range);
      return quote ? { ...range, versionId, quote, blocks: slices(list, range)!.length, source, beside: true } : null;
    };
    let timer = 0;
    let changed = false;
    const read = () => {
      const el = root.current;
      if (!el || pressing.current) return;
      const selection = document.getSelection();
      const range = isTyping() ? null : rangeFromSelection(el, selection, list);
      if (mode === "beside") {
        // 초점만 옮겨 간 것이면 닫기만 한다. 취소한 뒤 남아 있던 선택으로 다시 열리지 않게
        if (!range || changed) pick(source, range && targetOf(range));
        changed = false;
        return;
      }
      if (!range) return setPicked(null);
      const rects = selection!.getRangeAt(0).getClientRects();
      const last = rects[rects.length - 1] ?? el.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      setPicked({
        range,
        top: Math.min(last.bottom, box.bottom) - box.top + 8,
        left: Math.max(0, Math.min(last.right - box.left - BUTTON_WIDTH / 2, box.width - BUTTON_WIDTH)),
      });
    };
    // 드래그하는 동안에는 자리를 옮기지 않고 멈춘 뒤에 보인다
    const later = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 150);
    };
    const onChange = () => {
      changed = true;
      later();
    };
    // 키보드로 고른 뒤 입력칸이나 버튼까지 Tab으로 가지 않아도 되게 한다
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "KeyM" || !e.altKey || !(e.ctrlKey || e.metaKey) || !root.current) return;
      const range = rangeFromSelection(root.current, document.getSelection(), list);
      const next = range && targetOf(range);
      if (!next) return;
      e.preventDefault();
      if (mode === "beside") return write(next);
      setPicked(null);
      start({ ...next, beside: false });
    };
    document.addEventListener("selectionchange", onChange);
    document.addEventListener("keydown", onKey);
    if (mode === "beside") document.addEventListener("focusout", later);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("focusout", later);
      pressing.current = false;
      setPicked(null);
      if (mode === "beside") pick(source, null);
    };
  }, [mode, list, versionId, source, pick, write, start]);

  // 본문에서 드래그하는 동안 옆 댓글이 선택에 끌려 들어오지 않게 한다(globals.css)
  function guard(e: PointerEvent) {
    // 다른 버튼은 메뉴가 열리면서 뗀 것을 알 수 없다
    if (e.button !== 0) return;
    const html = document.documentElement;
    const done = () => {
      html.removeAttribute("data-selecting");
      window.removeEventListener("pointerup", done);
      window.removeEventListener("pointercancel", done);
    };
    html.setAttribute("data-selecting", "");
    window.addEventListener("pointerup", done);
    window.addEventListener("pointercancel", done);
  }

  return (
    <div className="relative" data-version={versionId} data-beside={beside || undefined} onPointerDown={mode === "beside" ? guard : undefined}>
      <div ref={root}>
        <Body content={content} comments={marks} />
      </div>
      {mode === "button" && picked && (
        <button
          type="button"
          onPointerDown={() => (pressing.current = true)}
          // 마우스로 누를 때 본문 선택이 풀리지 않게 한다
          onMouseDown={(e) => e.preventDefault()}
          onPointerCancel={() => (pressing.current = false)}
          onPointerLeave={() => (pressing.current = false)}
          onClick={() => {
            pressing.current = false;
            const { range } = picked;
            const quote = quoteOf(list, range);
            if (!quote) return;
            setPicked(null);
            start({ ...range, versionId, quote, blocks: slices(list, range)!.length, source, beside: false });
          }}
          aria-keyshortcuts="Control+Alt+M"
          title="댓글 달기 (Ctrl+Alt+M)"
          style={{ top: picked.top, left: picked.left, width: BUTTON_WIDTH }}
          className="absolute z-30 rounded-lg bg-indigo-600 py-2 text-sm font-medium text-white shadow-lg hover:bg-indigo-700"
        >
          댓글 달기
        </button>
      )}
    </div>
  );
}
