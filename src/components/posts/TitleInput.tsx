"use client";

import { useId, type ChangeEvent } from "react";
import { oneLine } from "@/lib/posts/title";
import { LIMITS } from "@/lib/research/types";
import { ARTICLE_TITLE } from "./articleLayout";

/**
 * 글 제목(#155). 발행된 글의 제목과 글자·폭이 같고, 길면 줄이 바뀌어 전부 보인다.
 * 테두리와 안쪽 여백은 단 바깥으로 내어 글자 폭을 줄이지 않는다.
 * 높이는 같은 글자를 담은 보이지 않는 ::after가 정한다(textarea는 스스로 늘어나지 않는 브라우저가 있다).
 */
export default function TitleInput({ title, onChange, readOnly }: { title: string; onChange: (title: string) => void; readOnly?: boolean }) {
  const id = useId();
  const shown = oneLine(title);

  function change(e: ChangeEvent<HTMLTextAreaElement>) {
    const el = e.target;
    // 조합을 끝내는 Enter나 화면 키보드의 줄바꿈은 없애고, 붙여 넣은 줄바꿈은 띄어쓰기로 바꾼다
    const type = (e.nativeEvent as InputEvent).inputType;
    const separator = type === "insertLineBreak" || type === "insertParagraph" ? "" : " ";
    const next = oneLine(el.value, separator);
    if (next !== el.value) {
      const caret = oneLine(el.value.slice(0, el.selectionEnd), separator).length;
      el.value = next;
      el.setSelectionRange(caret, caret);
    }
    onChange(next);
  }

  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-stone-900">
        제목
      </label>
      <div
        data-title={shown}
        className={`${ARTICLE_TITLE} -mx-4 grid grid-cols-[minmax(0,1fr)] rounded-lg ring-1 ring-stone-300 focus-within:ring-indigo-500 after:invisible after:col-start-1 after:row-start-1 after:px-4 after:py-2 after:whitespace-pre-wrap after:content-[attr(data-title)_'_']`}
      >
        <textarea
          id={id}
          rows={1}
          value={shown}
          onChange={change}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) e.preventDefault();
          }}
          maxLength={LIMITS.title}
          readOnly={readOnly}
          className="col-start-1 row-start-1 w-full resize-none overflow-hidden rounded-lg px-4 py-2 break-keep wrap-break-word read-only:bg-stone-50 focus:outline-none"
        />
      </div>
    </div>
  );
}
