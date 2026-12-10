"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { listDocuments, listMaterials } from "@/lib/research/api";
import { usePagedList } from "@/lib/research/usePagedList";
import { CONTENT_KIND_LABELS } from "@/lib/research/types";
import { displayHost, formatDateTime } from "@/lib/research/format";
import ErrorNotice from "@/components/research/ErrorNotice";
import Notice from "@/components/research/Notice";
import { documentPath, materialPath } from "@/lib/routes";

function ListFrame({
  failure,
  loading,
  loaded,
  empty,
  emptyText,
  hasMore,
  onMore,
  children,
}: {
  failure: Parameters<typeof ErrorNotice>[0]["failure"] | null;
  loading: boolean;
  loaded: boolean;
  empty: boolean;
  emptyText: string;
  hasMore: boolean;
  onMore: () => void;
  children: ReactNode;
}) {
  return (
    <div className="space-y-3">
      {failure && <ErrorNotice failure={failure} prefix="목록을 불러오지 못했습니다." />}
      {!failure && loaded && empty && <Notice tone="info">{emptyText}</Notice>}
      {!empty && (
        <ul className="divide-y divide-stone-100 rounded-2xl bg-white shadow-sm ring-1 ring-stone-200/60">
          {children}
        </ul>
      )}
      {loading && <p className="text-sm text-stone-500">불러오는 중...</p>}
      {hasMore && !loading && (
        <button onClick={onMore} className="text-sm font-medium text-indigo-600 hover:text-indigo-800">
          더 보기
        </button>
      )}
    </div>
  );
}

/** #119 I4: 체크박스 대신 켜고 끄는 스위치(값 "on"을 드러내지 않는다). */
function ArchivedToggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      onClick={() => onChange(!value)}
      className="flex items-center gap-2 text-sm text-stone-700"
    >
      <span
        aria-hidden="true"
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${value ? "bg-indigo-600" : "bg-stone-300"}`}
      >
        <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${value ? "translate-x-4" : "translate-x-0.5"}`} />
      </span>
      보관한 항목 보기
    </button>
  );
}

