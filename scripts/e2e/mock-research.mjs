// M3 모의 API (api-contracts/m3-research-data.md). 화면 검증용 메모리 구현이며 실제 backend·DB가 아니다.
// 계약의 소유권(타인 ID 404), Origin/CSRF, Idempotency-Key 재생, expectedVersion 충돌, 정책 대기 응답을 흉내 낸다.
import crypto from "node:crypto";
import {
  IMAGE_LIMIT, resolvePostMaterials, handleImageDelete, handleImageRead, handlePostMutation, handlePostRead, handlePublicPosts,
  mediaBytes, uploadImage,
} from "./mock-posts.mjs";
import {
  ATTACHMENT_LIMIT, dropsResponse, evidenceAttachmentProblem, evidenceAttachmentView, handleAttachmentDelete, handleAttachmentRead, publicText,
  refuseUpload, unresolved, uploadAttachment,
} from "./mock-attachments.mjs";

export const researchMode = {
  // #36 서버가 요구하는 글 본문 계약 revision(X-Post-Contract-Revision). 다른 값으로 바꾸면 구형 화면 차단을 흉내 낸다.
  postRevision: "1.1",
  // "approved": 승인 계정 허용 / "pending": 모든 개인 API 503 policy_pending
  access: "approved",
  // 확정 정책(0004 이후): 공개 쓰기 허용. "pending"은 이전 정책 대기 상태 재현용.
  publish: "allowed",
  // "reject": 변경 요청을 403 csrf_invalid로 거절(키 확인 전 단계)
  csrf: "normal",
};

const items = new Map(); // id -> item
const relations = new Map(); // id -> relation
const idem = new Map(); // owner:key -> { fp, status, body }
const drafts = new Map(); // #22 id -> draft

const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
const fail = (status, code, message, extra = {}) => ({ status, body: { error: { code, message, ...extra } } });
const ok = (status, body) => ({ status, body });

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

// ---- 표현 ----

function latest(item) {
  return item.versions.at(-1);
}
function summary(item) {
  const v = latest(item);
  const base = {
    id: item.id,
    type: item.type,
    title: v.title,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    version: item.version,
    latestVersion: { id: v.id, number: v.number, createdAt: v.createdAt },
    archived: item.archived,
  };
  // #105 한 줄 요약(자료·문서)·서지정보(자료). 기존 버전은 null로 읽힌다.
  base.summary = v.summary ?? null;
  if (item.type === "material")
    return { ...base, sourceUrl: v.sourceUrl, collectedAt: v.collectedAt, contentKind: v.contentKind, bibliography: v.bibliography ?? null };
  return {
    ...base,
    publication: item.publication && {
      id: item.publication.id,
      state: "published",
      versionId: item.publication.versionId,
      publishedAt: item.publication.publishedAt,
      materialIds: item.publication.materials.map((m) => m.id),
      materials: item.publication.materials.map((m) => ({ id: m.id, versionId: m.versionId })),
    },
  };
}
const detail = (item) => ({ ...summary(item), content: latest(item).content });
function versionView(item, v, withContent) {
  const out = { id: v.id, itemId: item.id, number: v.number, title: v.title, createdAt: v.createdAt, summary: v.summary ?? null };
  if (item.type === "material")
    Object.assign(out, { sourceUrl: v.sourceUrl, collectedAt: v.collectedAt, contentKind: v.contentKind, bibliography: v.bibliography ?? null });
  if (withContent) out.content = v.content;
  return out;
}
const endpoint = (ref) => ({ type: ref.type, id: ref.id, title: latest(items.get(ref.id)).title });
function evidenceView(e) {
  const v = items.get(e.itemId)?.versions.find((x) => x.id === e.versionId);
  return { itemId: e.itemId, versionId: e.versionId, versionNumber: v?.number ?? 0, locator: e.locator ?? null, quote: e.quote ?? null, attachment: evidenceAttachmentView(e.attachment) };
}
function relationView(rel, selfId) {
  const out = {
    id: rel.id,
    source: endpoint(rel.source),
    target: endpoint(rel.target),
    kind: rel.kind,
    kindKnown: RELATION_KINDS.items.some((k) => k.key === rel.kind),
    description: rel.description,
    directed: rel.directed,
    evidence: (rel.evidence ?? []).map(evidenceView),
    version: rel.version,
    createdAt: rel.createdAt,
    updatedAt: rel.updatedAt,
  };
  if (selfId) out.direction = !rel.directed ? "bidirectional" : rel.source.id === selfId ? "outgoing" : "incoming";
  return out;
}
function page(list, url) {
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 30)));
  const start = Number(url.searchParams.get("cursor") ?? 0);
  const slice = list.slice(start, start + limit);
  return { items: slice, nextCursor: start + limit < list.length ? String(start + limit) : null };
}
const byUpdated = (a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);

function snapshot(item) {
  const pub = item.publication;
  const v = item.versions.find((x) => x.id === pub.versionId);
  return {
    id: pub.id,
    documentId: item.id,
    versionId: v.id,
    title: v.title,
    content: publicText(v.content),
    publishedAt: pub.publishedAt,
    materials: pub.materials.map((m) => ({ ...m.snapshot })),
    author: { login: pub.authorLogin },
  };
}

// ---- #105 관계 어휘·근거·서지정보(api-contracts/issue105-research-wiki-v1.1.md) ----

