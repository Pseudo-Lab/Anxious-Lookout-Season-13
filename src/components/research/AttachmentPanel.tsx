"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { describeFailure, type FetchFailure } from "@/lib/api/client";
import { useAuth } from "@/hooks/useAuth";
import { attachmentName, checkFile, createUploadKeys, formatBytes, groupAttachments, isSwitchedOff, readSource, sendWhenFree, sourceHref } from "@/lib/research/attachments";
import { deleteAttachment, listAttachments, researchErrorMessage, uploadAttachment } from "@/lib/research/api";
import { formatDateTime } from "@/lib/research/format";
import { sendOnce, useLoad, useMutation } from "@/lib/research/hooks";
import { isUncertain } from "@/lib/research/idempotency";
import type { Attachment } from "@/lib/research/types";
import { AttachmentLink } from "@/components/research/AttachmentLink";
import ErrorNotice from "@/components/research/ErrorNotice";
import { inputClass } from "@/components/research/ItemForms";
import { safeHref } from "@/components/research/SafeMarkdown";

// #106 자료의 첨부파일(PDF): 올리기, 목록, 내려받기, 삭제.
// 기능이 꺼져 있으면 영역 전체를 숨긴다. 저장소에 문제가 있어도 목록과 자료 화면의 나머지는 그대로 보인다.

type JobState = { kind: "waiting" } | { kind: "sending" } | { kind: "busy" } | { kind: "invalid"; error: string } | { kind: "failed"; failure: FetchFailure };
interface Job {
  id: number;
  file: File;
  source: string | null;
  state: JobState;
}
type NewJob = Omit<Job, "id">;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 여러 파일을 한 건씩 차례로 올린다(서버가 한 사람의 동시 전송을 2건으로 제한한다).
 * 파일마다 key가 하나이고, 결과를 모르는 실패 뒤 다시 시도해도 같은 key를 쓴다. 이미 저장됐으면 그 첨부를 돌려받는다.
 */
function useUploads(materialId: string, onUploaded: (attachment: Attachment, created: boolean) => void) {
  const auth = useAuth();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [keys] = useState(createUploadKeys);
  const latest = useRef({ auth, onUploaded });
  const alive = useRef(true);
  const removed = useRef(new Set<number>());
  const chain = useRef<Promise<void>>(Promise.resolve());
  const seq = useRef(0);
  useEffect(() => {
    latest.current = { auth, onUploaded };
  });
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const set = (id: number, state: JobState) => setJobs((js) => js.map((j) => (j.id === id ? { ...j, state } : j)));
  const drop = (id: number) => setJobs((js) => js.filter((j) => j.id !== id));

  async function send(job: Job) {
    const wanted = () => alive.current && !removed.current.has(job.id);
    if (!wanted()) return;
    set(job.id, { kind: "sending" });
    const meta = { fileName: attachmentName(job.file.name), source: job.source };
    const res = await sendWhenFree(() => sendOnce(latest.current.auth, keys, String(job.id), (ctx) => uploadAttachment(materialId, job.file, meta, ctx)), {
      wait: sleep,
      alive: wanted,
      onWait: (waiting) => set(job.id, { kind: waiting ? "busy" : "sending" }),
    });
    if (!alive.current) return;
    if (res.ok) {
      drop(job.id);
      latest.current.onUploaded(res.data.attachment, res.data.created);
    } else set(job.id, { kind: "failed", failure: res.failure });
  }
  const enqueue = (job: Job) => {
    chain.current = chain.current.then(() => send(job));
  };

  return {
    jobs,
    add(list: NewJob[]) {
      const added = list.map((j) => ({ ...j, id: ++seq.current }));
      setJobs((js) => [...js, ...added]);
      for (const j of added) if (j.state.kind === "waiting") enqueue(j);
    },
    retry(job: Job) {
      set(job.id, { kind: "waiting" });
      enqueue(job);
    },
    remove(id: number) {
      removed.current.add(id);
      drop(id);
    },
  };
}

function uploadFailure(failure: FetchFailure): string {
  const known = researchErrorMessage(failure);
  if (known) return known;
  // 저장됐는지 알 수 없는 끊김. 다시 시도하면 서버가 이미 저장한 것을 돌려준다.
  return isUncertain(failure) ? "연결이 끊겨 올렸는지 확인하지 못했습니다. 다시 시도해 주세요." : describeFailure(failure);
}

