"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import BlockRenderer from "@/components/blocks/BlockRenderer";
import { parseBlockDocument } from "@/lib/blocks/document";
import { leaves, quoteOf, slices, type AnchorRange, type Leaf } from "@/lib/comments/anchor";
import { marksFor } from "@/lib/comments/marks";
import { rangeFromSelection } from "@/lib/comments/selection";
import type { PostComment } from "@/lib/comments/types";

export interface CommentTarget extends AnchorRange {
  versionId: string;
  quote: string;
  blocks: number;
}

const NO_LEAVES: Leaf[] = [];
const BUTTON_WIDTH = 96;

/** 댓글을 달 수 있는 본문(#137 F1·F2). 글자를 고르면 그 아래에 버튼이 나온다(마우스·터치·키보드 선택이 같은 경로). */
export default function CommentableBody({
  content,
  versionId,
  comments,
  activeIds,
  onOpen,
  onStart,
}: {
  content: unknown;
  versionId: string;
  comments: readonly PostComment[];
  activeIds: readonly string[];
  onOpen: (ids: string[]) => void;
  // 없으면 새 댓글을 달 수 없다(삭제한 글, 작성 중)
  onStart?: (target: CommentTarget) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const list = useMemo(() => {
    const parsed = parseBlockDocument(content);
    return parsed.ok ? leaves(parsed.doc) : NO_LEAVES;
  }, [content]);
  const items = useMemo(() => marksFor(comments, versionId), [comments, versionId]);
  const [picked, setPicked] = useState<{ range: AnchorRange; top: number; left: number } | null>(null);
  // 버튼을 누르는 동안에는 선택이 풀려도(터치) 고른 범위를 유지한다
  const pressing = useRef(false);
  const enabled = onStart !== undefined;

  useEffect(() => {
    if (!enabled) return;
    let timer = 0;
    const read = () => {
      const el = root.current;
      if (!el || pressing.current) return;
      const selection = document.getSelection();
      const range = rangeFromSelection(el, selection, list);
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
    const onChange = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 150);
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
      pressing.current = false;
      setPicked(null);
    };
  }, [enabled, list]);

  const start = (range: AnchorRange | null) => {
    pressing.current = false;
    const quote = range && quoteOf(list, range);
    if (!range || !quote || !onStart) return;
    setPicked(null);
    onStart({ ...range, versionId, quote, blocks: slices(list, range)!.length });
  };
  // 키보드로 고른 뒤 버튼까지 Tab으로 가지 않아도 되게 한다
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "KeyM" || !e.altKey || !(e.ctrlKey || e.metaKey) || !root.current) return;
      const range = rangeFromSelection(root.current, document.getSelection(), list);
      if (!range) return;
      e.preventDefault();
      start(range);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  return (
    <div className="relative" data-version={versionId}>
      <div ref={root}>
        <BlockRenderer content={content} comments={{ items, activeIds, onOpen }} />
      </div>
      {enabled && picked && (
        <button
          type="button"
          onPointerDown={() => (pressing.current = true)}
          // 마우스로 누를 때 본문 선택이 풀리지 않게 한다
          onMouseDown={(e) => e.preventDefault()}
          onPointerCancel={() => (pressing.current = false)}
          onPointerLeave={() => (pressing.current = false)}
          onClick={() => start(picked.range)}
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
