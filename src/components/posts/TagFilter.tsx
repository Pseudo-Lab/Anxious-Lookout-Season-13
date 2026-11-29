"use client";

import { useDeferredValue, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { listPostTags } from "@/lib/posts/api";
import { useLoad } from "@/lib/research/hooks";
import { inputClass } from "@/components/research/ItemForms";

/**
 * #121: 글 목록의 태그 필터. 브라우저 <datalist> 대신 칸 바로 아래에 칸 폭으로 겹쳐 뜨는 목록(ARIA 1.2 combobox + listbox).
 * 후보는 입력한 글자로 서버에서 찾는다(post-tags ?q=, #119 A7·O10). ↑/↓로 옮기고 Enter로 고르며 Escape·바깥 누름·초점 이동으로 닫는다.
 * 고르면 바로 적용(onApply)하고, 칸을 비우면 태그 조건을 뺀다. 후보를 고르지 않고 Enter를 누르면 바깥 폼 제출(쓴 글자를 태그로)로 간다.
 * 리뷰 round1: 목록 안(스크롤바 포함)을 누르는 동안 생기는 blur로는 닫지 않고 손을 떼면 칸으로 초점을 돌린다. 후보는 기본 버튼 click
 * (보조 기술의 click 활성화 포함)으로만 고른다. Escape로 닫은 뒤 칸을 다시 누르면 열린다.
 */
export default function TagFilter({ value, onChange, onApply }: { value: string; onChange: (v: string) => void; onApply: (tag: string) => void }) {
  const id = useId();
  const listId = `${id}-list`;
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // 목록 안을 누르고 있는 동안(스크롤바 끌기 포함) 칸의 blur로 닫지 않는다
  const pressInList = useRef(false);
  // -1: 아직 후보를 고르지 않음(Enter는 폼 제출)
  const [active, setActive] = useState(-1);
  const query = useDeferredValue(value.trim().slice(0, 50));
  const tags = useLoad(`post-browser-tags:${query}`, () => listPostTags(null, query || undefined));
  const options = tags.result?.ok ? tags.result.data.items : [];
  const loaded = !!tags.result;
  const failed = !!tags.result && !tags.result.ok;
  const activeIndex = active < options.length ? active : -1;
  const optionId = (i: number) => `${listId}-${i}`;

  // 키보드로 옮긴 후보가 목록 상자 밖이면 보이게 스크롤한다
  useEffect(() => {
    if (open && activeIndex >= 0) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, listId]);

  function choose(i: number) {
    const t = options[i];
    if (!t) return;
    onChange(t.tag);
    onApply(t.tag);
    setOpen(false);
    setActive(-1);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) setOpen(true);
      setActive((a) => Math.min((a < options.length ? a : -1) + 1, options.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) setOpen(true);
      setActive((a) => (a <= 0 ? (options.length ? options.length - 1 : -1) : Math.min(a, options.length) - 1));
    } else if (e.key === "Enter" && open && activeIndex >= 0) {
      e.preventDefault();
      choose(activeIndex);
    } else if (e.key === "Enter") {
      // 후보를 고르지 않은 Enter는 폼 제출(쓴 글자를 태그로 적용)에 맡기고 목록만 닫는다
      setOpen(false);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setActive(-1);
    }
  }

  const listShown = open && options.length > 0;
  const statusText = !open || options.length > 0 ? "" : failed ? "태그를 불러오지 못했습니다" : !loaded ? "찾는 중..." : query ? "맞는 태그가 없습니다" : "아직 태그가 없습니다";

  // 목록(또는 상태 줄) 안을 누르는 동안(스크롤바 끌기 포함) 칸의 blur로 닫지 않고, 손을 떼면 칸으로 초점을 돌린다
  function holdOpen() {
    pressInList.current = true;
    const release = () => {
      pressInList.current = false;
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
      if (document.activeElement !== inputRef.current) inputRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
  }

  return (
    <div className="flex items-center gap-2 text-sm text-stone-700">
      <label htmlFor={id} className="shrink-0">
        태그
      </label>
      <div className="relative min-w-0 flex-1">
        <input
          ref={inputRef}
          id={id}
          type="text"
          role="combobox"
          aria-expanded={listShown}
          aria-controls={listShown ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={listShown && activeIndex >= 0 ? optionId(activeIndex) : undefined}
          value={value}
          maxLength={100}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            const v = e.target.value;
            onChange(v);
            setActive(-1);
            setOpen(true);
            if (v === "") onApply("");
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => {
            if (pressInList.current) return;
            setOpen(false);
            setActive(-1);
          }}
          onKeyDown={onKeyDown}
          placeholder="태그 찾기"
          className={`${inputClass} w-full`}
        />
        {/* 리뷰 round3(axe aria-required-children): listbox는 고를 후보가 있을 때만 둔다. 찾는 중·0건·실패는 같은 자리의 상태 줄(role=status)로 알린다.
            상태 줄은 늘 DOM에 두고 글자만 바꾼다(라이브 영역이 처음부터 있어야 바뀐 내용이 읽힌다). */}
        {listShown && (
          <ul
            id={listId}
            role="listbox"
            aria-label="태그 후보"
            onPointerDown={holdOpen}
            className="absolute inset-x-0 top-full z-20 mt-1 max-h-60 overflow-y-auto overscroll-contain rounded-lg bg-white py-1 shadow-lg ring-1 ring-stone-200"
          >
            {options.map((t, i) => (
              <li
                key={t.tag}
                id={optionId(i)}
                role="option"
                aria-selected={i === activeIndex}
                aria-label={`${t.tag} 글 ${t.count}편`}
                // 누를 때는 칸의 초점만 지키고, 고르기는 기본 버튼 click(보조 기술의 click 활성화 포함)에서 한다
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(i)}
                onMouseEnter={() => setActive(i)}
                className={`flex cursor-pointer items-baseline justify-between gap-3 px-3 py-2 ${i === activeIndex ? "bg-indigo-50 text-indigo-800" : "text-stone-900"}`}
              >
                <span className="min-w-0 break-words">{t.tag}</span>
                <span aria-hidden="true" className="shrink-0 text-xs tabular-nums text-stone-600">
                  {t.count}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div
          role="status"
          data-tag-status=""
          hidden={!statusText}
          onPointerDown={holdOpen}
          className={`absolute inset-x-0 top-full z-20 mt-1 rounded-lg bg-white px-3 py-2 shadow-lg ring-1 ring-stone-200 ${failed ? "text-amber-800" : "text-stone-600"}`}
        >
          {statusText}
        </div>
      </div>
    </div>
  );
}