const JOB_TEXT = { waiting: "차례를 기다리는 중", sending: "올리는 중…", busy: "다른 전송이 끝나기를 기다리는 중…" } as const;

function JobRow({ job, onRetry, onRemove }: { job: Job; onRetry: () => void; onRemove: () => void }) {
  const s = job.state;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
      <span className="min-w-0 break-all text-stone-900">{job.file.name}</span>
      {s.kind === "invalid" || s.kind === "failed" ? (
        <span role="alert" className="text-xs text-red-700">
          {s.kind === "invalid" ? s.error : uploadFailure(s.failure)}
        </span>
      ) : (
        <span role="status" className="text-xs text-stone-500">
          {JOB_TEXT[s.kind]}
        </span>
      )}
      <span className="ml-auto flex gap-3 text-xs">
        {s.kind === "failed" && (
          <button type="button" onClick={onRetry} aria-label={`${job.file.name} 다시 시도`} className="font-medium text-indigo-600 hover:text-indigo-800">
            다시 시도
          </button>
        )}
        {s.kind !== "sending" && (
          <button type="button" onClick={onRemove} aria-label={`${job.file.name} 목록에서 빼기`} className="text-stone-500 hover:text-stone-800">
            빼기
          </button>
        )}
      </span>
    </li>
  );
}