const kindRow = (key, label, inverseLabel, polarity, directed, cito) => ({ key, label, inverseLabel, polarity, directed, cito });
export const RELATION_KINDS = {
  items: [
    kindRow("supports", "지지함", "지지받음", "positive", true, ["supports", "citesAsEvidence"]),
    kindRow("confirms", "재현·확인함", "확인됨", "positive", true, ["confirms"]),
    kindRow("extends", "확장함", "확장됨", "positive", true, ["extends"]),
    kindRow("disputes", "이견 있음", "이견 받음", "negative", true, ["disputes", "disagreesWith"]),
    kindRow("refutes", "반박함", "반박됨", "negative", true, ["refutes"]),
    kindRow("qualifies", "조건을 닮", "조건이 달림", "neutral", true, ["qualifies"]),
    kindRow("uses_method", "방법 차용", "방법 제공", "neutral", true, ["usesMethodIn"]),
    kindRow("uses_data", "데이터 사용", "데이터 제공", "neutral", true, ["usesDataFrom"]),
    kindRow("updates", "갱신·대체함", "갱신됨", "neutral", true, ["updates"]),
    kindRow("same_topic", "같은 주제", "같은 주제", "neutral", false, ["citesAsRelated"]),
  ],
  polarityGroups: [
    { key: "positive", label: "지지·확장" },
    { key: "negative", label: "반박·이견" },
    { key: "neutral", label: "중립" },
  ],
  legacyLabel: "기타",
};
const cp = (s) => [...s].length;
const invalidReason = (reason, message) => fail(422, "validation_error", message, { details: { reason } });
const structural = (path, message) => fail(422, "validation_error", "Invalid request fields", { fields: [{ path, message }] });
const blank = (v) => typeof v !== "string" || !v.trim();

// 근거 목록 확인. 문제가 있으면 오류 응답, 없으면 저장할 목록.
// saved: 수정이면 지금 저장된 근거(삭제된 첨부는 여기 있는 것만 다시 받는다, #106).
function checkEvidence(list, rel, owner, saved = []) {
  if (!Array.isArray(list)) return { error: structural("body.evidence", "array") };
  if (list.length > 20) return { error: invalidReason("evidence_limit_exceeded", "Too many evidence items") };
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object" || typeof e.itemId !== "string" || typeof e.versionId !== "string") return { error: structural("body.evidence", "itemId/versionId") };
    if (Object.keys(e).some((k) => !["itemId", "versionId", "locator", "quote", "attachment"].includes(k))) return { error: structural("body.evidence", "unknown key") };
    const locator = e.locator ?? null;
    const quote = e.quote ?? null;
    const attachment = e.attachment ?? null;
    if ((locator !== null && (blank(locator) || cp(locator) > 100)) || (quote !== null && (blank(quote) || cp(quote) > 500)) || (locator === null && quote === null && attachment === null))
      return { error: structural("body.evidence", "locator/quote") };
    if (e.itemId !== rel.source.id && e.itemId !== rel.target.id) return { error: invalidReason("evidence_endpoint_mismatch", "Evidence item is not an endpoint") };
    const item = items.get(e.itemId);
    if (!item || item.owner !== owner || !item.versions.some((v) => v.id === e.versionId)) return { error: invalidReason("evidence_version_not_found", "Version not found") };
    const problem = attachment && evidenceAttachmentProblem(attachment, e.itemId, owner, saved);
    if (problem) return { error: problem === "structural" ? structural("body.evidence", "attachment") : invalidReason(problem, "Invalid attachment") };
    out.push({ itemId: e.itemId, versionId: e.versionId, locator, quote, ...(attachment ? { attachment } : {}) });
  }
  if (new Set(out.map((e) => JSON.stringify(e))).size !== out.length) return { error: structural("body.evidence", "duplicate") };
  return { evidence: out };
}

const BIB_KEYS = ["type", "title", "author", "issued", "container-title", "publisher", "volume", "issue", "page", "number", "DOI", "ISBN", "ISSN"];
function bibliographyProblem(b) {
  if (b === null) return null;
  if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.type !== "string") return "object with type";
  if (Object.keys(b).some((k) => !BIB_KEYS.includes(k))) return "unknown key";
  if (b.DOI !== undefined && !/^10\.\S+\/\S+$/.test(b.DOI)) return "DOI";
  return null;
}
function summaryProblem(v) {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return "string";
  const t = v.trim();
  return !t || cp(t) > 300 || /[\r\n]/.test(t) ? "1-300, single line" : null;
}
// 새 버전의 요약·서지정보: 생략하면 이전 버전 값(없으면 null)을 이어 받는다.
const carry = (b, key, prev) => (key in b ? (typeof b[key] === "string" ? b[key].trim() : b[key]) : (prev?.[key] ?? null));

// ---- 검증 ----

