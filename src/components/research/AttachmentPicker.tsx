"use client";

import { useContext, useRef, useState, type KeyboardEvent } from "react";
import { attachmentReference, isSwitchedOff, readPage } from "@/lib/research/attachments";
import { getAttachmentFeature, listAttachments } from "@/lib/research/api";
import { useLoad } from "@/lib/research/hooks";
import { LIMITS, type Attachment, type Endpoint, type EvidenceAttachment } from "@/lib/research/types";
import { AttachmentChangesContext } from "@/components/research/AttachmentLink";
import ErrorNotice from "@/components/research/ErrorNotice";
import TargetCombobox from "@/components/research/TargetCombobox";

// #106 첨부와 쪽 고르기: 관계 근거(EvidenceAttachmentPicker)와 본문 참조 넣기(ReferenceInserter).

const fieldClass = "rounded-lg border border-stone-300 px-3 py-1.5 text-sm";

/** 고를 수 있는 첨부. 불러오는 중이면 null. off면 첨부를 쓸 수 없는 서버다. */
function useChoices(materialId: string) {
  const { rev } = useContext(AttachmentChangesContext);
  const { result } = useLoad(`attachment-choices:${materialId}:${rev}`, () => listAttachments(materialId));
  const off = !!result && isSwitchedOff(result);
  const items = !result ? null : result.ok && !off ? result.data.items : [];
  return { items, off, failure: result && !result.ok && !off ? result.failure : null };
}

function Fields({
  items,
  id,
  page,
  saved,
  none,
  label,
  onChange,
  onEnter,
}: {
  items: Attachment[];
  id: string;
  page: string;
  saved?: EvidenceAttachment;
  // 아무것도 고르지 않은 선택지의 글자
  none: string;
  label: string;
  onChange: (patch: { attachmentId?: string; page?: string }) => void;
  onEnter?: () => void;
}) {
  const listed = items.some((a) => a.id === id);
  const savedName = saved?.id === id ? `${saved.fileName} v${saved.version}${saved.deleted ? " (삭제된 첨부)" : ""}` : "삭제된 첨부";
  function onKeyDown(e: KeyboardEvent) {
    if (e.key !== "Enter" || !onEnter) return;
    // 바깥 편집 폼이 저장되지 않게 한다.
    e.preventDefault();
    onEnter();
  }
  return (
    <>
      <select value={id} onChange={(e) => onChange({ attachmentId: e.target.value })} aria-label={`${label}첨부파일`} className={`${fieldClass} min-w-0 max-w-full`}>
        <option value="">{none}</option>
        {id && !listed && <option value={id}>{savedName}</option>}
        {items.map((a) => (
          <option key={a.id} value={a.id}>
            {a.fileName} v{a.version}
            {a.isLatest ? "" : " (이전 버전)"}
          </option>
        ))}
      </select>
      {id && (
        <label className="flex items-center gap-1 text-sm text-stone-900">
          <input
            value={page}
            onChange={(e) => onChange({ page: e.target.value })}
            onKeyDown={onKeyDown}
            inputMode="numeric"
            aria-label={`${label}쪽`}
            className={`${fieldClass} w-20`}
          />
          쪽
        </label>
      )}
    </>
  );
}

/** 관계 근거의 첨부(선택). 그 자료에 첨부가 없으면 아무것도 보이지 않는다. */
export function EvidenceAttachmentPicker({
  materialId,
  id,
  page,
  saved,
  label,
  onChange,
}: {
  materialId: string;
  id: string;
  page: string;
  saved?: EvidenceAttachment;
  label: string;
  onChange: (patch: { attachmentId?: string; page?: string }) => void;
}) {
  const { items, failure } = useChoices(materialId);
  if (failure) return <ErrorNotice failure={failure} prefix="첨부파일 목록을 불러오지 못했습니다." />;
  if (!id && !items?.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Fields items={items ?? []} id={id} page={page} saved={saved} none="첨부파일 고르지 않음" label={label} onChange={onChange} />
    </div>
  );
}

