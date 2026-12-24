"use client";

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import type { AnchorRange } from "@/lib/comments/anchor";

export const NEW_COMMENT_ID = "new-comment";
const box = () => document.getElementById(NEW_COMMENT_ID);

export interface CommentTarget extends AnchorRange {
  versionId: string;
  quote: string;
  blocks: number;
  // 고른 본문. 같은 버전이 버전 기록에 한 번 더 그려질 수 있다
  source: string;
  // 본문 옆에서 쓴다(#148). 아니면 화면 아래
  beside: boolean;
}

const samePlace = (a: CommentTarget, b: CommentTarget) =>
  a.source === b.source && a.versionId === b.versionId && a.start.blockId === b.start.blockId && a.start.offset === b.start.offset && a.end.blockId === b.end.blockId && a.end.offset === b.end.offset;

/** 새 댓글 하나의 대상과 입력. 입력칸이 본문 옆과 화면 아래를 오가며 다시 그려져도 글자를 잃지 않게 여기 둔다. */
export function useNewComment() {
  const [target, setTarget] = useState<CommentTarget | null>(null);
  const [text, setTextState] = useState("");
  const written = useRef(false);
  const focused = useRef(false);
  // 터치로 입력칸을 누르면 초점이 오기 전에 선택이 먼저 풀린다. 그 사이에 입력칸을 없애지 않는다
  const pressing = useRef(false);

  const setText = useCallback((next: string) => {
    written.current = next !== "";
    setTextState(next);
  }, []);
  const close = useCallback(() => {
    pressing.current = false;
    focused.current = false;
    setText("");
    setTarget(null);
  }, [setText]);

  /** 쓰는 중이면 다른 글자를 고르거나 선택을 풀어도 대상을 바꾸지 않는다. */
  const kept = useCallback(() => written.current || pressing.current || (box()?.contains(document.activeElement) ?? false), []);
  /** 본문의 선택이 바뀔 때마다. next가 null이면 그 본문에서 고른 것이 없다. */
  const pick = useCallback(
    (source: string, next: CommentTarget | null) => {
      if (kept()) return;
      setTarget((prev) => {
        if (!next) return prev?.source === source ? null : prev;
        return prev && samePlace(prev, next) ? prev : next;
      });
    },
    [kept]
  );
  const [focusAt, setFocusAt] = useState<object | null>(null);
  useEffect(() => {
    if (focusAt) box()?.querySelector("textarea")?.focus();
  }, [focusAt]);
  /** 바로 쓰기 시작한다(단축키). 이미 쓰던 것이 있으면 그 입력으로 간다. */
  const write = useCallback(
    (next: CommentTarget) => {
      if (!kept()) setTarget((prev) => (prev && samePlace(prev, next) ? prev : next));
      setFocusAt({});
    },
    [kept]
  );

  // 손을 뗀 뒤 초점이 올 때까지 조금 걸린다
  const release = () => {
    window.setTimeout(() => {
      pressing.current = false;
    }, 500);
  };
  const regionProps = {
    onFocus: () => {
      focused.current = true;
    },
    onBlur: () => {
      focused.current = false;
    },
    onPointerDown: () => {
      pressing.current = true;
    },
    onPointerCancel: release,
    onPointerLeave: release,
    // 입력칸의 빈 곳을 눌러도 바로 쓸 수 있다
    onClick: (e: MouseEvent) => {
      pressing.current = false;
      if (!(e.target as Element).closest("button, textarea")) box()?.querySelector("textarea")?.focus();
    },
  };
  // 본문 옆 입력칸은 스스로 초점을 가져가지 않는다. 자리를 옮겨 다시 그려질 때만 있던 초점을 잇는다
  const takeFocus = () => !target?.beside || focused.current;
  return { target, text, setText, start: setTarget, pick, write, close, takeFocus, regionProps };
}
export type NewComment = ReturnType<typeof useNewComment>;