function validateItem(type, b) {
  const fields = [];
  if (typeof b.title !== "string" || !b.title.trim() || b.title.length > 300) fields.push({ path: "body.title", message: "required, <=300" });
  if (typeof b.content !== "string" || b.content.length > 200000) fields.push({ path: "body.content", message: "<=200000" });
  if (type === "material") {
    let urlOk = false;
    try {
      urlOk = ["http:", "https:"].includes(new URL(b.sourceUrl).protocol);
    } catch {}
    if (!urlOk) fields.push({ path: "body.sourceUrl", message: "absolute http/https" });
    if (typeof b.collectedAt !== "string" || Number.isNaN(Date.parse(b.collectedAt)) || !/(Z|[+-]\d\d:\d\d)$/.test(b.collectedAt))
      fields.push({ path: "body.collectedAt", message: "timezone-aware RFC3339" });
    if (!["full", "excerpt", "summary"].includes(b.contentKind)) fields.push({ path: "body.contentKind", message: "invalid" });
    const bib = bibliographyProblem(b.bibliography === undefined ? null : b.bibliography);
    if (bib) fields.push({ path: "body.bibliography", message: bib });
  } else if (b.bibliography !== undefined) fields.push({ path: "body.bibliography", message: "documents have no bibliography" });
  const sum = summaryProblem(b.summary);
  if (sum) fields.push({ path: "body.summary", message: sum });
  return fields;
}
// prev: 수정이면 이전 최신 버전(요약·서지정보 생략 시 이어 받음), 생성이면 없음(null).
function newVersion(type, b, number, prev) {
  const v = { id: uuid(), number, title: b.title, content: b.content, createdAt: now(), summary: carry(b, "summary", prev) };
  if (type === "material")
    Object.assign(v, { sourceUrl: b.sourceUrl, collectedAt: b.collectedAt, contentKind: b.contentKind, bibliography: carry(b, "bibliography", prev) });
  return v;
}
function owned(id, owner, type) {
  const item = items.get(id);
  return item && item.owner === owner && (!type || item.type === type) ? item : null;
}
// #28 글 모의 API에 넘기는 문서 조회(본인 문서만)
const docView = (item) => ({
  id: item.id, title: latest(item).title, version: item.version, latestVersionId: latest(item).id, archived: item.archived, published: !!item.publication,
});
const postDocs = {
  get: (owner, id) => {
    const item = owned(id, owner, "document");
    return item ? docView(item) : null;
  },
  list: (owner) => [...items.values()].filter((i) => i.owner === owner && i.type === "document").sort(byUpdated).map(docView),
  // #31 W3 자료(본인 것만)와 문서→자료 활성 직접 관계(관계 ID 순)
  material: (owner, id) => {
    const item = owned(id, owner, "material");
    if (!item) return null;
    const v = latest(item);
    return { id: item.id, title: v.title, sourceUrl: v.sourceUrl, version: item.version, latestVersionId: v.id, archived: item.archived };
  },
  materials: (owner) => [...items.values()].filter((i) => i.owner === owner && i.type === "material").sort(byUpdated).map((i) => postDocs.material(owner, i.id)),
  docMaterials: (owner, docId) =>
    [...relations.values()]
      .filter((r) => r.owner === owner && !r.archived && r.source.id === docId && r.target.type === "material")
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r) => r.target.id),
};
const stale = (b, current) => !Number.isInteger(b.expectedVersion) || b.expectedVersion !== current;

// ---- 처리 ----

// ---- #22 서버 초안(api-contracts/issue22-writing-editor.md) ----

const conflict = (reason) => fail(409, "conflict", "The draft or document changed; compare before retrying", { details: { reason } });
// 소유자는 응답에 싣지 않고, 목록에는 본문을 싣지 않는다.
function writingView(row, withContent = true) {
  const out = { ...row };
  delete out.owner;
  if (!withContent) delete out.content;
  return out;
}
const draftView = writingView;
const activeDraftOf = (owner, documentId) =>
  [...drafts.values()].find((d) => d.owner === owner && d.documentId === documentId && d.state === "active");
function draftFields(b) {
  const fields = [];
  if (typeof b.title !== "string" || b.title.length > 300) fields.push({ path: "body.title", message: "string<=300" });
  if (typeof b.content !== "string" || b.content.length > 200000) fields.push({ path: "body.content", message: "string<=200000" });
  return fields;
}
const SAVED = ["title", "content", "summary", "sourceUrl", "contentKind", "bibliography"];
/** 새 내용 버전. #141: 최신 버전과 모두 같으면 만들지 않고 false(수집 시각은 같은 순간인지 본다). */
function saveVersion(item, b) {
  const prev = latest(item);
  const next = newVersion(item.type, b, item.versions.length + 1, prev);
  const same = SAVED.every((k) => JSON.stringify(prev[k]) === JSON.stringify(next[k])) && (item.type === "document" || Date.parse(prev.collectedAt) === Date.parse(next.collectedAt));
  if (same) return false;
  item.versions.push(next);
  item.version++;
  item.updatedAt = now();
  return true;
}

