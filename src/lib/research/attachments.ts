import type { FetchFailure, FetchResult } from "@/lib/api/client";
import { cpLength } from "@/lib/research/bibliography";
import { createRequestKeys, type RequestKeys } from "@/lib/research/idempotency";
import { LIMITS, type Attachment } from "@/lib/research/types";

// #106 자료 첨부의 화면 밖 규칙: 올리기 전 확인, 본문 참조, 이름별 묶기, 올리기 재시도.
// 계약: api-contracts/issue106-material-attachments-v1.md

// ---- 올리기 전 확인(서버가 다시 확인한다) ----

// 서버와 같은 기준: 보이지 않는 문자는 이름과 출처에 쓸 수 없다(글자를 잇는 ZWNJ·ZWJ는 된다).
const UNPRINTABLE = /(?![\u200c\u200d])\p{C}/u;

export const attachmentName = (name: string) => name.normalize("NFC");

/** 퍼센트 인코딩한 길이. 짝이 맞지 않는 surrogate처럼 인코딩할 수 없으면 null. */
function encodedLength(text: string): number | null {
  try {
    return encodeURIComponent(text).length;
  } catch {
    return null;
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
  return `${(n / 1024 / 1024).toFixed(1).replace(/\.0$/, "")}MB`;
}

/** 문제가 없으면 null. */
export function checkFile(file: { name: string; size: number }, maxBytes: number): string | null {
  const name = attachmentName(file.name);
  if (!/\.pdf$/i.test(name)) return "PDF 파일만 올릴 수 있습니다.";
  if (cpLength(name) > LIMITS.attachmentName) return `파일 이름은 ${LIMITS.attachmentName}자 이하여야 합니다.`;
  if (/[/\\]/.test(name) || UNPRINTABLE.test(name)) return "파일 이름에 쓸 수 없는 문자가 있습니다.";
  if (file.size === 0) return "빈 파일입니다.";
  if (file.size > maxBytes) return `파일은 ${formatBytes(maxBytes)} 이하여야 합니다.`;
  return null;
}

const DOI = /^10\.\d{4,9}\/\S+$/;
const DOI_LENGTH = 256;

/** 공백이나 계정 정보(user:password@)가 없는 http/https 절대 주소. */
function isWebAddress(value: string): boolean {
  if (/\s/.test(value) || !/^https?:\/\//i.test(value)) return false;
  try {
    const u = new URL(value);
    return u.hostname !== "" && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** 출처 확인(선택). 빈 값은 null. */
export function readSource(text: string): { ok: true; value: string | null } | { ok: false; error: string } {
  const value = text.trim();
  if (!value) return { ok: true, value: null };
  if (UNPRINTABLE.test(value) || !((DOI.test(value) && cpLength(value) <= DOI_LENGTH) || isWebAddress(value)))
    return { ok: false, error: "출처는 http:// 또는 https:// 주소나 DOI(10.으로 시작)로 입력해 주세요." };
  const length = encodedLength(value);
  if (length === null || length > LIMITS.attachmentSource) return { ok: false, error: "출처가 너무 깁니다. 더 짧은 주소를 입력해 주세요." };
  return { ok: true, value };
}

/** 출처를 여는 주소. DOI는 doi.org로 연다. */
export const sourceHref = (source: string) => (DOI.test(source) ? `https://doi.org/${encodeURI(source).replace(/[?#]/g, encodeURIComponent)}` : source);

/** 쪽 입력. 1~5,000의 정수가 아니면 null. */
export function readPage(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,4}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= LIMITS.attachmentPage ? n : null;
}

// ---- 본문 참조: [p.12](attachment:<소문자 UUID>#page=12) ----

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const HREF = new RegExp(`^attachment:(${UUID})(?:#page=(\\d{1,4}))?$`);

/** 링크 글자는 쪽만 쓴다. 공개할 때 서버가 링크를 글자까지 바꾸므로 파일 이름 등을 넣지 않는다. */
export const attachmentReference = (id: string, page: number) => `[p.${page}](attachment:${id}#page=${page})`;

export function parseAttachmentHref(href: string): { id: string; page: number | null } | null {
  const m = HREF.exec(href);
  if (!m) return null;
  const page = m[2] === undefined ? null : readPage(m[2]);
  return m[2] !== undefined && page === null ? null : { id: m[1], page };
}

/** 본문에 나오는 첨부 ID(중복 없이, 나온 순서). */
export const attachmentIds = (content: string): string[] => [...new Set(Array.from(content.matchAll(new RegExp(`attachment:(${UUID})`, "g")), (m) => m[1]))];

// ---- 목록 ----

/** 첨부를 쓸 수 없는 서버인지: 기능이 꺼졌거나(enabled:false) 이 API가 없다(404). 일시적인 실패는 아니다. */
export const isSwitchedOff = (r: FetchResult<{ enabled: boolean }>) => (r.ok ? !r.data.enabled : r.failure.kind === "http" && r.failure.status === 404);

export interface AttachmentGroup {
  fileName: string;
  latest: Attachment;
  older: Attachment[];
}

/** 서버가 준 순서(같은 이름끼리, 최신 먼저) 그대로 이름별로 묶는다. */
export function groupAttachments(items: Attachment[]): AttachmentGroup[] {
  const groups = new Map<string, AttachmentGroup>();
  for (const a of items) {
    const g = groups.get(a.fileName);
    if (g) g.older.push(a);
    else groups.set(a.fileName, { fileName: a.fileName, latest: a, older: [] });
  }
  return [...groups.values()];
}

// ---- 올리기 재시도 ----

/** 자리가 없거나 같은 요청의 앞선 시도가 처리 중이다. 같은 key로 다시 보내면 된다. */
export const isBusy = (failure: FetchFailure | null): failure is Extract<FetchFailure, { kind: "http" }> =>
  failure?.kind === "http" && failure.status === 429 && failure.code === "attachment_busy";

/** 올리기 요청의 key 보관함. attachment_busy는 끝난 답이 아니므로 key를 그대로 둔다. 나머지 규칙은 createRequestKeys와 같다. */
export function createUploadKeys(): RequestKeys {
  const keys = createRequestKeys();
  return {
    keyFor: keys.keyFor,
    settle: (key, failure) => {
      if (!isBusy(failure)) keys.settle(key, failure);
    },
  };
}

const BUSY_WAIT_SECONDS = 10;
// 서버가 처리 중에 죽으면 같은 key를 2분 뒤부터 이어받는다. 그보다 조금 더 기다린다.
const BUSY_TRIES = 15;

/** 자리가 날 때까지 기다리며 보낸다. send는 언제나 같은 key를 써야 한다. alive가 false면(화면을 떠남) 더 보내지 않는다. */
export async function sendWhenFree<T>(
  send: () => Promise<FetchResult<T>>,
  { wait, alive, onWait }: { wait: (ms: number) => Promise<void>; alive: () => boolean; onWait: (waiting: boolean) => void }
): Promise<FetchResult<T>> {
  for (let n = 1; ; n++) {
    const res = await send();
    if (res.ok || !isBusy(res.failure) || n >= BUSY_TRIES || !alive()) return res;
    onWait(true);
    await wait((res.failure.retryAfterSeconds ?? BUSY_WAIT_SECONDS) * 1000);
    if (!alive()) return res;
    onWait(false);
  }
}
