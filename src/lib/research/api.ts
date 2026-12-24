import { apiUrl, fetchBlob, fetchJson, type FailureItem, type FetchFailure, type FetchResult } from "@/lib/api/client";
import { own } from "@/lib/research/own";
import { parseBibliography } from "@/lib/research/bibliography";
import { parseRelationKinds } from "@/lib/research/relationKinds";
import {
  CONTENT_KINDS,
  type ArchiveResult,
  type Attachment,
  type AttachmentList,
  type AttachmentState,
  type ContentKind,
  type DocumentSummary,
  type Draft,
  type Endpoint,
  LIMITS,
  type Bibliography,
  type Evidence,
  type EvidenceAttachment,
  type ItemType,
  type Material,
  type MaterialSummary,
  type AdminAccount,
  type PreviewMaterial,
  type PublicationPreview,
  type Page,
  type PublicDocumentSummary,
  type PublicSnapshot,
  type Publication,
  type PublishedMaterial,
  type Relation,
  type ResearchDocument,
  type Version,
  type VersionRef,
  type VersionSummary,
} from "@/lib/research/types";

// api-contracts/m3-research-data.md 클라이언트. 응답 형식이 계약과 다르면 invalid로 처리하고
// 추정값으로 채우지 않는다.

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isId = (v: unknown): v is string => typeof v === "string" && v !== "";
const isInt = (v: unknown): v is number => Number.isInteger(v);
const isKind = (v: unknown): v is ContentKind => CONTENT_KINDS.includes(v as ContentKind);
const isItemType = (v: unknown): v is ItemType => v === "material" || v === "document";

function parseVersionRef(v: unknown): VersionRef | null {
  if (!isObj(v) || !isId(v.id) || !isInt(v.number) || !isStr(v.createdAt)) return null;
  return { id: v.id, number: v.number, createdAt: v.createdAt };
}

function parseItemBase(v: Obj) {
  const latestVersion = parseVersionRef(v.latestVersion);
  if (
    !isId(v.id) ||
    !isStr(v.title) ||
    !isStr(v.createdAt) ||
    !isStr(v.updatedAt) ||
    !isInt(v.version) ||
    !latestVersion ||
    typeof v.archived !== "boolean"
  ) {
    return null;
  }
  return {
    id: v.id,
    title: v.title,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    version: v.version,
    latestVersion,
    archived: v.archived,
  };
}

const isSummary = (v: unknown): v is string | null => v === null || isStr(v);

// #105 목록에만 있는 활성 관계 수. 없으면 생략, 있으면 0 이상 정수여야 한다.
function relationCountOf(v: Obj): { relationCount?: number } | null {
  if (v.relationCount === undefined) return {};
  return isInt(v.relationCount) && v.relationCount >= 0 ? { relationCount: v.relationCount } : null;
}

function parseMaterialSummary(v: unknown): MaterialSummary | null {
  if (!isObj(v) || v.type !== "material") return null;
  const base = parseItemBase(v);
  if (!base || !isStr(v.sourceUrl) || !isStr(v.collectedAt) || !isKind(v.contentKind) || !isSummary(v.summary)) return null;
  const bibliography = parseBibliography(v.bibliography);
  const count = relationCountOf(v);
  if (bibliography === undefined || !count) return null;
  return {
    ...base,
    type: "material",
    sourceUrl: v.sourceUrl,
    collectedAt: v.collectedAt,
    contentKind: v.contentKind,
    summary: v.summary,
    bibliography,
    ...count,
  };
}

function parseMaterial(v: unknown): Material | null {
  const summary = parseMaterialSummary(v);
  if (!summary || !isObj(v) || !isStr(v.content)) return null;
  return { ...summary, content: v.content };
}

function parsePublication(v: unknown): Publication | null | undefined {
  if (v === null) return null;
  if (
    !isObj(v) ||
    !isId(v.id) ||
    v.state !== "published" ||
    !isId(v.versionId) ||
    !isStr(v.publishedAt) ||
    !Array.isArray(v.materialIds) ||
    !v.materialIds.every(isId) ||
    !Array.isArray(v.materials) ||
    !v.materials.every((m) => isObj(m) && isId(m.id) && isId(m.versionId))
  ) {
    return undefined;
  }
  return {
    id: v.id,
    state: "published",
    versionId: v.versionId,
    publishedAt: v.publishedAt,
    materialIds: v.materialIds,
    materials: (v.materials as Obj[]).map((m) => ({ id: m.id as string, versionId: m.versionId as string })),
  };
}

function parseDocumentSummary(v: unknown): DocumentSummary | null {
  if (!isObj(v) || v.type !== "document") return null;
  const base = parseItemBase(v);
  const publication = parsePublication(v.publication);
  const count = relationCountOf(v);
  if (!base || publication === undefined || !isSummary(v.summary) || !count) return null;
  return { ...base, type: "document", publication, summary: v.summary, ...count };
}

function parseDocument(v: unknown): ResearchDocument | null {
  const summary = parseDocumentSummary(v);
  if (!summary || !isObj(v) || !isStr(v.content)) return null;
  return { ...summary, content: v.content };
}