function ReferenceFields({ materialId, onInsert }: { materialId: string; onInsert: (text: string) => string | null }) {
  const { items, off, failure } = useChoices(materialId);
  const [id, setId] = useState("");
  const [page, setPage] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (failure) return <ErrorNotice failure={failure} prefix="첨부파일 목록을 불러오지 못했습니다." />;
  if (!items) return <p className="text-xs text-stone-500">불러오는 중...</p>;
  // 편집하는 사이에 꺼졌을 때만 보인다(처음부터 꺼져 있으면 버튼이 없다).
  if (off) return <p className="text-xs text-stone-500">지금은 첨부파일을 사용할 수 없습니다.</p>;
  if (!items.length) return <p className="text-xs text-stone-500">이 자료에는 첨부파일이 없습니다.</p>;

  function insert() {
    const n = readPage(page);
    if (!items?.some((a) => a.id === id)) return setError("첨부파일을 골라 주세요.");
    if (!n) return setError(`쪽을 1~${LIMITS.attachmentPage} 사이의 숫자로 입력해 주세요.`);
    const problem = onInsert(attachmentReference(id, n));
    setError(problem);
    if (!problem) setPage("");
  }
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <Fields
          items={items}
          id={id}
          page={page}
          none="첨부파일 고르기"
          label="참조할 "
          onChange={(p) => {
            if (p.attachmentId !== undefined) setId(p.attachmentId);
            if (p.page !== undefined) setPage(p.page);
          }}
          onEnter={insert}
        />
        <button type="button" onClick={insert} disabled={!id} className="rounded-lg border border-stone-300 px-3 py-1.5 text-sm text-stone-900 hover:bg-stone-50 disabled:opacity-50">
          커서 자리에 넣기
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
    </div>
  );
}

/**
 * 본문의 커서 자리에 첨부 참조를 넣는다. materialId를 주면(자료 편집) 그 자료의 첨부만, 없으면(문서) 자료부터 고른다.
 * 첨부를 쓸 수 없는 서버에서는 버튼을 보이지 않는다.
 */
export function ReferenceInserter({ materialId, disabled, onInsert }: { materialId?: string; disabled?: boolean; onInsert: (text: string) => string | null }) {
  const [open, setOpen] = useState(false);
  const [material, setMaterial] = useState<Endpoint | null>(null);
  const from = materialId ?? material?.id;
  const { result } = useLoad("attachment-feature", getAttachmentFeature);
  if (!result || isSwitchedOff(result)) return null;
  return (
    <div className="space-y-2">
      <button
        type="button"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className="text-xs font-medium text-indigo-600 hover:text-indigo-800 disabled:opacity-50"
      >
        첨부파일 쪽 참조 넣기
      </button>
      {open && !disabled && (
        <div className="space-y-2 rounded-lg bg-stone-50 p-3 ring-1 ring-stone-200">
          {!materialId && <TargetCombobox type="material" value={material} onChange={setMaterial} fieldClass={fieldClass} verb="참조할" />}
          {from && <ReferenceFields key={from} materialId={from} onInsert={onInsert} />}
        </div>
      )}
    </div>
  );
}

/**
 * textarea의 커서 자리에 글을 넣는다. 고른 글은 지우지 않고 그 뒤에 넣는다. 한 번도 누르지 않은 칸이면 맨 끝에 넣는다.
 * 되돌리기(Ctrl+Z)가 되도록 입력처럼 넣고, 안 되는 브라우저에서만 값을 바꾼다. 넣지 못하면 이유를 돌려준다.
 */
export function useCaretInsert(onChange: (value: string) => void) {
  const box = useRef<HTMLTextAreaElement>(null);
  const used = useRef(false);
  const onFocus = () => {
    used.current = true;
  };
  function insert(text: string): string | null {
    const t = box.current;
    if (!t) return null;
    if (t.value.length + text.length > LIMITS.content) return "본문이 너무 길어 넣을 수 없습니다.";
    const at = used.current ? t.selectionEnd : t.value.length;
    const next = t.value.slice(0, at) + text + t.value.slice(at);
    t.focus();
    t.setSelectionRange(at, at);
    if (!document.execCommand("insertText", false, text)) onChange(next);
    return null;
  }
  return { box, onFocus, insert };
}
