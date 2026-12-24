// #106 자료 첨부 모의 API(api-contracts/issue106-material-attachments-v1.md). 화면 검증용 메모리 구현이다.
// 저장소·PDF 검사·용량은 흉내만 낸다. 공개할 때의 참조 변환도 본문에 쓰는 표준 형태만 다룬다.
import crypto from "node:crypto";

export const ATTACHMENT_LIMIT = 20 * 1024 * 1024;
export const attachmentMode = {
  // "off": 기능 꺼짐(목록 enabled:false, 올리기·원본 409) / "missing": 첨부 API가 없는 이전 서버(조회 404)
  attachments: "on",
  // "down": 저장소 장애(올리기·원본 503) / "busy": 다음 올리기 한 번 429 / "drop": 다음 올리기 한 번은 저장한 뒤 응답 없이 끊음
  attachmentFault: "",
};

const attachments = new Map(); // id -> row
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const fail = (status, code, details) => ({ status, body: { error: { code, message: code, ...(details ? { details } : {}) } } });
const on = () => attachmentMode.attachments === "on";
const siblings = (row) => [...attachments.values()].filter((a) => a.materialId === row.materialId && a.fileName === row.fileName);

function view(row) {
  const live = siblings(row).filter((a) => !a.deleted);
  return {
    id: row.id, materialId: row.materialId, fileName: row.fileName, version: row.version,
    isLatest: !row.deleted && live.every((a) => a.version <= row.version),
    size: row.bytes.length, mimeType: "application/pdf", sha256: row.sha256, source: row.source, author: "human", createdAt: row.createdAt,
  };
}
const own = (id, owner) => {
  const row = attachments.get(id);
  return row && row.owner === owner ? row : null;
};

/** 조회. 파일이면 {file, name}, 이 모듈의 경로가 아니면 null. material(id)는 본인 자료(보관 포함) 또는 null. */
export function handleAttachmentRead(owner, path, url, material) {
  let m;
  if (attachmentMode.attachments === "missing" && /\/attachments(\/|$)/.test(path)) return fail(404, "not_found");
  if ((m = /^\/research\/materials\/([^/]+)\/attachments$/.exec(path))) {
    if (!material(m[1])) return fail(404, "not_found");
    const rows = [...attachments.values()].filter((a) => a.owner === owner && a.materialId === m[1] && !a.deleted);
    const newest = new Map();
    for (const a of rows) newest.set(a.fileName, Math.max(newest.get(a.fileName) ?? 0, a.seq));
    rows.sort((a, b) => newest.get(b.fileName) - newest.get(a.fileName) || b.version - a.version);
    return { status: 200, body: { enabled: on(), maxBytes: ATTACHMENT_LIMIT, items: rows.map(view) } };
  }
  if (path === "/research/attachments") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
    if (ids.length < 1 || ids.length > 50) return fail(422, "validation_error");
    const items = ids.map((id) => own(id, owner)).filter(Boolean);
    return { status: 200, body: { enabled: on(), items: items.map((a) => ({ id: a.id, materialId: a.materialId, fileName: a.fileName, version: a.version, deleted: a.deleted })) } };
  }
  if ((m = /^\/research\/attachments\/([^/]+)\/file$/.exec(path))) {
    const row = own(m[1], owner);
    if (!row || row.deleted) return fail(404, "not_found");
    if (!on()) return fail(409, "attachments_disabled");
    if (attachmentMode.attachmentFault === "down") return fail(503, "attachment_store_unavailable");
    return { file: row.bytes, name: row.fileName };
  }
  return null;
}

/** 올리기 전 거절(본문을 읽기 전). 거절할 것이 없으면 null. */
export function refuseUpload(material) {
  if (!material || material.archived) return fail(404, "not_found");
  if (!on()) return fail(409, "attachments_disabled");
  if (attachmentMode.attachmentFault === "down") return fail(503, "attachment_store_unavailable");
  if (attachmentMode.attachmentFault === "busy") {
    attachmentMode.attachmentFault = "";
    return fail(429, "attachment_busy", { retryAfterSeconds: 1 });
  }
  return null;
}

