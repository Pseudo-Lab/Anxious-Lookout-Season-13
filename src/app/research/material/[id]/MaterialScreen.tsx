"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { decodeSegment } from "@/lib/posts/format";
import { researchTabPath } from "@/lib/routes";
import type { FetchFailure } from "@/lib/api/client";
import { getMaterial, updateMaterial, type MaterialInput } from "@/lib/research/api";
import { useLoad, useMutation } from "@/lib/research/hooks";
import { isUnchanged, UNCHANGED_NOTE } from "@/lib/research/unchanged";
import { CONTENT_KIND_LABELS } from "@/lib/research/types";
import { formatDateTime } from "@/lib/research/format";
import AuthGate from "@/components/research/AuthGate";
import ArchiveButton from "@/components/research/ArchiveButton";
import { AttachmentChangesContext, NO_CHANGES } from "@/components/research/AttachmentLink";
import AttachmentPanel from "@/components/research/AttachmentPanel";
import ErrorNotice from "@/components/research/ErrorNotice";
import Notice from "@/components/research/Notice";
import { MaterialForm } from "@/components/research/ItemForms";
import RelationPanel from "@/components/research/RelationPanel";
import OwnerMarkdown from "@/components/research/OwnerMarkdown";
import { safeHref } from "@/components/research/SafeMarkdown";
import VersionHistory from "@/components/research/VersionHistory";
import { BibliographyLine, SummaryLine } from "@/components/research/WikiMeta";

function MaterialDetail({ id }: { id: string }) {
  const { result, refreshFailure, reload, setResult } = useLoad(`material:${id}`, () => getMaterial(id));
  const { run, busy } = useMutation();
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState<FetchFailure | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [changes, setChanges] = useState(NO_CHANGES);
  const attachmentsChanged = useCallback(
    (deletedId?: string) => setChanges((c) => ({ rev: c.rev + 1, deleted: deletedId ? new Set([...c.deleted, deletedId]) : c.deleted })),
    []
  );
  // #119 A3: 탭 제목은 자료 제목(목록·문서·글 화면과 구분되게 "· 자료")
  useDocumentTitle(result?.ok ? `${result.data.title || "(제목 없음)"} · 자료` : null);

  if (!result) return <p className="text-sm text-stone-500">불러오는 중...</p>;
  if (!result.ok) return <ErrorNotice failure={result.failure} prefix="자료를 불러오지 못했습니다." />;
  const m = result.data;
  const source = safeHref(m.sourceUrl);

  async function save(input: MaterialInput) {
    const res = await run(`material:update:${m.id}:${m.version}:${JSON.stringify(input)}`, (ctx) =>
      updateMaterial(m.id, input, m.version, ctx)
    );
    const unchanged = res.ok && isUnchanged(m, res.data);
    setNote(unchanged ? UNCHANGED_NOTE : null);
    setFailure(res.ok ? null : res.failure);
    if (!res.ok || unchanged) return;
    setResult(res);
    setEditing(false);
  }

  const conflict = failure?.kind === "http" && failure.code === "conflict";

  return (
    <AttachmentChangesContext.Provider value={changes}>
      <article className="space-y-10">
        <header className="space-y-2">
          {m.archived && <Notice tone="info">보관한 자료입니다.</Notice>}
          <h1 className="text-2xl font-bold text-stone-900">{m.title || "(제목 없음)"}</h1>
          <SummaryLine summary={m.summary} />
          <p className="break-all text-sm text-stone-500">
            출처{" "}
            {source ? (
              <a href={source} target="_blank" rel="noopener noreferrer nofollow ugc" className="text-indigo-600 hover:text-indigo-800">
                {m.sourceUrl}
              </a>
            ) : (
              m.sourceUrl
            )}
          </p>
          <p className="text-xs text-stone-500">
            {CONTENT_KIND_LABELS[m.contentKind]} · 수집 {formatDateTime(m.collectedAt)} · v{m.latestVersion.number} · 수정{" "}
            {formatDateTime(m.updatedAt)}
          </p>
          <BibliographyLine bibliography={m.bibliography} />
          {/* #119 J1: 되돌릴 수 있어도 보관은 수정과 떨어뜨린다(오른쪽 끝) */}
          {!m.archived && !editing && (
            <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
              <button onClick={() => setEditing(true)} className="text-sm font-medium text-indigo-600 hover:text-indigo-800">
                내용 수정
              </button>
              <ArchiveButton type="material" id={m.id} version={m.version} onArchived={() => void reload()} />
            </div>
          )}
        </header>

        {editing ? (
          <section className="space-y-3">
            <MaterialForm
              initial={m}
              materialId={m.id}
              submitLabel="새 버전으로 저장"
              busy={busy}
              failure={failure}
              note={note}
              onSubmit={(i) => void save(i)}
              onCancel={() => {
                setEditing(false);
                setFailure(null);
                setNote(null);
              }}
            />
            {conflict && (
              <button onClick={() => void reload()} className="text-sm font-medium text-indigo-600 hover:text-indigo-800">
                최신 내용 다시 불러오기
              </button>
            )}
            {refreshFailure && (
              <ErrorNotice failure={refreshFailure} prefix="최신 내용을 불러오지 못했습니다. 작성 중인 입력은 그대로 있습니다." />
            )}
          </section>
        ) : (
          <>
            {refreshFailure && <ErrorNotice failure={refreshFailure} prefix="최신 상태를 불러오지 못했습니다. 마지막으로 받은 내용을 표시합니다." />}
            <OwnerMarkdown content={m.content} />
          </>
        )}

        <AttachmentPanel materialId={m.id} archived={m.archived} onChanged={attachmentsChanged} />
        <RelationPanel self={{ type: "material", id: m.id, title: m.title }} editable={!m.archived} />
        <VersionHistory type="material" itemId={m.id} latestVersionId={m.latestVersion.id} />
      </article>
    </AttachmentChangesContext.Provider>
  );
}

export default function MaterialScreen() {
  const id = decodeSegment(useParams<{ id: string }>().id);
  return (
    <div className="mx-auto max-w-3xl">
      <Link href={researchTabPath("materials")} className="mb-4 inline-block text-sm text-stone-500 hover:text-stone-800">
        ← 자료 목록
      </Link>
      <AuthGate>
        <MaterialDetail key={id} id={id} />
      </AuthGate>
    </div>
  );
}