// #119 I1·R1: 목록 한 줄 정보를 배지로 나눈다. 뜻은 배지 이름으로 드러내고 화면 읽기 도구에는 풀어 쓴 이름을 준다(설명 펼침은 두지 않는다).
function Badge({ children, label, tone = "stone" }: { children: ReactNode; label: string; tone?: "stone" | "indigo" | "emerald" }) {
  const tones = {
    stone: "bg-stone-100 text-stone-700",
    indigo: "bg-indigo-50 text-indigo-700",
    emerald: "bg-emerald-100 text-emerald-700",
  };
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${tones[tone]}`}>
      <span aria-hidden="true">{children}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

const MATERIAL_SORTS = [
  { value: "updated", label: "최근 수정순" },
  { value: "created", label: "최근 추가순" },
  { value: "title", label: "제목순" },
  { value: "domain", label: "출처 도메인별" },
] as const;
const DOCUMENT_SORTS = MATERIAL_SORTS.filter((o) => o.value !== "domain");

type SortValue = (typeof MATERIAL_SORTS)[number]["value"];

const dayOf = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("ko-KR", { year: "numeric", month: "long", day: "numeric", weekday: "short" });
};

/** #119 I2: 정렬에 맞춘 묶음 제목(도메인별·날짜별). 제목순은 묶지 않는다. 서버가 같은 순서로 주므로 페이지를 넘겨도 묶음이 이어진다. */
function groupKey<T extends { createdAt: string; updatedAt: string }>(sort: SortValue, item: T, host?: string): string | null {
  if (sort === "domain") return host || "출처 주소 없음";
  if (sort === "created") return `${dayOf(item.createdAt)} 추가`;
  if (sort === "updated") return `${dayOf(item.updatedAt)} 수정`;
  return null;
}

function ListControls({
  q,
  onQ,
  sort,
  onSort,
  sorts,
  placeholder,
}: {
  q: string;
  onQ: (q: string) => void;
  sort: SortValue;
  onSort: (s: SortValue) => void;
  sorts: readonly { value: SortValue; label: string }[];
  placeholder: string;
}) {
  const [text, setText] = useState(q);
  return (
    <form
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        onQ(text.trim());
      }}
      className="flex flex-wrap gap-2"
    >
      <label className="min-w-0 flex-1">
        <span className="sr-only">{placeholder}</span>
        <input
          type="search"
          value={text}
          maxLength={200}
          onChange={(e) => {
            setText(e.target.value);
            // 지우면 바로 전체로 돌아간다
            if (!e.target.value) onQ("");
          }}
          placeholder={placeholder}
          className="w-full rounded-lg border border-stone-300 px-3 py-1.5 text-sm focus:border-indigo-500 focus:outline-none"
        />
      </label>
      <button type="submit" className="rounded-lg border border-stone-300 px-3 py-1.5 text-sm text-stone-900 hover:bg-stone-50">
        찾기
      </button>
      <label className="flex items-center gap-2 text-sm text-stone-700">
        <span className="sr-only">정렬</span>
        <select
          value={sort}
          onChange={(e) => onSort(e.target.value as SortValue)}
          className="rounded-lg border border-stone-300 px-2 py-1.5 text-sm focus:border-indigo-500 focus:outline-none"
        >
          {sorts.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    </form>
  );
}

/** #119 I3: 불러온 수와 전체 수 */
function Count({ shown, total, noun }: { shown: number; total: number | null; noun: string }) {
  if (total === null) return null;
  return (
    <p role="status" className="text-xs text-stone-600">
      {noun} {total}개{total > shown && ` 중 ${shown}개 표시`}
    </p>
  );
}

function GroupHeader({ children }: { children: ReactNode }) {
  return (
    <li role="presentation" className="bg-stone-50 px-5 py-1.5 text-xs font-semibold text-stone-600 first:rounded-t-2xl">
      {children}
    </li>
  );
}

export function MaterialList() {
  const [archived, setArchived] = useState(false);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortValue>("updated");
  const list = usePagedList(`materials:${archived}:${sort}:${q}`, (cursor) => listMaterials(cursor, archived, { q: q || undefined, sort }));
  const hostOfItem = (m: (typeof list.items)[number]) => (m.sourceUrl ? displayHost(m.sourceUrl) : "");
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ArchivedToggle value={archived} onChange={setArchived} />
        <Link href="/research/material/new/" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">
          새 자료
        </Link>
      </div>
      <ListControls q={q} onQ={setQ} sort={sort} onSort={setSort} sorts={MATERIAL_SORTS} placeholder="자료 제목·출처 주소로 찾기" />
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Count shown={list.items.length} total={list.total} noun={q ? "찾은 자료" : "자료"} />
      </div>
      <ListFrame
        failure={list.failure}
        loading={list.loading}
        loaded={list.loaded}
        empty={list.items.length === 0}
        emptyText={q ? "찾은 자료가 없습니다." : archived ? "보관한 자료가 없습니다." : "아직 저장한 자료가 없습니다."}
        hasMore={list.nextCursor !== null}
        onMore={() => void list.loadMore()}
      >
        {list.items.flatMap((m, i) => {
          const host = hostOfItem(m);
          const group = groupKey(sort, m, host);
          const prev = i > 0 ? groupKey(sort, list.items[i - 1], hostOfItem(list.items[i - 1])) : null;
          const header = group !== null && group !== prev ? <GroupHeader key={`g:${group}:${m.id}`}>{group}</GroupHeader> : null;
          const kind = CONTENT_KIND_LABELS[m.contentKind];
          return [
            header,
            <li key={m.id}>
              <Link href={materialPath(m.id)} className="block px-5 py-4 hover:bg-stone-50">
                <p className="font-medium text-stone-900">{m.title || "(제목 없음)"}</p>
                {m.summary && <p className="mt-0.5 line-clamp-2 text-sm text-stone-900">{m.summary}</p>}
                <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-stone-600">
                  {host && sort !== "domain" && <span className="mr-1">{host}</span>}
                  <Badge label={`저장 범위: ${kind}`}>{kind}</Badge>
                  <Badge label={`버전 ${m.latestVersion.number}`} tone="indigo">
                    v{m.latestVersion.number}
                  </Badge>
                  {m.relationCount !== undefined && m.relationCount > 0 && (
                    <Badge label={`연결된 자료·문서 ${m.relationCount}개`}>연결 {m.relationCount}</Badge>
                  )}
                  <span className="ml-1">
                    수집 <time dateTime={m.collectedAt}>{formatDateTime(m.collectedAt)}</time>
                  </span>
                </p>
              </Link>
            </li>,
          ];
        })}
      </ListFrame>
    </section>
  );
}

export function DocumentList() {
  const [archived, setArchived] = useState(false);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortValue>("updated");
  const docSort = sort === "domain" ? "updated" : sort;
  const list = usePagedList(`documents:${archived}:${docSort}:${q}`, (cursor) => listDocuments(cursor, archived, { q: q || undefined, sort: docSort }));
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ArchivedToggle value={archived} onChange={setArchived} />
        <Link href="/research/document/new/" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">
          새 문서
        </Link>
      </div>
      <ListControls q={q} onQ={setQ} sort={docSort} onSort={setSort} sorts={DOCUMENT_SORTS} placeholder="문서 제목으로 찾기" />
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Count shown={list.items.length} total={list.total} noun={q ? "찾은 문서" : "문서"} />
      </div>
      <ListFrame
        failure={list.failure}
        loading={list.loading}
        loaded={list.loaded}
        empty={list.items.length === 0}
        emptyText={q ? "찾은 문서가 없습니다." : archived ? "보관한 문서가 없습니다." : "아직 작성한 문서가 없습니다."}
        hasMore={list.nextCursor !== null}
        onMore={() => void list.loadMore()}
      >
        {list.items.flatMap((d, i) => {
          const group = groupKey(docSort, d);
          const prev = i > 0 ? groupKey(docSort, list.items[i - 1]) : null;
          const header = group !== null && group !== prev ? <GroupHeader key={`g:${group}:${d.id}`}>{group}</GroupHeader> : null;
          return [
            header,
            <li key={d.id}>
              <Link href={documentPath(d.id)} className="block px-5 py-4 hover:bg-stone-50">
                <p className="flex items-center gap-2 font-medium text-stone-900">
                  {d.title || "(제목 없음)"}
                  {d.publication && (
                    <Badge label="공개 문서" tone="emerald">
                      공개
                    </Badge>
                  )}
                </p>
                {d.summary && <p className="mt-0.5 line-clamp-2 text-sm text-stone-900">{d.summary}</p>}
                <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-stone-600">
                  <Badge label={`버전 ${d.latestVersion.number}`} tone="indigo">
                    v{d.latestVersion.number}
                  </Badge>
                  {d.relationCount !== undefined && d.relationCount > 0 && (
                    <Badge label={`연결된 자료·문서 ${d.relationCount}개`}>연결 {d.relationCount}</Badge>
                  )}
                  <span className="ml-1">
                    수정 <time dateTime={d.updatedAt}>{formatDateTime(d.updatedAt)}</time>
                  </span>
                </p>
              </Link>
            </li>,
          ];
        })}
      </ListFrame>
    </section>
  );
}