function parseVersionSummary(v: unknown): VersionSummary | null {
  if (!isObj(v) || !isId(v.id) || !isId(v.itemId) || !isInt(v.number) || !isStr(v.title) || !isStr(v.createdAt) || !isSummary(v.summary)) {
    return null;
  }
  const out: VersionSummary = { id: v.id, itemId: v.itemId, number: v.number, title: v.title, createdAt: v.createdAt, summary: v.summary };
  if (isStr(v.sourceUrl)) out.sourceUrl = v.sourceUrl;
  if (isStr(v.collectedAt)) out.collectedAt = v.collectedAt;
  if (isKind(v.contentKind)) out.contentKind = v.contentKind;
  // 자료 버전에만 있다
  if (v.bibliography !== undefined) {
    const bibliography = parseBibliography(v.bibliography);
    if (bibliography === undefined) return null;
    out.bibliography = bibliography;
  }
  return out;
}

function parseVersion(v: unknown): Version | null {
  const summary = parseVersionSummary(v);
  if (!summary || !isObj(v) || !isStr(v.content)) return null;
  return { ...summary, content: v.content };
}

const isNullableId = (v: unknown): v is string | null => v === null || isId(v);

function parseDraft(v: unknown): Draft | null {
  if (!isObj(v) || !isId(v.id) || !isNullableId(v.documentId) || !isInt(v.revision) || !isStr(v.title) || !isStr(v.updatedAt)) return null;
  if (!(v.baseDocumentVersion === null || isInt(v.baseDocumentVersion)) || !isNullableId(v.baseVersionId)) return null;
  if (v.state !== "active" && v.state !== "committed" && v.state !== "discarded") return null;
  if (v.content !== undefined && !isStr(v.content)) return null;
  return {
    id: v.id,
    documentId: v.documentId,
    revision: v.revision,
    baseDocumentVersion: v.baseDocumentVersion,
    baseVersionId: v.baseVersionId,
    title: v.title,
    ...(isStr(v.content) ? { content: v.content } : {}),
    updatedAt: v.updatedAt,
    state: v.state,
  };
}

function parseDocumentDraft(v: unknown): { draft: Draft | null } | null {
  if (!isObj(v) || !("draft" in v)) return null;
  if (v.draft === null) return { draft: null };
  const draft = parseDraft(v.draft);
  return draft ? { draft } : null;
}

function parseCommit(v: unknown): { draft: Draft; document: ResearchDocument } | null {
  if (!isObj(v)) return null;
  const draft = parseDraft(v.draft);
  const document = parseDocument(v.document);
  return draft && document ? { draft, document } : null;
}

function parseEndpoint(v: unknown): Endpoint | null {
  if (!isObj(v) || !isItemType(v.type) || !isId(v.id) || !isStr(v.title)) return null;
  return { type: v.type, id: v.id, title: v.title };
}

const isNullableText = (v: unknown): v is string | null => v === null || isStr(v);

function parseEvidence(v: unknown): Evidence | null {
  if (!isObj(v) || !isId(v.itemId) || !isId(v.versionId) || !isInt(v.versionNumber) || !isNullableText(v.locator) || !isNullableText(v.quote))
    return null;
  const attachment = v.attachment === undefined || v.attachment === null ? null : parseEvidenceAttachment(v.attachment);
  if (v.attachment && !attachment) return null;
  return { itemId: v.itemId, versionId: v.versionId, versionNumber: v.versionNumber, locator: v.locator, quote: v.quote, attachment };
}

function parseEvidenceAttachment(v: unknown): EvidenceAttachment | null {
  if (!isObj(v) || !isId(v.id) || !isInt(v.page) || !isStr(v.fileName) || !isInt(v.version) || typeof v.deleted !== "boolean") return null;
  return { id: v.id, page: v.page, fileName: v.fileName, version: v.version, deleted: v.deleted };
}

export function parseAttachment(v: unknown): Attachment | null {
  if (
    !isObj(v) ||
    !isId(v.id) ||
    !isId(v.materialId) ||
    !isStr(v.fileName) ||
    !isInt(v.version) ||
    typeof v.isLatest !== "boolean" ||
    !isInt(v.size) ||
    !isNullableText(v.source) ||
    (v.author !== "human" && v.author !== "agent") ||
    !isStr(v.createdAt)
  )
    return null;
  return {
    id: v.id,
    materialId: v.materialId,
    fileName: v.fileName,
    version: v.version,
    isLatest: v.isLatest,
    size: v.size,
    source: v.source,
    author: v.author,
    createdAt: v.createdAt,
  };
}

function parseAll<T>(list: unknown, parse: (v: unknown) => T | null): T[] | null {
  if (!Array.isArray(list)) return null;
  const items = list.map(parse);
  return items.some((i) => i === null) ? null : (items as T[]);
}

export function parseAttachmentList(v: unknown): AttachmentList | null {
  if (!isObj(v) || typeof v.enabled !== "boolean" || !isInt(v.maxBytes)) return null;
  const items = parseAll(v.items, parseAttachment);
  return items && { enabled: v.enabled, maxBytes: v.maxBytes, items };
}

function parseAttachmentState(v: unknown): AttachmentState | null {
  if (!isObj(v) || !isId(v.id) || !isId(v.materialId) || !isStr(v.fileName) || !isInt(v.version) || typeof v.deleted !== "boolean") return null;
  return { id: v.id, materialId: v.materialId, fileName: v.fileName, version: v.version, deleted: v.deleted };
}