function handleWriting(owner, method, path, b) {
  let m;
  if (method === "POST" && path === "/research/document-drafts") {
    const fields = draftFields(b);
    if (fields.length) return fail(422, "validation_error", "Invalid request", { fields });
    let base = { documentId: null, baseDocumentVersion: null, baseVersionId: null };
    if (b.documentId !== undefined && b.documentId !== null) {
      const item = owned(b.documentId, owner, "document");
      if (!item) return fail(404, "not_found", "Not found");
      if (item.archived) return conflict("archived");
      if (activeDraftOf(owner, item.id)) return conflict("active_draft_exists");
      if (b.baseDocumentVersion !== item.version) return conflict("document_version");
      if (b.baseVersionId !== latest(item).id) return conflict("base_changed");
      base = { documentId: item.id, baseDocumentVersion: item.version, baseVersionId: latest(item).id };
    }
    const d = { id: uuid(), owner, ...base, revision: 1, title: b.title, content: b.content, updatedAt: now(), state: "active" };
    drafts.set(d.id, d);
    return ok(201, draftView(d));
  }
  if ((m = /^\/research\/document-drafts\/([^/]+)(\/commit)?$/.exec(path))) {
    const d = drafts.get(m[1]);
    if (!d || d.owner !== owner) return fail(404, "not_found", "Not found");
    if (d.state !== "active") return conflict("draft_closed");
    if (b.expectedDraftRevision !== d.revision) return conflict("draft_revision");
    const doc = d.documentId ? owned(d.documentId, owner, "document") : null;
    if (method === "DELETE" && !m[2]) {
      d.state = "discarded";
      d.revision++;
      d.updatedAt = now();
      return ok(200, draftView(d));
    }
    if (method === "PUT" && !m[2]) {
      const fields = draftFields(b);
      if (fields.length) return fail(422, "validation_error", "Invalid request", { fields });
      if (doc?.archived) return conflict("archived");
      d.title = b.title;
      d.content = b.content;
      d.revision++;
      d.updatedAt = now();
      return ok(200, draftView(d));
    }
    if (method === "POST" && m[2]) {
      const fields = validateItem("document", { title: d.title, content: d.content, summary: b.summary });
      if (fields.length) return fail(422, "validation_error", "Invalid request", { fields });
      let item;
      let versionCreated = true;
      if (doc) {
        if (doc.archived) return conflict("archived");
        if (b.expectedVersion !== doc.version) return conflict("document_version");
        const moved = doc.version !== d.baseDocumentVersion || latest(doc).id !== d.baseVersionId;
        if (moved ? b.resolvedBaseVersionId !== latest(doc).id : b.resolvedBaseVersionId !== undefined && b.resolvedBaseVersionId !== latest(doc).id)
          return conflict("base_changed");
        versionCreated = saveVersion(doc, { title: d.title, content: d.content, ...("summary" in b ? { summary: b.summary } : {}) });
        item = doc;
      } else {
        if (b.expectedVersion !== undefined || b.resolvedBaseVersionId !== undefined) return fail(422, "validation_error", "New drafts have no document base");
        const t = now();
        item = { id: uuid(), type: "document", owner, versions: [newVersion("document", { title: d.title, content: d.content, ...("summary" in b ? { summary: b.summary } : {}) }, 1)], version: 1, archived: false, createdAt: t, updatedAt: t, publication: null };
        items.set(item.id, item);
        Object.assign(d, { documentId: item.id, baseDocumentVersion: item.version, baseVersionId: latest(item).id });
      }
      d.state = "committed";
      d.revision++;
      d.updatedAt = now();
      return ok(200, { draft: draftView(d), document: detail(item), versionCreated });
    }
  }
  return null;
}