// 출처는 올린 뒤에 고칠 수 없으므로 고른 파일마다 따로 적는다.
function UploadForm({ maxBytes, onAdd }: { maxBytes: number; onAdd: (jobs: NewJob[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<{ file: File; source: string }[]>([]);
  const [error, setError] = useState<string | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!picked.length) return setError("PDF 파일을 골라 주세요.");
    const jobs: NewJob[] = [];
    for (const { file, source } of picked) {
      const src = readSource(source);
      if (!src.ok) return setError(picked.length > 1 ? `${file.name}: ${src.error}` : src.error);
      const problem = checkFile(file, maxBytes);
      jobs.push({ file, source: src.value, state: problem ? { kind: "invalid", error: problem } : { kind: "waiting" } });
    }
    setError(null);
    onAdd(jobs);
    if (input.current) input.current.value = "";
    setPicked([]);
  }

  return (
    <form onSubmit={submit} className="space-y-2 rounded-lg bg-stone-50 p-4 ring-1 ring-stone-200">
      <label className="block text-sm text-stone-900">
        <span className="mb-1 block font-medium">PDF 파일 ({formatBytes(maxBytes)}까지)</span>
        <input
          ref={input}
          type="file"
          multiple
          accept=".pdf,application/pdf"
          onChange={(e) => {
            setPicked([...(e.target.files ?? [])].map((file) => ({ file, source: "" })));
            setError(null);
          }}
          className="block w-full text-sm"
        />
      </label>
      {picked.map(({ file, source }, i) => (
        <label key={i} className="block text-sm text-stone-900">
          <span className="mb-1 block break-all">{file.name} 출처 (선택)</span>
          <input
            value={source}
            onChange={(e) => setPicked((list) => list.map((p, n) => (n === i ? { ...p, source: e.target.value } : p)))}
            placeholder="https:// 또는 10.1234/…"
            className={inputClass}
          />
        </label>
      ))}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      <button type="submit" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">
        올리기
      </button>
    </form>
  );
}

function AttachmentRow({ a, marked, busy, onDelete }: { a: Attachment; marked: boolean; busy: boolean; onDelete: () => void }) {
  const source = a.source ? safeHref(sourceHref(a.source)) : null;
  const name = `${a.fileName} v${a.version}`;
  return (
    <div className={`flex flex-wrap items-start justify-between gap-x-4 gap-y-1 ${marked ? "rounded bg-amber-50 ring-4 ring-amber-50" : ""}`}>
      <div className="min-w-0">
        <p className="break-all text-sm font-medium text-stone-900">{a.fileName}</p>
        <p className="break-all text-xs text-stone-500">
          v{a.version} · {formatBytes(a.size)} · {formatDateTime(a.createdAt)}
          {a.author === "agent" && " · 에이전트"}
          {a.source && " · 출처 "}
          {source ? (
            <a href={source} target="_blank" rel="noopener noreferrer nofollow ugc" className="text-indigo-600 hover:text-indigo-800">
              {a.source}
            </a>
          ) : (
            a.source
          )}
        </p>
      </div>
      <div className="flex shrink-0 gap-3 text-sm">
        <span>
          <AttachmentLink attachment={a} label={`${name} 내려받기`}>
            내려받기
          </AttachmentLink>
        </span>
        <button type="button" onClick={onDelete} disabled={busy} aria-label={`${name} 삭제`} className="text-red-600 hover:text-red-800 disabled:opacity-50">
          삭제
        </button>
      </div>
    </div>
  );
}

export default function AttachmentPanel({
  materialId,
  archived,
  onChanged,
}: {
  materialId: string;
  archived: boolean;
  // 올렸거나(인자 없음) 지웠을 때(지운 ID). 본문 참조와 고르기 목록이 따라오게 한다.
  onChanged: (deletedId?: string) => void;
}) {
  const { result, refreshFailure, reload } = useLoad(`attachments:${materialId}`, () => listAttachments(materialId));
  // 방금 올린 것과 내용이 같아 새로 만들지 않은 기존 첨부
  const [same, setSame] = useState<Attachment[]>([]);
  const [failure, setFailure] = useState<FetchFailure | null>(null);
  const { run, busy } = useMutation();
  const uploads = useUploads(materialId, (attachment, created) => {
    if (!created) setSame((list) => (list.some((a) => a.id === attachment.id) ? list : [...list, attachment]));
    void reload();
    onChanged();
  });

  if (!result || isSwitchedOff(result)) return null;
  const list = result.ok ? result.data : null;
  if (archived && list && !list.items.length) return null;

  async function remove(a: Attachment) {
    if (!window.confirm(`‘${a.fileName}’ v${a.version}을 삭제할까요? 되돌릴 수 없습니다. 이 파일을 가리키는 참조는 ‘삭제된 첨부’로 보입니다.`)) return;
    const res = await run(`attachment:delete:${a.id}`, (ctx) => deleteAttachment(a.id, ctx));
    setFailure(res.ok ? null : res.failure);
    if (!res.ok) return;
    setSame((s) => s.filter((x) => x.id !== a.id));
    onChanged(a.id);
    void reload();
  }
  const isSame = (a: Attachment) => same.some((s) => s.id === a.id);
  const row = (a: Attachment) => <AttachmentRow a={a} marked={isSame(a)} busy={busy} onDelete={() => void remove(a)} />;

  return (
    <section aria-label="첨부파일" className="space-y-3">
      <h2 className="text-lg font-semibold text-stone-900">첨부파일</h2>
      {!result.ok && <ErrorNotice failure={result.failure} prefix="첨부파일을 불러오지 못했습니다." />}
      {refreshFailure && <ErrorNotice failure={refreshFailure} prefix="최신 목록을 불러오지 못했습니다. 마지막으로 받은 목록을 표시합니다." />}
      {list && list.items.length > 0 && (
        <ul aria-label="첨부파일 목록" className="divide-y divide-stone-100 rounded-lg ring-1 ring-stone-200">
          {groupAttachments(list.items).map((g) => (
            <li key={g.fileName} className="space-y-2 px-4 py-3">
              {row(g.latest)}
              {g.older.length > 0 && (
                <details open={g.older.some(isSame) || undefined}>
                  <summary className="cursor-pointer text-xs text-stone-500">이전 버전 {g.older.length}개</summary>
                  <ul className="mt-2 space-y-3 border-l-2 border-stone-200 pl-3">
                    {g.older.map((a) => (
                      <li key={a.id}>{row(a)}</li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
      {same.map((a) => (
        <p key={a.id} role="status" className="text-sm text-stone-900">
          이미 있는 파일입니다: {a.fileName} v{a.version}
        </p>
      ))}
      {failure && <ErrorNotice failure={failure} prefix="삭제하지 못했습니다." />}
      {uploads.jobs.length > 0 && (
        <ul aria-label="올리는 파일" className="divide-y divide-stone-100 rounded-lg ring-1 ring-stone-200">
          {uploads.jobs.map((j) => (
            <JobRow key={j.id} job={j} onRetry={() => uploads.retry(j)} onRemove={() => uploads.remove(j.id)} />
          ))}
        </ul>
      )}
      {list && !archived && (
        <UploadForm
          maxBytes={list.maxBytes}
          onAdd={(jobs) => {
            setSame([]);
            uploads.add(jobs);
          }}
        />
      )}
    </section>
  );
}