export function parseAttachmentStates(v: unknown): { enabled: boolean; items: AttachmentState[] } | null {
  if (!isObj(v) || typeof v.enabled !== "boolean") return null;
  const items = parseAll(v.items, parseAttachmentState);
  return items && { enabled: v.enabled, items };
}

function parseRelation(v: unknown): Relation | null {
  if (!isObj(v) || !Array.isArray(v.evidence)) return null;
  const source = parseEndpoint(v.source);
  const target = parseEndpoint(v.target);
  const evidence = v.evidence.map(parseEvidence);
  if (
    !source ||
    !target ||
    evidence.some((e) => e === null) ||
    typeof v.kindKnown !== "boolean" ||
    !isId(v.id) ||
    !isStr(v.kind) ||
    !isStr(v.description) ||
    typeof v.directed !== "boolean" ||
    !isInt(v.version) ||
    !isStr(v.createdAt) ||
    !isStr(v.updatedAt)
  ) {
    return null;
  }
  const out: Relation = {
    id: v.id,
    source,
    target,
    kind: v.kind,
    kindKnown: v.kindKnown,
    description: v.description,
    directed: v.directed,
    evidence: evidence as Evidence[],
    version: v.version,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
  if (v.direction === "outgoing" || v.direction === "incoming" || v.direction === "bidirectional") {
    out.direction = v.direction;
  }
  return out;
}

export function parsePage<T>(parse: (v: unknown) => T | null) {
  return (body: unknown): Page<T> | null => {
    if (!isObj(body) || !Array.isArray(body.items)) return null;
    if (body.nextCursor !== null && !isStr(body.nextCursor)) return null;
    const items: T[] = [];
    for (const raw of body.items) {
      const item = parse(raw);
      if (item === null) return null;
      items.push(item);
    }
    const page: Page<T> = { items, nextCursor: body.nextCursor };
    if (isInt(body.total) && body.total >= 0) page.total = body.total;
    return page;
  };
}

function parseArchive(v: unknown): ArchiveResult | null {
  if (!isObj(v) || !isId(v.id) || v.archived !== true || !isInt(v.version)) return null;
  return { id: v.id, archived: true, version: v.version };
}

function parseAuthor(v: unknown): { login: string } | null {
  return isObj(v) && isStr(v.login) ? { login: v.login } : null;
}

function parsePublishedMaterial(v: unknown): PublishedMaterial | null {
  if (
    !isObj(v) ||
    !isId(v.id) ||
    !isId(v.versionId) ||
    !isStr(v.title) ||
    !isStr(v.sourceUrl) ||
    !isStr(v.collectedAt) ||
    !isKind(v.contentKind)
  ) {
    return null;
  }
  if (!isStr(v.content)) return null;
  const out: PublishedMaterial = {
    id: v.id,
    versionId: v.versionId,
    title: v.title,
    sourceUrl: v.sourceUrl,
    collectedAt: v.collectedAt,
    contentKind: v.contentKind,
    content: v.content,
  };
  if (isInt(v.number)) out.number = v.number;
  return out;
}

function parsePublicSnapshot(v: unknown): PublicSnapshot | null {
  if (!isObj(v) || !Array.isArray(v.materials)) return null;
  const author = parseAuthor(v.author);
  const materials = v.materials.map(parsePublishedMaterial);
  if (
    !author ||
    materials.some((m) => m === null) ||
    !isId(v.id) ||
    !isId(v.documentId) ||
    !isId(v.versionId) ||
    !isStr(v.title) ||
    !isStr(v.content) ||
    !isStr(v.publishedAt)
  ) {
    return null;
  }
  return {
    id: v.id,
    documentId: v.documentId,
    versionId: v.versionId,
    title: v.title,
    content: v.content,
    publishedAt: v.publishedAt,
    materials: materials as PublishedMaterial[],
    author,
  };
}

function parsePublicSummary(v: unknown): PublicDocumentSummary | null {
  if (!isObj(v)) return null;
  const author = parseAuthor(v.author);
  if (!author || !isId(v.id) || !isId(v.documentId) || !isStr(v.title) || !isStr(v.publishedAt)) return null;
  return { id: v.id, documentId: v.documentId, title: v.title, publishedAt: v.publishedAt, author };
}

function parsePreviewMaterial(v: unknown): PreviewMaterial | null {
  if (
    !isObj(v) ||
    !isId(v.id) ||
    !isId(v.versionId) ||
    !isInt(v.number) ||
    !isStr(v.title) ||
    !isStr(v.sourceUrl) ||
    !isStr(v.collectedAt) ||
    !isKind(v.contentKind) ||
    !isStr(v.content) ||
    typeof v.archived !== "boolean" ||
    !Array.isArray(v.relations) ||
    !v.relations.every((r) => isObj(r) && isId(r.id) && isInt(r.version))
  ) {
    return null;
  }
  return {
    id: v.id,
    versionId: v.versionId,
    number: v.number,
    title: v.title,
    sourceUrl: v.sourceUrl,
    collectedAt: v.collectedAt,
    contentKind: v.contentKind,
    content: v.content,
    archived: v.archived,
    relations: (v.relations as Obj[]).map((r) => ({ id: r.id as string, version: r.version as number })),
  };
}

function parsePreview(v: unknown): PublicationPreview | null {
  if (
    !isObj(v) ||
    !isId(v.documentId) ||
    !isId(v.versionId) ||
    !isStr(v.title) ||
    !isStr(v.content) ||
    !isInt(v.expectedVersion) ||
    !isId(v.previewToken) ||
    typeof v.publishable !== "boolean" ||
    !Array.isArray(v.materials)
  ) {
    return null;
  }
  const materials = v.materials.map(parsePreviewMaterial);
  if (materials.some((m) => m === null)) return null;
  return {
    documentId: v.documentId,
    versionId: v.versionId,
    title: v.title,
    content: v.content,
    expectedVersion: v.expectedVersion,
    previewToken: v.previewToken,
    publishable: v.publishable,
    materials: materials as PreviewMaterial[],
  };
}

function parseAdminAccount(v: unknown): AdminAccount | null {
  if (
    !isObj(v) ||
    !isId(v.accountId) ||
    !isStr(v.githubId) ||
    !isStr(v.login) ||
    (v.role !== "admin" && v.role !== "editor" && v.role !== "commenter") ||
    typeof v.isApproved !== "boolean" ||
    !isStr(v.createdAt) ||
    !isStr(v.updatedAt) ||
    !isId(v.version)
  ) {
    return null;
  }
  return {
    accountId: v.accountId,
    githubId: v.githubId,
    login: v.login,
    role: v.role,
    isApproved: v.isApproved,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    version: v.version,
  };
}

// ---- 요청 공통 ----

export interface MutationContext {
  csrfToken: string;
  idempotencyKey: string;
}

export function mutate<T>(
  path: `/${string}`,
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body: unknown,
  parse: (v: unknown) => T | null,
  ctx: MutationContext,
  extraHeaders?: Record<string, string>
): Promise<FetchResult<T>> {
  return fetchJson(apiUrl(path), parse, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": ctx.csrfToken,
      "Idempotency-Key": ctx.idempotencyKey,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

export function listQuery(cursor?: string | null, extra?: Record<string, string>): string {
  const params = new URLSearchParams({ limit: "30", ...extra });
  if (cursor) params.set("cursor", cursor);
  return `?${params.toString()}`;
}

const enc = encodeURIComponent;
const collection = (type: ItemType) => (type === "material" ? "materials" : "documents");

// ---- 자료·문서 ----

// #105 summary·bibliography: 생성에서 생략 = null, 수정에서 생략 = 최신 값을 이어 받음, null = 지움.
export interface MaterialInput {
  title: string;
  sourceUrl: string;
  collectedAt: string;
  contentKind: ContentKind;
  content: string;
  summary?: string | null;
  bibliography?: Bibliography | null;
}

export interface DocumentInput {
  title: string;
  content: string;
  summary?: string | null;
}

// #119 I2(issue119 §I2): q = 최신 제목(자료는 원본 주소도) 부분 일치, sort = updated(기본)|created|title|domain(자료만).
// cursor는 같은 sort에서만 이어 쓸 수 있다(바꾸면 처음부터).
export type ItemSort = "updated" | "created" | "title" | "domain";
export interface ItemListOptions {
  q?: string;
  sort?: ItemSort;
}

const itemQuery = (archived: boolean, opts: ItemListOptions) => ({
  ...(archived ? { archived: "true" } : {}),
  ...(opts.q ? { q: opts.q } : {}),
  ...(opts.sort && opts.sort !== "updated" ? { sort: opts.sort } : {}),
});

export const listMaterials = (cursor?: string | null, archived = false, opts: ItemListOptions = {}) =>
  fetchJson(apiUrl(`/research/materials${listQuery(cursor, itemQuery(archived, opts))}`), parsePage(parseMaterialSummary));

export const listDocuments = (cursor?: string | null, archived = false, opts: Omit<ItemListOptions, "sort"> & { sort?: Exclude<ItemSort, "domain"> } = {}) =>
  fetchJson(apiUrl(`/research/documents${listQuery(cursor, itemQuery(archived, opts))}`), parsePage(parseDocumentSummary));

export const getMaterial = (id: string) => fetchJson(apiUrl(`/research/materials/${enc(id)}`), parseMaterial);
export const getDocument = (id: string) => fetchJson(apiUrl(`/research/documents/${enc(id)}`), parseDocument);

export const createMaterial = (input: MaterialInput, ctx: MutationContext) =>
  mutate("/research/materials", "POST", input, parseMaterial, ctx);
export const createDocument = (input: DocumentInput, ctx: MutationContext) =>
  mutate("/research/documents", "POST", input, parseDocument, ctx);

export const updateMaterial = (id: string, input: MaterialInput, expectedVersion: number, ctx: MutationContext) =>
  mutate(`/research/materials/${enc(id)}`, "PATCH", { ...input, expectedVersion }, parseMaterial, ctx);
export const updateDocument = (id: string, input: DocumentInput, expectedVersion: number, ctx: MutationContext) =>
  mutate(`/research/documents/${enc(id)}`, "PATCH", { ...input, expectedVersion }, parseDocument, ctx);

export const archiveItem = (type: ItemType, id: string, expectedVersion: number, ctx: MutationContext) =>
  mutate(`/research/${collection(type)}/${enc(id)}`, "DELETE", { expectedVersion }, parseArchive, ctx);

export const listVersions = (type: ItemType, id: string, cursor?: string | null) =>
  fetchJson(apiUrl(`/research/${collection(type)}/${enc(id)}/versions${listQuery(cursor)}`), parsePage(parseVersionSummary));

export const getVersion = (type: ItemType, id: string, versionId: string) =>
  fetchJson(apiUrl(`/research/${collection(type)}/${enc(id)}/versions/${enc(versionId)}`), parseVersion);

// ---- #22 서버 초안 ----

export interface DraftInput {
  title: string;
  content: string;
}

/** 새 초안. 기존 문서면 base(문서 version·현재 snapshot ID)를 함께 보낸다. */
export const createDraft = (
  input: DraftInput & { documentId?: string; baseDocumentVersion?: number; baseVersionId?: string },
  ctx: MutationContext
) => mutate("/research/document-drafts", "POST", input, parseDraft, ctx);
export const listDrafts = (cursor?: string | null) =>
  fetchJson(apiUrl(`/research/document-drafts${listQuery(cursor)}`), parsePage(parseDraft));
export const getDraft = (id: string) => fetchJson(apiUrl(`/research/document-drafts/${enc(id)}`), parseDraft);
export const getDocumentDraft = (documentId: string) =>
  fetchJson(apiUrl(`/research/documents/${enc(documentId)}/draft`), parseDocumentDraft);
export const saveDraft = (id: string, input: DraftInput, expectedDraftRevision: number, ctx: MutationContext) =>
  mutate(`/research/document-drafts/${enc(id)}`, "PUT", { ...input, expectedDraftRevision }, parseDraft, ctx);
export const discardDraft = (id: string, expectedDraftRevision: number, ctx: MutationContext) =>
  mutate(`/research/document-drafts/${enc(id)}`, "DELETE", { expectedDraftRevision }, parseDraft, ctx);
/** 명시 저장: 버전 1개를 만든다(최신 버전과 같으면 만들지 않는다, #141 isUnchanged). 기존 문서는 expectedVersion 필수, base가 바뀌었으면 비교 뒤 현재 snapshot ID를 resolvedBaseVersionId로. */
export const commitDraft = (
  id: string,
  // #105 summary: 생략 = 최신 값을 이어 받음(새 문서는 null), null = 지움. 초안 본문에는 summary가 없다.
  body: { expectedDraftRevision: number; expectedVersion?: number; resolvedBaseVersionId?: string; summary?: string | null },
  ctx: MutationContext
) => mutate(`/research/document-drafts/${enc(id)}/commit`, "POST", body, parseCommit, ctx);

// ---- #106 자료 첨부(PDF) ----

export const listAttachments = (materialId: string) =>
  fetchJson(apiUrl(`/research/materials/${enc(materialId)}/attachments`), parseAttachmentList);

// 서버는 전체 5분에서 끊는다. 그 응답(408)을 받을 수 있게 조금 더 기다린다.
const ATTACHMENT_UPLOAD_TIMEOUT_MS = 330_000;
// 서버는 전체 10분에서 끊는다.
const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 630_000;

/** 파일 바이트를 그대로 보낸다. 이름과 출처는 헤더라 퍼센트 인코딩한다. created가 false면 내용이 같은 기존 첨부다. */
export const uploadAttachment = (materialId: string, file: Blob, meta: { fileName: string; source: string | null }, ctx: MutationContext) =>
  fetchJson(
    apiUrl(`/research/materials/${enc(materialId)}/attachments`),
    (v) => {
      const attachment = parseAttachment(v);
      return attachment && isObj(v) && typeof v.created === "boolean" ? { attachment, created: v.created } : null;
    },
    {
      method: "POST",
      headers: {
        "Content-Type": "application/pdf",
        "X-Attachment-Name": enc(meta.fileName),
        ...(meta.source ? { "X-Attachment-Source": enc(meta.source) } : {}),
        "X-CSRF-Token": ctx.csrfToken,
        "Idempotency-Key": ctx.idempotencyKey,
      },
      body: file,
    },
    ATTACHMENT_UPLOAD_TIMEOUT_MS
  );

/** 참조가 가리키는 첨부의 상태. 한 번에 50개까지이며 없는 ID와 남의 ID는 결과에 없다. */
export const getAttachmentStates = (ids: string[]) =>
  fetchJson(apiUrl(`/research/attachments?ids=${ids.map(enc).join(",")}`), parseAttachmentStates);

// 어떤 첨부와도 맞지 않는 ID. 계약상 결과에서 빠질 뿐 요청은 성공한다.
const NO_ATTACHMENT = "00000000-0000-0000-0000-000000000000";
/** 자료를 고르기 전에 첨부 기능이 켜져 있는지만 묻는다. */
export const getAttachmentFeature = () => getAttachmentStates([NO_ATTACHMENT]);

export const attachmentFileUrl = (id: string) => apiUrl(`/research/attachments/${enc(id)}/file`);
export const fetchAttachmentFile = (id: string) => fetchBlob(attachmentFileUrl(id), ATTACHMENT_DOWNLOAD_TIMEOUT_MS);

export const deleteAttachment = (id: string, ctx: MutationContext) =>
  mutate(`/research/attachments/${enc(id)}`, "DELETE", {}, (v) => (isObj(v) && v.deleted === true ? { id } : null), ctx);

// ---- 관계 ----

// #105 근거 위치 입력. locator, quote, attachment(#106) 중 하나 이상(글은 공백뿐 금지).
export interface EvidenceInput {
  itemId: string;
  versionId: string;
  locator?: string | null;
  quote?: string | null;
  attachment?: { id: string; page: number };
}

// #105 directed는 보내지 않는다(서버가 kind에서 정한다). description(근거 문구)은 필수.
export interface RelationInput {
  source: { type: ItemType; id: string };
  target: { type: ItemType; id: string };
  kind: string;
  description: string;
  evidence?: EvidenceInput[];
}

/** #105 관계 어휘(인증 없음). 화면의 kind 선택지·문구·극성 묶음은 이 응답만 따른다. */
export const getRelationKinds = () => fetchJson(apiUrl("/research/relation-kinds"), parseRelationKinds);

export const listItemRelations = (type: ItemType, id: string, cursor?: string | null) =>
  fetchJson(apiUrl(`/research/${collection(type)}/${enc(id)}/relations${listQuery(cursor)}`), parsePage(parseRelation));

export const createRelation = (input: RelationInput, ctx: MutationContext) =>
  mutate("/research/relations", "POST", input, parseRelation, ctx);

export const updateRelation = (
  id: string,
  // evidence: 생략 = 기존 목록 유지, 보내면 전체 교체, [] = 비움
  input: { kind: string; description: string; evidence?: EvidenceInput[] },
  expectedVersion: number,
  ctx: MutationContext
) => mutate(`/research/relations/${enc(id)}`, "PATCH", { ...input, expectedVersion }, parseRelation, ctx);

export const deleteRelation = (id: string, expectedVersion: number, ctx: MutationContext) =>
  mutate(`/research/relations/${enc(id)}`, "DELETE", { expectedVersion }, parseArchive, ctx);

// ---- 공개 (정책 확정 전에는 서버가 쓰기를 503 policy_pending으로 거절) ----

/** 공개 전 미리보기. versionId를 생략하면 최신 문서 버전 기준. */
export const getPublicationPreview = (id: string, versionId?: string) =>
  fetchJson(
    apiUrl(`/research/documents/${enc(id)}/publication-preview${versionId ? `?versionId=${enc(versionId)}` : ""}`),
    parsePreview
  );

/** 미리보기에 보인 문서 버전과 직접 연결 자료 전체를 공개한다(자료는 서버가 도출·고정). */
export const publishDocument = (id: string, preview: PublicationPreview, ctx: MutationContext) =>
  mutate(
    `/research/documents/${enc(id)}/publications`,
    "POST",
    { versionId: preview.versionId, expectedVersion: preview.expectedVersion, previewToken: preview.previewToken },
    parsePublicSnapshot,
    ctx
  );

export const revokePublication = (id: string, expectedVersion: number, ctx: MutationContext) =>
  mutate(`/research/documents/${enc(id)}/publication`, "DELETE", { expectedVersion }, (v) => (isObj(v) ? v : null), ctx);

export const listPublicDocuments = (cursor?: string | null) =>
  fetchJson(apiUrl(`/public/documents${listQuery(cursor)}`), parsePage(parsePublicSummary));

export const getPublicDocument = (documentId: string) =>
  fetchJson(apiUrl(`/public/documents/${enc(documentId)}`), parsePublicSnapshot);

// ---- 오류 안내 ----

// #22 409 conflict의 세부 사유(error.details.reason). 다른 409에는 없을 수 있어 일반 문구로 둔다.
const CONFLICT_REASONS: Record<string, string> = {
  active_draft_exists: "이 문서에는 이미 작성 중인 초안이 있습니다. 그 초안을 불러와 이어서 쓰세요.",
  draft_revision: "다른 탭이나 기기에서 이 초안이 먼저 바뀌었습니다. 서버의 초안과 지금 입력 중 하나를 고르세요.",
  draft_closed: "이 초안은 이미 저장되었거나 버려져 더 이상 고칠 수 없습니다. 지금 입력은 화면에 남아 있습니다.",
  document_version: "문서가 그사이 바뀌었습니다. 현재 버전과 비교한 뒤 다시 저장하세요.",
  resource_version: "다른 곳에서 새 버전을 저장했습니다. 최신 내용을 불러와 비교한 뒤 다시 저장하세요.",
  base_changed: "초안을 시작한 뒤 문서가 바뀌었습니다. 현재 버전과 비교한 뒤 다시 저장하세요.",
  archived: "보관한 문서라 저장할 수 없습니다. 입력은 그대로 있습니다.",
};

// #105 422 validation_error의 details.reason
const VALIDATION_REASONS: Record<string, string> = {
  relation_kind_unknown: "관계 유형을 목록에서 골라 주세요.",
  relation_direction_mismatch: "이 관계의 방향과 맞지 않는 유형입니다. 다른 유형을 골라 주세요.",
  relation_reason_required: "연결한 이유(근거)를 입력해 주세요.",
  evidence_limit_exceeded: `근거 위치는 ${LIMITS.evidence}개까지 넣을 수 있습니다.`,
  evidence_endpoint_mismatch: "근거 위치는 이 관계로 연결된 두 항목에서만 고를 수 있습니다.",
  evidence_version_not_found: "근거로 고른 버전을 찾을 수 없습니다. 목록을 새로 불러온 뒤 다시 골라 주세요.",
  evidence_attachment_mismatch: "근거로 고른 첨부파일을 그 자료에서 찾을 수 없습니다. 다시 골라 주세요.",
  evidence_attachment_deleted: "근거로 고른 첨부파일이 삭제되었습니다. 다른 파일을 골라 주세요.",
};

// #106 422 validation_error의 details.field
const VALIDATION_FIELDS: Record<string, string> = {
  fileName: "파일 이름을 바꾼 뒤 다시 올려 주세요. .pdf로 끝나고 200자 이하여야 하며, 보이지 않는 문자가 있으면 안 됩니다.",
  source: "출처는 http:// 또는 https:// 주소나 DOI(10.으로 시작)로 입력해 주세요. 이 서비스의 첨부파일 주소는 쓸 수 없습니다.",
};

/** #106 공개할 때 쪽 번호로 바꿀 수 없는 첨부 참조. 문서·글의 미리보기와 발행이 같은 값을 준다. 고칠 항목의 링크는 ErrorNotice가 붙인다. */
function unresolvedReference(type?: FailureItem["type"]): string {
  if (type === "post") return "글에 공개할 수 없는 첨부파일 주소가 있습니다. 그 주소를 지우고 새 버전을 저장한 뒤 다시 시도해 주세요.";
  const where = type === "material" ? "자료의 " : type === "document" ? "문서의 " : "";
  return `${where}제목이나 본문에 공개할 수 없는 모양의 첨부파일 참조가 있습니다. 그 참조를 지우고 ‘첨부파일 쪽 참조 넣기’로 다시 넣어 저장해 주세요.`;
}

/** 계약의 오류 코드를 사용자 안내 문구로 바꾼다. 알 수 없는 실패는 null(호출 측이 일반 문구 사용). */
export function researchErrorMessage(failure: FetchFailure): string | null {
  if (failure.kind !== "http") return null;
  switch (failure.code) {
    case "unauthenticated":
      return "로그인이 필요합니다. 다시 로그인해 주세요.";
    case "forbidden":
      return "이 기능을 이용할 권한이 없습니다. 개인 자료·문서 기능은 관리자가 승인한 편집자·관리자만 이용할 수 있습니다.";
    case "csrf_invalid":
    case "origin_not_allowed":
      return "요청을 확인하지 못했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.";
    case "not_found":
      return "항목을 찾을 수 없습니다.";
    case "conflict":
      return own(CONFLICT_REASONS, failure.reason ?? "") ?? "다른 곳에서 먼저 변경되었습니다. 최신 내용을 다시 불러온 뒤 시도해 주세요.";
    case "duplicate":
      return "같은 관계가 이미 있습니다.";
    case "idempotency_conflict":
      return "이전 요청과 충돌했습니다. 다시 시도해 주세요.";
    case "validation_error":
      if (failure.reason === "attachment_reference_unresolved") return unresolvedReference(failure.item?.type);
      return own(VALIDATION_REASONS, failure.reason ?? "") ?? own(VALIDATION_FIELDS, failure.field ?? "") ?? "입력값을 확인해 주세요.";
    case "policy_pending":
      return "이용 정책이 확정되기 전이라 아직 사용할 수 없습니다.";
    case "not_ready":
      return "서비스가 준비되지 않았습니다. 잠시 후 다시 시도해 주세요.";
    // #106 첨부
    case "payload_too_large":
      return "파일이 너무 큽니다.";
    case "unsupported_media_type":
      return failure.reason === "pdf_incomplete"
        ? "PDF가 잘렸거나 손상되었습니다. 파일을 다시 받거나 PDF로 다시 저장해 올려 주세요."
        : "PDF로 읽을 수 없는 파일입니다. PDF로 다시 저장해 올려 주세요.";
    case "upload_timeout":
      return "전송이 너무 오래 걸려 끊겼습니다. 다시 시도해 주세요.";
    case "attachment_capacity_reached":
      return "서비스의 저장 공간이 가득 차 더 올릴 수 없습니다. 관리자에게 알려 주세요.";
    case "attachment_limit_exceeded":
      return "이 자료에는 파일을 더 붙일 수 없습니다. 필요 없는 파일을 지운 뒤 다시 시도해 주세요.";
    case "attachments_disabled":
      return "지금은 첨부파일을 사용할 수 없습니다.";
    case "attachment_busy":
      return "다른 파일 전송이 끝나지 않았습니다. 잠시 후 다시 시도해 주세요.";
    case "attachment_store_unavailable":
      return "파일 저장소에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.";
    default:
      return null;
  }
}

// ---- 관리자 (승인된 admin 전용) ----

export interface AdminAccountFilter {
  // #119 L1·L5(issue119 §L1): 승인 여부, 역할, login 부분 일치
  approved?: boolean;
  role?: AdminAccount["role"];
  q?: string;
}

export const listAdminAccounts = (cursor?: string | null, f: AdminAccountFilter = {}) =>
  fetchJson(
    apiUrl(
      `/admin/accounts${listQuery(cursor, {
        ...(f.approved !== undefined ? { approved: String(f.approved) } : {}),
        ...(f.role ? { role: f.role } : {}),
        ...(f.q ? { q: f.q } : {}),
      })}`
    ),
    parsePage(parseAdminAccount)
  );

export interface AuditEntry {
  id: string;
  createdAt: string;
  actor: { kind: "account"; accountId: string; login: string | null } | { kind: "operator"; label: string };
  account: { accountId: string; login: string; githubId: string };
  reason: string;
  before: { role: string; isApproved: boolean };
  after: { role: string; isApproved: boolean };
}

function parseMembershipState(v: unknown): AuditEntry["before"] | null {
  return isObj(v) && isStr(v.role) && typeof v.isApproved === "boolean" ? { role: v.role, isApproved: v.isApproved } : null;
}

function parseAuditEntry(v: unknown): AuditEntry | null {
  if (!isObj(v) || !isId(v.id) || !isStr(v.createdAt) || !isStr(v.reason) || !isObj(v.actor) || !isObj(v.account)) return null;
  const before = parseMembershipState(v.before);
  const after = parseMembershipState(v.after);
  const a = v.account;
  if (!before || !after || !isId(a.accountId) || !isStr(a.login) || !isStr(a.githubId)) return null;
  const act = v.actor;
  let actor: AuditEntry["actor"];
  if (act.kind === "account" && isId(act.accountId) && (act.login === null || isStr(act.login))) actor = { kind: "account", accountId: act.accountId, login: act.login };
  else if (act.kind === "operator" && isStr(act.label)) actor = { kind: "operator", label: act.label };
  else return null;
  return { id: v.id, createdAt: v.createdAt, actor, account: { accountId: a.accountId, login: a.login, githubId: a.githubId }, reason: v.reason, before, after };
}

export interface UrlMetadata {
  url: string;
  title?: string;
  siteName?: string;
  bibliography: Bibliography | null;
}

function parseUrlMetadata(v: unknown): UrlMetadata | null {
  if (!isObj(v) || !isStr(v.url)) return null;
  const bib = v.bibliography === undefined ? null : parseBibliography(v.bibliography);
  if (bib === undefined) return null;
  return {
    url: v.url,
    ...(isStr(v.title) && v.title ? { title: v.title } : {}),
    ...(isStr(v.siteName) && v.siteName ? { siteName: v.siteName } : {}),
    bibliography: bib,
  };
}

/**
 * #119 K3(issue119 §K3): 출처 URL의 제목·서지정보를 서버가 읽어 준다(저장하지 않는다). 승인 회원 session + CSRF, Idempotency-Key 없음.
 * 몇 초 걸릴 수 있다(서버 예산 5초 + 느린 응답).
 */
export const fetchUrlMetadata = (url: string, csrfToken: string) =>
  fetchJson(
    apiUrl("/research/url-metadata"),
    parseUrlMetadata,
    { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, body: JSON.stringify({ url }) },
    15_000
  );

/** K3 오류 안내 */
export function urlMetadataError(failure: FetchFailure): string {
  if (failure.kind === "http") {
    switch (failure.code) {
      // issue119 r2: 이름이 없거나 내부 주소라는 뜻을 비치지 않는 한 문장(내부 이름 탐색 방지)
      case "url_not_allowed":
        return "이 주소는 가져올 수 없습니다. 직접 입력해 주세요.";
      case "validation_error":
        return "출처 URL 형식을 확인해 주세요.";
      case "unsupported_content":
        return "웹페이지(HTML)가 아니거나 읽을 수 없는 형식이라 정보를 가져오지 못했습니다. 직접 입력해 주세요.";
      case "fetch_failed":
        return "페이지를 불러오지 못했습니다(응답 없음·오류·너무 많은 이동). 직접 입력해 주세요.";
      case "rate_limited":
        return "요청이 많습니다. 잠시 뒤 다시 시도해 주세요.";
      case "not_ready":
        return "이 서버에서는 자동 채우기를 쓸 수 없습니다. 직접 입력해 주세요.";
    }
    if (failure.status === 401 || failure.status === 403) return "로그인·승인 상태를 확인해 주세요.";
  }
  if (failure.kind === "timeout") return "응답이 늦어 멈췄습니다. 다시 시도하거나 직접 입력해 주세요.";
  return "정보를 가져오지 못했습니다. 직접 입력해 주세요.";
}

/** #119 L3(issue119 §L3): 권한 변경 감사 기록(관리자 전용, 최신순, 읽기 전용). */
export const listAdminAudit = (cursor?: string | null, accountId?: string) =>
  fetchJson(apiUrl(`/admin/audit${listQuery(cursor, accountId ? { accountId } : undefined)}`), parsePage(parseAuditEntry));

export const setMembership = (
  accountId: string,
  input: { role: "editor" | "commenter"; isApproved: boolean; reason: string },
  expectedVersion: string,
  ctx: MutationContext
) => mutate(`/admin/accounts/${enc(accountId)}/membership`, "PUT", { ...input, expectedVersion }, parseAdminAccount, ctx);