function handleMutation(owner, method, path, b, user) {
  const writing = handleWriting(owner, method, path, b);
  if (writing) return writing;
  const post = handlePostMutation(owner, method, path, b, user, postDocs) ?? (method === "DELETE" ? handleImageDelete(owner, path) : null);
  if (post) return post;
  let m;
  // 자료·문서 생성
  if (method === "POST" && (m = /^\/research\/(materials|documents)$/.exec(path))) {
    const type = m[1] === "materials" ? "material" : "document";
    const fields = validateItem(type, b);
    if (fields.length) return fail(422, "validation_error", "Invalid request", { fields });
    const t = now();
    const item = { id: uuid(), type, owner, versions: [newVersion(type, b, 1)], version: 1, archived: false, createdAt: t, updatedAt: t, publication: null };
    items.set(item.id, item);
    return ok(201, detail(item));
  }
  if ((m = /^\/research\/(materials|documents)\/([^/]+)$/.exec(path))) {
    const type = m[1] === "materials" ? "material" : "document";
    const item = owned(m[2], owner, type);
    if (!item) return fail(404, "not_found", "Not found");
    if (item.archived) return fail(409, "conflict", "Archived");
    if (stale(b, item.version)) return fail(409, "conflict", "Version conflict");
    if (method === "PATCH") {
      const fields = validateItem(type, b);
      if (fields.length) return fail(422, "validation_error", "Invalid request", { fields });
      const versionCreated = saveVersion(item, b);
      return ok(200, { ...detail(item), versionCreated });
    }
    if (method === "DELETE") {
      item.archived = true;
      item.version++;
      item.updatedAt = now();
      return ok(200, { id: item.id, archived: true, version: item.version });
    }
  }
  if (method === "POST" && path === "/research/relations") {
    const s = b.source && owned(b.source.id, owner, b.source.type);
    const t = b.target && owned(b.target.id, owner, b.target.type);
    if (!s || !t || s.archived || t.archived) return fail(404, "not_found", "Not found");
    if (s.id === t.id) return fail(422, "validation_error", "Self link", { fields: [{ path: "body.target", message: "self" }] });
    // #105: 고정 어휘, 방향은 kind가 정한다, 근거 문구 필수
    const kind = RELATION_KINDS.items.find((k) => k.key === b.kind);
    if (!kind) return invalidReason("relation_kind_unknown", "Unknown relation kind");
    if (b.directed !== undefined && b.directed !== kind.directed) return invalidReason("relation_direction_mismatch", "Direction does not match kind");
    if (s.type !== t.type && !(s.type === "document" && t.type === "material"))
      return fail(422, "validation_error", "Invalid pair", { fields: [{ path: "body.source", message: "document->material only" }] });
    if (s.type !== t.type && !kind.directed) return invalidReason("relation_direction_mismatch", "Document-material relations are directed");
    if (blank(b.description) || cp(b.description) > 4000) return invalidReason("relation_reason_required", "Reason required");
    const directed = kind.directed;
    // 방향 없는 관계는 id 순으로 저장한다.
    const [src, dst] = !directed && t.id < s.id ? [t, s] : [s, t];
    const ends = { source: { type: src.type, id: src.id }, target: { type: dst.type, id: dst.id } };
    const ev = checkEvidence(b.evidence ?? [], ends, owner);
    if (ev.error) return ev.error;
    const dup = [...relations.values()].find(
      (r) =>
        !r.archived &&
        r.owner === owner &&
        r.kind === b.kind &&
        r.directed === directed &&
        r.source.id === src.id &&
        r.target.id === dst.id
    );
    if (dup) return fail(409, "duplicate", "Duplicate relation");
    const at = now();
    const rel = {
      id: uuid(),
      owner,
      ...ends,
      kind: b.kind,
      description: b.description,
      directed,
      evidence: ev.evidence,
      version: 1,
      archived: false,
      createdAt: at,
      updatedAt: at,
    };
    relations.set(rel.id, rel);
    return ok(201, relationView(rel));
  }
  if ((m = /^\/research\/relations\/([^/]+)$/.exec(path))) {
    const rel = relations.get(m[1]);
    if (!rel || rel.owner !== owner || rel.archived) return fail(404, "not_found", "Not found");
    if (stale(b, rel.version)) return fail(409, "conflict", "Version conflict");
    let evidence = rel.evidence;
    if (method === "PATCH") {
      const kind = RELATION_KINDS.items.find((k) => k.key === b.kind);
      if (!kind) return invalidReason("relation_kind_unknown", "Unknown relation kind");
      if (kind.directed !== rel.directed) return invalidReason("relation_direction_mismatch", "Direction does not match kind");
      if (blank(b.description) || cp(b.description) > 4000) return invalidReason("relation_reason_required", "Reason required");
      if (b.evidence !== undefined) {
        const ev = checkEvidence(b.evidence, rel, owner, rel.evidence);
        if (ev.error) return ev.error;
        evidence = ev.evidence;
      }
    }
    rel.version++;
    rel.updatedAt = now();
    if (method === "PATCH") {
      rel.kind = b.kind;
      rel.description = b.description;
      rel.evidence = evidence;
      return ok(200, relationView(rel));
    }
    rel.archived = true;
    return ok(200, { id: rel.id, archived: true, version: rel.version });
  }
  if ((m = /^\/research\/documents\/([^/]+)\/publications?$/.exec(path))) {
    const doc = owned(m[1], owner, "document");
    if (!doc) return fail(404, "not_found", "Not found");
    if (researchMode.publish !== "allowed") return fail(503, "policy_pending", "Policy pending");
    if (stale(b, doc.version)) return fail(409, "conflict", "Version conflict");
    if (method === "POST" && doc.archived) return fail(409, "conflict", "Archived document cannot be published");
    if (method === "DELETE") {
      retiredReleases.add(doc.publication?.id);
      doc.publication = null;
      doc.version++;
      return ok(200, { id: doc.id, revoked: true, version: doc.version });
    }
    const v = doc.versions.find((x) => x.id === b.versionId);
    if (!v) return fail(404, "not_found", "Not found");
    const blocked = unresolvedItem(doc, v);
    if (blocked) return blocked;
    const pv = previewOf(doc, v);
    if (b.previewToken !== pv.previewToken) return fail(409, "conflict", "Preview is stale");
    if (!pv.publishable) return fail(422, "validation_error", "Archived reference", { fields: [{ path: "body.previewToken", message: "archived reference" }] });
    const mats = pv.materials.map((m) => ({
      id: m.id,
      versionId: m.versionId,
      snapshot: { id: m.id, versionId: m.versionId, number: m.number, title: m.title, sourceUrl: m.sourceUrl, collectedAt: m.collectedAt, contentKind: m.contentKind, content: m.content },
    }));
    // 이전 공개본은 기록만 남기고 더 이상 열람되지 않는다(최신만)
    if (doc.publication) retiredReleases.add(doc.publication.id);
    doc.publication = { id: uuid(), versionId: v.id, publishedAt: now(), materials: mats, authorLogin: user.login };
    doc.version++;
    return ok(201, snapshot(doc));
  }
  return fail(404, "not_found", "Not found");
}

const retiredReleases = new Set();

// #106 공개할 수 없는 첨부 참조가 있으면 422. item은 고칠 항목(문서 또는 연결된 자료).
function unresolvedItem(doc, v) {
  const linked = [...relations.values()].filter((r) => !r.archived && r.source.id === doc.id && r.target.type === "material").map((r) => items.get(r.target.id));
  const bad = [[doc, v], ...linked.map((m) => [m, latest(m)])].find(([, x]) => unresolved(x.title) || unresolved(x.content));
  return bad ? fail(422, "validation_error", "Unresolved attachment reference", { details: { reason: "attachment_reference_unresolved", item: { type: bad[0].type, id: bad[0].id } } }) : null;
}

