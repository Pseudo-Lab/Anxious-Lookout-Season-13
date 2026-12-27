"use client";

import { useEffect, useRef, useState } from "react";
import { codePointLength } from "@/lib/comments/anchor";
import { COMMENT_LIMITS } from "@/lib/comments/types";

/** 댓글·답글 입력. 저장에 실패하면 입력을 그대로 둔다(닫는 것은 호출 측). Ctrl/⌘+Enter로 저장, 비어 있으면 Esc로 닫는다. */
export default function CommentForm({
  label,
  placeholder,
  submitLabel,
  initial = "",
  original = initial,
  busy,
  blocked = false,
  takeFocus,
  onChange,
  onSubmit,
  onCancel,
}: {
  label: string;
  placeholder?: string;
  submitLabel: string;
  initial?: string;
  // 지금 저장된 글자. 입력이 이것과 같으면 저장할 것이 없다
  original?: string;
  busy: boolean;
  // 입력과 상관없이 저장할 수 없는 상태(선택 범위가 상한을 넘음 등)
  blocked?: boolean;
  // 그려질 때 초점을 받을지. 없으면 받는다
  takeFocus?: () => boolean;
  onChange?: (body: string) => void;
  onSubmit: (body: string) => void;
  onCancel: () => void;
}) {
  const [body, setBody] = useState(initial);
  const box = useRef<HTMLTextAreaElement>(null);
  const wantsFocus = useRef(takeFocus);
  useEffect(() => {
    const el = box.current;
    if (!el || wantsFocus.current?.() === false) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const length = codePointLength(body.trim());
  const over = length > COMMENT_LIMITS.body;
  const ready = !busy && !blocked && !over && length > 0 && body.trim() !== original.trim();
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSubmit(body.trim());
      }}
    >
      <textarea
        ref={box}
        value={body}
        // 보내는 동안 고친 글자가 저장 응답과 함께 사라지지 않게 한다
        readOnly={busy}
        onChange={(e) => {
          setBody(e.target.value);
          onChange?.(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) e.currentTarget.form?.requestSubmit();
          else if (e.key === "Escape" && !busy && body.trim() === original.trim()) onCancel();
        }}
        rows={3}
        aria-label={label}
        placeholder={placeholder}
        aria-invalid={over || undefined}
        className="w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900"
      />
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 text-sm">
        {over && (
          <span role="status" className="mr-auto text-red-700">
            {length.toLocaleString()} / {COMMENT_LIMITS.body.toLocaleString()}
          </span>
        )}
        <button type="button" onClick={onCancel} disabled={busy} className="text-stone-500 hover:text-stone-800 disabled:opacity-50">
          취소
        </button>
        <button type="submit" disabled={!ready} className="rounded-lg bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
