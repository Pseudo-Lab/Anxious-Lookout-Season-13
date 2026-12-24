"use client";

import { createContext, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { describeFailure, type FetchFailure } from "@/lib/api/client";
import { attachmentIds } from "@/lib/research/attachments";
import { attachmentFileUrl, fetchAttachmentFile, getAttachmentStates, researchErrorMessage } from "@/lib/research/api";
import { LIMITS, type AttachmentState } from "@/lib/research/types";

// #106 첨부를 여는 링크. 본문 참조, 관계 근거, 첨부 목록이 모두 이것을 쓴다.
// 누르면 원본을 내려받는다. 브라우저에서 바로 여는 것은 결정을 기다리는 중이라, 바뀌면 useOpenAttachment만 고친다.

/** 이 화면에서 올리거나 지운 것. 이미 그려진 참조와 고르기 목록이 다시 불러오지 않고도 따라오게 한다. */
export interface AttachmentChanges {
  rev: number;
  deleted: ReadonlySet<string>;
}
export const NO_CHANGES: AttachmentChanges = { rev: 0, deleted: new Set() };
export const AttachmentChangesContext = createContext<AttachmentChanges>(NO_CHANGES);

const SAVED_URL_MS = 60_000;

function saveFile(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  // 저장이 시작된 뒤에 지운다.
  setTimeout(() => URL.revokeObjectURL(url), SAVED_URL_MS);
}

// 주소로 바로 보내지 않고 받아서 저장한다. 저장소 장애나 동시 전송 초과를 이 화면에서 알리기 위해서다.
function useOpenAttachment(id: string, fileName: string) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<FetchFailure | null>(null);
  async function open() {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const res = await fetchAttachmentFile(id);
    setBusy(false);
    if (res.ok) saveFile(res.data, fileName);
    else setFailure(res.failure);
  }
  return { open, busy, failure };
}

export function AttachmentLink({
  attachment,
  label,
  children,
}: {
  attachment: { id: string; fileName: string; version: number; deleted?: boolean };
  // 링크 글자만으로 어느 파일인지 알 수 없을 때 읽어 주는 이름
  label?: string;
  children: ReactNode;
}) {
  const { id, fileName, version } = attachment;
  const { deleted } = useContext(AttachmentChangesContext);
  const { open, busy, failure } = useOpenAttachment(id, fileName);
  if (attachment.deleted || deleted.has(id)) return <span className="text-stone-500">{children} (삭제된 첨부)</span>;

  function onClick(e: MouseEvent) {
    // 새 탭·창으로 여는 조작은 브라우저에 맡긴다(서버가 언제나 내려받기로 준다).
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    void open();
  }
  return (
    <>
      <a
        href={attachmentFileUrl(id)}
        download={fileName}
        onClick={onClick}
        title={`${fileName} v${version}`}
        aria-label={label}
        aria-busy={busy || undefined}
        className="text-indigo-600 hover:text-indigo-800"
      >
        {children}
      </a>
      {busy && (
        <span role="status" className="text-xs text-stone-500">
          {" "}
          받는 중…
        </span>
      )}
      {failure && (
        <span role="alert" className="text-xs text-red-700">
          {" "}
          받지 못했습니다. {researchErrorMessage(failure) ?? describeFailure(failure)}
        </span>
      )}
    </>
  );
}

// ---- 본문 참조 ----

// 소유자 화면(OwnerMarkdown)만 채운다. 비어 있으면(공개 화면 등) 참조는 글자로만 남는다.
const ReferenceContext = createContext<ReadonlyMap<string, AttachmentState> | null>(null);

/** SafeMarkdown이 `attachment:` 링크 자리에 그린다. 모르는 첨부와 기능이 꺼진 때는 글자만 보인다. */
export function AttachmentReference({ id, children }: { id: string; children: ReactNode }) {
  const state = useContext(ReferenceContext)?.get(id);
  if (!state) return <span className="text-stone-500">{children}</span>;
  return <AttachmentLink attachment={state}>{children}</AttachmentLink>;
}

/** 본문이 가리키는 첨부의 상태를 불러와 그 안의 참조를 켠다. */
export function AttachmentReferences({ content, children }: { content: string; children: ReactNode }) {
  const [states, setStates] = useState<ReadonlyMap<string, AttachmentState>>(() => new Map());
  const asked = useRef(new Set<string>());
  // 입력 중에는 본문이 계속 바뀐다. 새 ID가 나올 때만 묻는다.
  const wanted = attachmentIds(content).join(",");
  useEffect(() => {
    let active = true;
    const missing = wanted.split(",").filter((id) => id && !asked.current.has(id));
    async function load() {
      for (let i = 0; i < missing.length; i += LIMITS.attachmentIds) {
        const ids = missing.slice(i, i + LIMITS.attachmentIds);
        const res = await getAttachmentStates(ids);
        if (!active || !res.ok) return;
        for (const id of ids) asked.current.add(id);
        const { enabled, items } = res.data;
        if (enabled && items.length) setStates((m) => new Map([...m, ...items.map((s) => [s.id, s] as const)]));
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [wanted]);
  return <ReferenceContext.Provider value={states}>{children}</ReferenceContext.Provider>;
}