// 공개 미리보기: 글→자료 직접 관계 전체(보관되지 않은 관계), 자료의 현재 버전. 간접 연결은 따라가지 않는다.
function previewOf(doc, v) {
  const byMaterial = new Map();
  for (const r of relations.values()) {
    if (r.archived || r.source.id !== doc.id || r.target.type !== "material") continue;
    const entry = byMaterial.get(r.target.id) ?? [];
    entry.push({ id: r.id, version: r.version });
    byMaterial.set(r.target.id, entry);
  }
  const materials = [...byMaterial.entries()].map(([id, rels]) => {
    const mat = items.get(id);
    const mv = latest(mat);
    return {
      id,
      versionId: mv.id,
      number: mv.number,
      title: mv.title,
      sourceUrl: mv.sourceUrl,
      collectedAt: mv.collectedAt,
      contentKind: mv.contentKind,
      content: publicText(mv.content),
      archived: mat.archived,
      relations: rels,
    };
  });
  const token = crypto
    .createHash("sha256")
    .update(JSON.stringify([doc.version, v.id, materials.map((m) => [m.id, m.versionId, m.archived, m.relations])]))
    .digest("hex");
  // 계약: 서버가 발급한 64자리 소문자 hex 문자열
  const previewToken = token;
  return {
    documentId: doc.id,
    versionId: v.id,
    title: v.title,
    content: publicText(v.content),
    expectedVersion: doc.version,
    previewToken,
    publishable: materials.every((m) => !m.archived),
    materials,
  };
}

function handleRead(owner, path, url) {
  let m;
  const post = handlePostRead(owner, path, url, postDocs) ?? handleImageRead(owner, path, url);
  if (post) return post;
  if (path === "/research/document-drafts") {
    const list = [...drafts.values()].filter((d) => d.owner === owner && d.state === "active").sort(byUpdated).map((d) => draftView(d, false));
    return ok(200, page(list, url));
  }
  if ((m = /^\/research\/document-drafts\/([^/]+)$/.exec(path))) {
    const d = drafts.get(m[1]);
    return d && d.owner === owner ? ok(200, draftView(d)) : fail(404, "not_found", "Not found");
  }
  if ((m = /^\/research\/documents\/([^/]+)\/draft$/.exec(path))) {
    const doc = owned(m[1], owner, "document");
    if (!doc) return fail(404, "not_found", "Not found");
    const d = activeDraftOf(owner, doc.id);
    return ok(200, { draft: d ? draftView(d) : null });
  }
  if ((m = /^\/research\/(materials|documents)$/.exec(path))) {
    const type = m[1] === "materials" ? "material" : "document";
    const archived = url.searchParams.get("archived") === "true";
    // #105 목록(index)에는 활성 관계 수(양 끝이 모두 보관되지 않은 관계)를 싣는다.
    const activeCount = (id) =>
      [...relations.values()].filter((r) => !r.archived && (r.source.id === id || r.target.id === id) && !items.get(r.source.id).archived && !items.get(r.target.id).archived).length;
    // #119 I2(issue119 §I2): q = 최신 제목(자료는 sourceUrl도) 대소문자 무시, sort = updated|created|title|domain(자료만), total.
    const q = url.searchParams.get("q")?.toLowerCase();
    const sort = url.searchParams.get("sort") ?? "updated";
    if (!["updated", "created", "title", "domain"].includes(sort) || (sort === "domain" && type !== "material"))
      return fail(422, "validation_error", "Invalid sort", { fields: [{ path: "query.sort", message: "invalid" }] });
    const host = (u) => {
      try {
        return new URL(u).host.toLowerCase();
      } catch {
        return null;
      }
    };
    const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const order = {
      updated: byUpdated,
      created: (a, b) => cmp(b.createdAt, a.createdAt),
      title: (a, b) => cmp(a.title, b.title) || cmp(a.id, b.id),
      domain: (a, b) => {
        const ha = host(a.sourceUrl), hb = host(b.sourceUrl);
        if (ha === null || hb === null) return ha === hb ? cmp(a.id, b.id) : ha === null ? 1 : -1;
        return cmp(ha, hb) || cmp(a.id, b.id);
      },
    }[sort];
    const list = [...items.values()]
      .filter((i) => i.owner === owner && i.type === type && i.archived === archived)
      .map((i) => ({ ...summary(i), relationCount: activeCount(i.id) }))
      .filter((i) => !q || i.title.toLowerCase().includes(q) || (type === "material" && (i.sourceUrl ?? "").toLowerCase().includes(q)))
      .sort(order);
    return ok(200, { ...page(list, url), total: list.length });
  }
  if ((m = /^\/research\/(materials|documents)\/([^/]+)(?:\/(versions|relations)(?:\/([^/]+))?)?$/.exec(path))) {
    const item = owned(m[2], owner, m[1] === "materials" ? "material" : "document");
    if (!item) return fail(404, "not_found", "Not found");
    if (!m[3]) return ok(200, detail(item));
    if (m[3] === "versions" && !m[4]) return ok(200, page([...item.versions].reverse().map((v) => versionView(item, v, false)), url));
    if (m[3] === "versions") {
      const v = item.versions.find((x) => x.id === m[4]);
      return v ? ok(200, versionView(item, v, true)) : fail(404, "not_found", "Not found");
    }
    if (m[3] === "relations" && !m[4]) {
      const list = [...relations.values()].filter((r) => r.owner === owner && !r.archived && (r.source.id === item.id || r.target.id === item.id));
      return ok(200, page(list.map((r) => relationView(r, item.id)), url));
    }
  }
  if ((m = /^\/research\/documents\/([^/]+)\/publication-preview$/.exec(path))) {
    const doc = owned(m[1], owner, "document");
    if (!doc) return fail(404, "not_found", "Not found");
    const vid = url.searchParams.get("versionId");
    const v = vid ? doc.versions.find((x) => x.id === vid) : latest(doc);
    return v ? (unresolvedItem(doc, v) ?? ok(200, previewOf(doc, v))) : fail(404, "not_found", "Not found");
  }
  return fail(404, "not_found", "Not found");
}