let seq = 0;
export function uploadAttachment(owner, materialId, headers, bytes) {
  const read = (name) => {
    try {
      return decodeURIComponent(headers[name] ?? "");
    } catch {
      return "";
    }
  };
  const fileName = read("x-attachment-name").normalize("NFC");
  const source = read("x-attachment-source") || null;
  if (headers["content-type"] !== "application/pdf") return fail(415, "unsupported_media_type");
  if (!/\.pdf$/i.test(fileName) || [...fileName].length > 200) return fail(422, "validation_error", { field: "fileName" });
  if (source && !/^(https?:\/\/|10\.\d{4,9}\/)/.test(source)) return fail(422, "validation_error", { field: "source" });
  if (bytes.length > ATTACHMENT_LIMIT) return fail(413, "payload_too_large");
  const text = bytes.toString("latin1");
  if (!/^%PDF-(1\.[0-7]|2\.0)[ \t]*[\r\n]/.test(text)) return fail(415, "unsupported_media_type", { reason: "pdf_header" });
  if (!/startxref\s+[1-9]\d*\s+%%EOF/.test(text)) return fail(415, "unsupported_media_type", { reason: "pdf_incomplete" });
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const same = [...attachments.values()].find((a) => a.owner === owner && a.materialId === materialId && !a.deleted && a.sha256 === sha256);
  if (same) return { status: 201, body: { ...view(same), created: false } };
  const row = { id: crypto.randomUUID(), owner, materialId, fileName, source, sha256, bytes, seq: ++seq, version: 1, createdAt: new Date().toISOString(), deleted: false };
  row.version = Math.max(0, ...siblings(row).map((a) => a.version)) + 1;
  attachments.set(row.id, row);
  return { status: 201, body: { ...view(row), created: true } };
}

/** 저장했지만 응답을 보내지 못하는 경우인지(한 번). */
export function dropsResponse() {
  if (attachmentMode.attachmentFault !== "drop") return false;
  attachmentMode.attachmentFault = "";
  return true;
}

export function handleAttachmentDelete(owner, method, path) {
  const m = /^\/research\/attachments\/([^/]+)$/.exec(path);
  if (!m || method !== "DELETE") return null;
  const row = own(m[1], owner);
  if (!row) return fail(404, "not_found");
  row.deleted = true;
  return { status: 200, body: { id: row.id, deleted: true } };
}

// ---- 관계 근거 ----

/** 근거의 첨부 확인. 문제 이름(details.reason 또는 "structural") 또는 null. saved: 그 관계에 저장된 근거. */
export function evidenceAttachmentProblem(a, itemId, owner, saved) {
  if (!a || typeof a !== "object" || Object.keys(a).sort().join() !== "id,page" || !Number.isInteger(a.page) || a.page < 1 || a.page > 5000) return "structural";
  const row = own(a.id, owner);
  if (!row || row.materialId !== itemId) return "evidence_attachment_mismatch";
  if (row.deleted && !saved.some((e) => e.attachment?.id === a.id)) return "evidence_attachment_deleted";
  return null;
}
export function evidenceAttachmentView(a) {
  const row = a && attachments.get(a.id);
  return row ? { id: row.id, page: a.page, fileName: row.fileName, version: row.version, deleted: row.deleted } : null;
}

// ---- 공개 ----

const REFERENCE = new RegExp(`\\[[^\\]]*\\]\\(attachment:${UUID}(?:#page=(\\d+))?\\)`, "g");
/** 공개되는 본문에서는 참조를 링크 글자까지 쪽 번호로 바꾼다. */
export const publicText = (text) => text.replace(REFERENCE, (_, page) => (page ? `p.${page}` : "첨부"));
/** 바꾼 뒤에도 첨부 주소가 남으면 풀지 못한 참조로 본다(실제 서버는 파서로 비교한다). */
export const unresolved = (text) => new RegExp(`attachment:${UUID}`).test(publicText(text));