/** `/research/...`, `/public/...` 요청 처리. user는 현재 session 사용자(없으면 null). */
export async function handleResearch(req, res, path, url, session) {
  // #28 이미지 원본: 발행본에 쓰인 것은 누구나, 아니면 소유자만(DB 권한 검사 흉내). 없거나 권한이 없으면 404.
  const media = /^\/media\/post-images\/([^/]+)$/.exec(path);
  if (media) {
    if (req.method !== "GET") return send(res, 405, { error: { code: "method_not_allowed", message: "Method not allowed" } });
    const found = mediaBytes(session?.user.accountId ?? null, media[1]);
    if (!found) return send(res, 404, { error: { code: "not_found", message: "Not found" } });
    res.writeHead(200, {
      "Content-Type": found.type,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": found.isPublic ? "public, max-age=0, must-revalidate" : "no-store",
    });
    return res.end(found.bytes);
  }
  if (path.startsWith("/public/")) {
    if (req.method !== "GET") return send(res, 405, { error: { code: "method_not_allowed", message: "Method not allowed" } });
    const post = handlePublicPosts(path, url, postDocs);
    if (post) return send(res, post.status, post.body);
    // 실제 계약: 공개는 문서 보관과 독립적이다(보관해도 철회 전까지 공개 유지).
    const published = [...items.values()].filter((i) => i.type === "document" && i.publication);
    if (path === "/public/documents") {
      const list = published.map((d) => {
        const s = snapshot(d);
        return { id: s.id, documentId: d.id, title: s.title, publishedAt: s.publishedAt, author: s.author };
      });
      return send(res, 200, page(list, url));
    }
    const rel = /^\/public\/releases\/([^/]+)$/.exec(path);
    if (rel) {
      const d = published.find((x) => x.publication.id === rel[1] && !retiredReleases.has(rel[1]));
      return d ? send(res, 200, snapshot(d)) : send(res, 404, { error: { code: "not_found", message: "Not found" } });
    }
    const m = /^\/public\/documents\/([^/]+)$/.exec(path);
    const doc = m && published.find((d) => d.id === m[1]);
    return doc ? send(res, 200, snapshot(doc)) : send(res, 404, { error: { code: "not_found", message: "Not found" } });
  }

  // #105 관계 어휘: 인증 없음, 연구 플래그와 무관
  if (path === "/research/relation-kinds") {
    if (req.method !== "GET") return send(res, 405, { error: { code: "method_not_allowed", message: "Method not allowed" } });
    return send(res, 200, RELATION_KINDS);
  }
  if (path === "/research/health") {
    if (req.method !== "GET") return send(res, 405, { error: { code: "method_not_allowed", message: "Method not allowed" } });
    return send(res, 200, { status: "ok" });
  }
  if (!session) return send(res, 401, { error: { code: "unauthenticated", message: "Authentication required" } });
  if (researchMode.access !== "approved") {
    return send(res, 503, { error: { code: "policy_pending", message: "Policy pending" } });
  }
  // 확정 정책: 승인된 editor/admin만
  if (!session.user.isApproved || !["editor", "admin"].includes(session.user.role)) {
    return send(res, 403, { error: { code: "forbidden", message: "Research access is not permitted" } });
  }
  const owner = session.user.accountId;
  if (req.method === "GET") {
    const a = handleAttachmentRead(owner, path, url, (id) => owned(id, owner, "material"));
    if (a?.file) {
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": a.file.length,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      return res.end(a.file);
    }
    if (a) return send(res, a.status, a.body);
    const r = handleRead(owner, path, url);
    return send(res, r.status, r.body);
  }

  if (req.headers.origin !== `http://${req.headers.host}`) return send(res, 403, { error: { code: "origin_not_allowed", message: "Origin not allowed" } });
  if (researchMode.csrf === "reject" || req.headers["x-csrf-token"] !== session.csrf) return send(res, 403, { error: { code: "csrf_invalid", message: "Invalid CSRF token" } });
  // #31 W3 자료 찾기: 읽기 전용이라 Idempotency-Key를 요구하지 않는다(cookie+Origin/CSRF만).
  if (req.method === "POST" && path === "/research/post-material-options/resolve") {
    const r = resolvePostMaterials(owner, await readBody(req), postDocs);
    return send(res, r.status, r.body);
  }
  // #119 K3(issue119 §K3): 출처 URL 서지정보. 저장하지 않으며 Idempotency-Key 없이 session + Origin/CSRF만 쓴다.
  // 주소에 blocked/off가 있으면 각각 422 url_not_allowed·503 not_ready.
  if (req.method === "POST" && path === "/research/url-metadata") {
    const b = await readBody(req);
    if (!b || Object.keys(b).some((k) => k !== "url") || typeof b.url !== "string") return send(res, 422, { error: { code: "validation_error", message: "Invalid" } });
    if (b.url.includes("blocked")) return send(res, 422, { error: { code: "url_not_allowed", message: "This address cannot be fetched" } });
    if (b.url.includes("off")) return send(res, 503, { error: { code: "not_ready", message: "Switched off" } });
    return send(res, 200, {
      url: b.url,
      title: "모의 페이지 제목",
      siteName: "Example",
      bibliography: { type: "webpage", title: "모의 페이지 제목", "container-title": "Example", issued: { "date-parts": [[2026, 11, 18]] }, author: [{ family: "Kim", given: "Minji" }] },
    });
  }
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !UUID_RE.test(key)) {
    return send(res, 422, { error: { code: "validation_error", message: "Idempotency-Key required", fields: [{ path: "header.Idempotency-Key", message: "uuid" }] } });
  }
  if (req.method === "POST" && path === "/research/post-images") {
    // 원본 바이트(multipart 아님). 상한을 넘으면 더 읽지 않고 413.
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > IMAGE_LIMIT) break;
      chunks.push(c);
    }
    const bytes = Buffer.concat(chunks);
    const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const r = size > IMAGE_LIMIT ? { status: 413, body: { error: { code: "payload_too_large", message: "Image exceeds size limit" } } } : uploadImage(owner, type, bytes);
    const fp = `POST ${path} ${type} ${crypto.createHash("sha256").update(bytes).digest("hex")}`;
    const prev = idem.get(`${owner}:${key}`);
    if (prev) return prev.fp !== fp ? send(res, 409, { error: { code: "idempotency_conflict", message: "Idempotency conflict" } }) : send(res, prev.status, prev.body);
    idem.set(`${owner}:${key}`, { fp, status: r.status, body: r.body });
    return send(res, r.status, r.body);
  }
  // #106 자료 첨부 올리기: 원본 바이트. 429·503은 재생 대상으로 남기지 않는다(같은 key로 다시 보낸다).
  const upload = req.method === "POST" && /^\/research\/materials\/([^/]+)\/attachments$/.exec(path);
  if (upload) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size <= ATTACHMENT_LIMIT + 1) chunks.push(c);
    }
    const bytes = Buffer.concat(chunks);
    const fp = `POST ${path} ${req.headers["x-attachment-name"]} ${req.headers["x-attachment-source"] ?? ""} ${crypto.createHash("sha256").update(bytes).digest("hex")}`;
    const prev = idem.get(`${owner}:${key}`);
    if (prev) return prev.fp !== fp ? send(res, 409, { error: { code: "idempotency_conflict", message: "Idempotency conflict" } }) : send(res, prev.status, prev.body);
    const r = refuseUpload(owned(upload[1], owner, "material")) ?? uploadAttachment(owner, upload[1], req.headers, bytes);
    if (r.status === 201) idem.set(`${owner}:${key}`, { fp, status: r.status, body: r.body });
    if (r.status === 201 && dropsResponse()) {
      // 응답을 시작한 뒤에 끊는다. 아무것도 보내지 않고 끊으면 브라우저가 스스로 다시 보내 버린다.
      res.writeHead(201, { "Content-Type": "application/json", "Content-Length": 1000 });
      res.write("{");
      return setTimeout(() => res.destroy(), 100);
    }
    return send(res, r.status, r.body);
  }
  const body = await readBody(req);
  if (body === null || typeof body !== "object") return send(res, 422, { error: { code: "validation_error", message: "Invalid JSON" } });
  const fp = `${req.method} ${path} ${JSON.stringify(body)}`;
  const prev = idem.get(`${owner}:${key}`);
  if (prev) {
    if (prev.fp !== fp) return send(res, 409, { error: { code: "idempotency_conflict", message: "Idempotency conflict" } });
    return send(res, prev.status, prev.body);
  }
  // #36 본문 쓰기(초안 만들기·저장, 명시 저장)는 계약 revision 선언이 맞아야 한다. 같은 key의 성공 재생은 위에서 이미 끝났다.
  // 거절은 쓰기 전이라 재생 대상으로 남기지 않는다.
  const bodyWrite =
    (req.method === "POST" && path === "/research/post-drafts") ||
    (req.method === "PUT" && /^\/research\/post-drafts\/[^/]+$/.test(path)) ||
    (req.method === "POST" && /^\/research\/post-drafts\/[^/]+\/commit$/.test(path));
  if (bodyWrite && req.headers["x-post-contract-revision"] !== researchMode.postRevision) {
    postRevisionRejects.push(`${req.method} ${path}`);
    return send(res, 409, { error: { code: "post_contract_upgrade_required", message: "Reload with a compatible post editor before saving", details: { requiredRevision: researchMode.postRevision } } });
  }
  const r = handleAttachmentDelete(owner, req.method, path) ?? handleMutation(owner, req.method, path, body, session.user);
  // 일시적 정책/연결 실패는 재생 대상으로 저장하지 않는다.
  if (r.status !== 503) idem.set(`${owner}:${key}`, { fp, status: r.status, body: r.body });
  return send(res, r.status, r.body);
}

/** #36 revision 선언이 맞지 않아 거절한 본문 쓰기(시험 확인용). */
/** e2e 전용: #105 이전에 저장된 자유 텍스트 관계(kindKnown:false)를 흉내 낸다. 소유자는 source 항목의 소유자. */
export function seedLegacyRelation(sourceId, targetId, kind, directed) {
  const s = items.get(sourceId);
  const t = items.get(targetId);
  if (!s || !t) return null;
  const at = now();
  const rel = {
    id: uuid(), owner: s.owner, source: { type: s.type, id: s.id }, target: { type: t.type, id: t.id },
    kind, description: "", directed, evidence: [], version: 1, archived: false, createdAt: at, updatedAt: at,
  };
  relations.set(rel.id, rel);
  return rel.id;
}

export const postRevisionRejects = [];

export function researchCounts() {
  return {
    postRevisionRejects: postRevisionRejects.length,
    materials: [...items.values()].filter((i) => i.type === "material").length,
    documents: [...items.values()].filter((i) => i.type === "document").length,
    relations: [...relations.values()].filter((r) => !r.archived).length,
  };
}
