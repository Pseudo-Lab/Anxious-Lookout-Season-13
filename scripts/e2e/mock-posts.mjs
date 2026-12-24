// #28 글(post) 모의 API(api-contracts/issue28-posts.md, #31 issue31-write-ux.md). mock-research.mjs가 문서·자료 조회 함수를 넘겨 호출한다.
// 실제 backend를 대체하지 않으며 front가 쓰는 계약 경로와 409/422 갈래만 흉내 낸다.
// #32: 본문은 post-blocks 문서다(형식만 확인, 응답에 textProjection을 붙인다).
import crypto from "node:crypto";
import { fromMarkdown, imageIds, isDoc, projection, textNodes, visible } from "./mock-blocks.mjs";

const BASE = process.env.BASE_PATH ?? "";
const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const fail = (status, code, message, extra = {}) => ({ status, body: { error: { code, message, ...extra } } });
const ok = (status, body) => ({ status, body });
const notFound = () => fail(404, "not_found", "Not found");
const conflict = (reason) => fail(409, "conflict", "The post or draft changed; compare before retrying", { details: { reason } });

const posts = new Map(); // id -> { id, owner, legacy, version, archived, createdAt, updatedAt, authorLogin, authorName, versions[], publication, slug }
const drafts = new Map(); // id -> draft row(+owner)
const images = new Map(); // id -> { id, owner, ... }
const reservedSlugs = new Set();

function page(list, url) {
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 30)));
  const start = Number(url.searchParams.get("cursor") ?? 0);
  return { items: list.slice(start, start + limit), nextCursor: start + limit < list.length ? String(start + limit) : null };
}

// ---- 검증 ----

const REF_MAX = 50;
const idList = (v) => Array.isArray(v) && v.length <= REF_MAX && new Set(v).size === v.length && v.every((x) => typeof x === "string");
// #31 W1: 새 글 주소는 첫 commit 때 서버가 정한다.
const newSlug = () => `post-${uuid().replace(/-/g, "")}`;

/** 초안 PostText 형식 검사. strict=true면 commit 규칙(본문·제목 필수). slug·materialIds는 선택. */
function textFields(b, strict) {
  const f = [];
  const str = (k, max) => {
    if (typeof b[k] !== "string" || b[k].length > max) f.push({ path: `body.${k}`, message: `string<=${max}` });
  };
  str("title", 300);
  if (!isDoc(b.content)) f.push({ path: "body.content", message: "post-blocks document" });
  str("description", 1000);
  if (b.slug !== undefined && (typeof b.slug !== "string" || b.slug.length > 100)) f.push({ path: "body.slug", message: "string<=100" });
  if (b.materialIds !== undefined && b.materialIds !== null && !idList(b.materialIds)) f.push({ path: "body.materialIds", message: "unique uuids<=50" });
  if (b.materialSources !== undefined) f.push({ path: "body.materialSources", message: "output only" });
  if (!Array.isArray(b.tags) || b.tags.length > 20 || b.tags.some((t) => typeof t !== "string" || t.trim().length < 1 || t.trim().length > 50))
    f.push({ path: "body.tags", message: "<=20 tags, 1-50 chars" });
  if (b.coverImageId !== null && typeof b.coverImageId !== "string") f.push({ path: "body.coverImageId", message: "uuid|null" });
  if (!Array.isArray(b.documentIds) || b.documentIds.length > 50 || new Set(b.documentIds).size !== b.documentIds.length || b.documentIds.some((d) => typeof d !== "string"))
    f.push({ path: "body.documentIds", message: "unique uuids<=50" });
  if (strict && f.length === 0) {
    if (!b.title.trim()) f.push({ path: "body.title", message: "required" });
    if (!visible(b.content)) f.push({ path: "body.content", message: "required" });
  }
  return f;
}
const sorted = (x) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== "id").sort(([a], [b]) => (a < b ? -1 : 1)));
const stable = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? sorted(x) : x));
/** #141 사용자가 저장하는 항목이 모두 같은지. 블록 id와 서버가 정하는 값(주소·자료 출처)은 보지 않는다. */
const SAVED = ["title", "content", "description", "tags", "coverImageId", "documentIds", "materialIds"];
const sameSaved = (a, b) => SAVED.every((k) => stable(a[k]) === stable(b[k]));
const invalid = (fields) => fail(422, "validation_error", "Invalid request", { fields });

function text(b) {
  const tags = [];
  for (const t of b.tags) if (!tags.includes(t.trim())) tags.push(t.trim());
  return { title: b.title, content: b.content, description: b.description, tags, coverImageId: b.coverImageId, documentIds: [...b.documentIds] };
}

/**
 * #31 W3 자료 선택. 생략·null이면 선택 문서의 활성 직접 관계를 한 번 펼친다(문서 순서 → 관계 순서, 보관 자료 제외).
 * 명시 배열이면 그대로 최종 집합. 출처는 선택 문서의 현재 활성 관계로 계산해 함께 저장한다.
 */
function materialsOf(owner, documentIds, materialIds, docs) {
  let ids = materialIds;
  if (ids === undefined || ids === null) {
    ids = [];
    for (const d of documentIds)
      for (const mid of docs.docMaterials(owner, d)) if (!ids.includes(mid) && docs.material(owner, mid) && !docs.material(owner, mid).archived) ids.push(mid);
  }
  const materialSources = ids.map((mid) => ({ materialId: mid, documentIds: documentIds.filter((d) => docs.docMaterials(owner, d).includes(mid)) }));
  return { materialIds: [...ids], materialSources };
}
/** 초안 저장 때 자료 검증: 남의 것·없는 것 404, 보관 422, 50개 초과 422(잘라내지 않는다). */
function materialFailure(owner, ids, docs) {
  if (ids.some((id) => !docs.material(owner, id))) return notFound();
  const archived = ids.filter((id) => docs.material(owner, id).archived);
  if (archived.length) return invalid(archived.map((id) => ({ path: "body.materialIds", message: `archived material: ${id}` })));
  if (ids.length > REF_MAX) return invalid([{ path: "body.materialIds", message: "<=50" }]);
  return null;
}
/** 입력 → 저장할 내용(자료 선택 확정 포함). 실패면 { failure }. */
function textWith(owner, b, docs) {
  const sel = materialsOf(owner, b.documentIds, b.materialIds, docs);
  const failure = materialFailure(owner, sel.materialIds, docs);
  return failure ? { failure } : { value: { ...text(b), ...sel } };
}
/** 기존 글: 빈 값·생략은 저장된 주소, 다른 값은 422. */
const slugMismatch = (b, p) => typeof b.slug === "string" && b.slug !== "" && b.slug !== p.slug;

/** 본문의 구조적 이미지 참조(type=image의 imageId)와 표지. */
const contentImages = (content) => (isDoc(content) ? imageIds(content) : []);
const imageIdsOf = (t) => [...new Set([...(t.coverImageId ? [t.coverImageId] : []), ...contentImages(t.content)])];

/** commit/publish 재검증: 문서는 본인 활성, 표지·본문 이미지는 본인 이미지. */
function refsFields(owner, t, docs) {
  const f = [];
  for (const id of contentImages(t.content)) if (images.get(id)?.owner !== owner) f.push({ path: "body.content", message: `unknown image: ${id}` });
  for (const id of t.documentIds) {
    const d = docs.get(owner, id);
    if (!d || d.archived) f.push({ path: "body.documentIds", message: `not an active document: ${id}` });
  }
  if (t.coverImageId !== null && images.get(t.coverImageId)?.owner !== owner) f.push({ path: "body.coverImageId", message: "unknown image" });
  for (const id of t.materialIds ?? []) {
    const m = docs.material(owner, id);
    if (!m || m.archived) f.push({ path: "body.materialIds", message: `not an active material: ${id}` });
  }
  return f;
}

// ---- 표현 ----

const latest = (p) => p.versions.at(-1);
function versionView(p, v, withContent = true) {
  const out = { ...v, postId: p.id, textProjection: projection(v.content) };
  if (!withContent) delete out.content;
  return out;
}
function postView(p, withContent = true) {
  return {
    id: p.id,
    version: p.version,
    archived: p.archived,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    author: { login: p.authorLogin },
    latestVersion: versionView(p, latest(p), withContent),
    publication: p.publication && { id: p.publication.id, versionId: p.publication.versionId, publishedAt: p.publication.publishedAt, updatedAt: p.publication.updatedAt ?? p.publication.publishedAt, slug: p.slug, documents: authorDocuments(p) },
  };
}
function draftView(d, withContent = true) {
  const out = { ...d, textProjection: projection(d.content) };
  delete out.owner;
  if (!withContent) delete out.content;
  return out;
}
const imageUrl = (id) => `${BASE}/api/media/post-images/${id}`;

// #119 F4(issue119 §F4): 발행본의 바탕 문서는 지금 공개 중인 문서만 독자에게 보낸다(제목·ID 포함 항목 자체를 뺀다).
// 문서 공개 상태는 연구 모의 API가 가지므로 글 API를 부를 때 넘겨 준 조회기(docs)를 기억해 둔다.
let docLookup = null;
const remember = (docs) => {
  if (docs?.get) docLookup = docs;
};
const liveDoc = (owner, id) => (owner && docLookup ? docLookup.get(owner, id) : null);
const publicUrlOf = (id) => `${BASE}/public/document/?id=${id}`;
function readerDocuments(p) {
  return p.publication.documents.flatMap((d) => {
    const cur = liveDoc(p.owner, d.id);
    return cur?.published ? [{ id: d.id, title: cur.title, publicUrl: publicUrlOf(d.id) }] : [];
  });
}
function authorDocuments(p) {
  return p.publication.documents.map((d) => {
    const cur = liveDoc(p.owner, d.id);
    const pub = !!cur?.published;
    return { id: d.id, title: cur?.title ?? d.title, public: pub, publicUrl: pub ? publicUrlOf(d.id) : null };
  });
}

function paragraphText(blocks, out = []) {
  for (const b of blocks ?? []) {
    if (b.type === "paragraph") out.push((b.runs ?? []).map((r) => r.text).join(""));
    else if (b.type === "list") for (const it of b.items ?? []) paragraphText(it.blocks, out);
    else if (b.type === "quote") paragraphText(b.blocks, out);
    else if (b.type === "columns") for (const c of b.columns ?? []) paragraphText(c.blocks, out);
  }
  return out;
}
function excerptOf(content) {
  const flat = paragraphText(content?.blocks).join(" ").replace(/\s+/g, " ").trim();
  if ([...flat].length <= 200) return flat;
  let out = "";
  for (const s of flat.match(/[^.!?。…]+[.!?。…]+(\s|$)|[^.!?。…]+$/g) ?? []) {
    if ([...(out + s)].length > 200) break;
    out += s;
  }
  return out.trim() || [...flat].slice(0, 399).join("") + "…";
}

function publicView(p, withContent = true) {
  const pub = p.publication;
  const v = p.versions.find((x) => x.id === pub.versionId);
  const out = {
    id: pub.id,
    postId: p.id,
    versionId: v.id,
    slug: p.slug,
    title: v.title,
    description: v.description,
    content: v.content,
    textProjection: projection(v.content),
    // #119 C(issue119 §C): 문단만(소제목·코드·표 제외)에서 문장 단위로 뽑은 요약. 실제 규칙의 단순화(200자 안 문장들).
    excerpt: excerptOf(v.content),
    tags: v.tags,
    coverImageUrl: v.coverImageId ? imageUrl(v.coverImageId) : null,
    author: { login: pub.authorLogin, name: pub.authorName },
    publishedAt: pub.publishedAt,
    // #80: 이전 발행본(updatedAt 없음)은 publishedAt으로 채운다(backend public_value와 같다)
    updatedAt: pub.updatedAt ?? pub.publishedAt,
    documents: readerDocuments(p),
    materials: (pub.materials ?? []).map((m) => ({ ...m })),
  };
  if (!withContent) delete out.content;
  return out;
}

// ---- 기존 MDX 3개 이관(0006 seed 흉내: owner 없음, login null) ----

// updatedAt: #80 다시 발행한 이관 글(최초 발행일과 다른 날). 없으면 이전 발행본처럼 updatedAt을 저장하지 않는다.
function seed(slug, title, description, date, author, tags, markdown, updatedAt) {
  const id = uuid();
  // 0007 이관 흉내: 기존 Markdown을 블록으로 바꿔 둔다
  const content = fromMarkdown(markdown);
  const v = { id: uuid(), number: 1, title, content, description, slug, tags, coverImageId: null, documentIds: [], materialIds: [], materialSources: [], createdAt: `${date}T00:00:00Z` };
  posts.set(id, {
    id, owner: null, legacy: true, version: 1, archived: false, createdAt: v.createdAt, updatedAt: v.createdAt,
    authorLogin: null, authorName: author, versions: [v], slug,
    publication: { id: uuid(), versionId: v.id, publishedAt: v.createdAt, ...(updatedAt ? { updatedAt } : {}), authorLogin: null, authorName: author, documents: [], materials: [] },
  });
  reservedSlugs.add(slug);
}
seed("welcome-to-observatory", "Observatory에 오신 것을 환영합니다", "스터디 그룹의 관찰과 기록을 위한 공간, Observatory를 소개합니다.", "2026-03-19", "관리자", ["공지", "소개"],
  "## Observatory란?\n\nObservatory는 스터디 그룹 멤버들이 각자 관심 있는 글을 읽고 정리하는 공간입니다.\n\n함께 읽고, 정리하고, 공유합시다!\n",
  "2026-03-21T03:00:00Z");
seed("understanding-transformer-architecture", "Transformer 아키텍처 이해하기", "Attention Is All You Need 논문의 핵심 개념을 정리합니다.", "2026-03-18", "김스터디", ["AI", "논문리뷰", "딥러닝"],
  "## Self-Attention\n\n```python\nscores = q @ k.T / sqrt(d)\n```\n\n| 구성 | 역할 |\n|---|---|\n| Encoder | 입력 표현 |\n| Decoder | 출력 생성 |\n");
seed("docker-basics-for-developers", "개발자를 위한 Docker 기초", "Docker의 핵심 개념과 실무에서 자주 쓰는 명령어를 정리합니다.", "2026-03-17", "박개발", ["DevOps", "Docker", "인프라"],
  // #32: 0007 이관은 raw HTML·외부 이미지가 있으면 중단한다. 여기 글자는 HTML이 아니라 문단 텍스트다.
  "## 컨테이너란?\n\n`docker run --rm hello-world`\n\n<b>raw html</b>은 렌더하지 않습니다.\n");

// 발행본을 만든 시각(= updatedAt, 재발행하면 위로) 최신순. backend와 같다(#80).
const releasedAt = (p) => p.publication.updatedAt ?? p.publication.publishedAt;
const published = () =>
  [...posts.values()]
    .filter((p) => p.publication)
    .sort((a, b) => (releasedAt(a) < releasedAt(b) ? 1 : releasedAt(a) > releasedAt(b) ? -1 : 0));

/** GET /public/posts·/public/posts/{slug}·/public/post-tags. 해당 없으면 null. */
export function handlePublicPosts(path, url, docs) {
  remember(docs);
  if (path === "/public/posts") {
    const tag = url.searchParams.get("tag");
    const q = url.searchParams.get("q");
    const author = url.searchParams.get("author");
    let list = published().map((p) => publicView(p, false));
    if (tag !== null) list = list.filter((p) => p.tags.includes(tag));
    // #119 A7(issue119 §A7): 제목 또는 본문 텍스트, 대소문자 무시. author는 login 정확 일치. total은 cursor 무관.
    if (q) {
      const needle = q.toLowerCase();
      list = list.filter((p) => p.title.toLowerCase().includes(needle) || p.textProjection.toLowerCase().includes(needle));
    }
    if (author) list = list.filter((p) => p.author.login === author);
    return ok(200, { ...page(list, url), total: list.length });
  }
  if (path === "/public/post-tags") {
    const counts = new Map();
    for (const p of published()) for (const t of publicView(p, false).tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    const q = url.searchParams.get("q")?.toLowerCase();
    const list = [...counts]
      .filter(([tag]) => !q || tag.toLowerCase().includes(q))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([tag, count]) => ({ tag, count }));
    return ok(200, page(list, url));
  }
  if (path === "/public/post-authors") {
    const counts = new Map();
    for (const p of published()) if (p.publication.authorLogin) counts.set(p.publication.authorLogin, (counts.get(p.publication.authorLogin) ?? 0) + 1);
    return ok(200, { items: [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([login, count]) => ({ login, count })) });
  }
  // #119 F2(issue119 §F2): 이전·다음(최초 발행 순)과 같은 태그 글(최대 5, 최신순)
  const rel = /^\/public\/posts\/([^/]+)\/related$/.exec(path);
  if (rel) {
    const slug = decodeURIComponent(rel[1]);
    const all = published();
    const self = all.find((x) => x.slug === slug);
    if (!self) return notFound();
    const ref = (p) => {
      const v = publicView(p, false);
      return { slug: v.slug, title: v.title, publishedAt: v.publishedAt, tags: v.tags, author: v.author };
    };
    const byFirst = [...all].sort((a, b) => (a.publication.publishedAt < b.publication.publishedAt ? -1 : a.publication.publishedAt > b.publication.publishedAt ? 1 : 0));
    const i = byFirst.indexOf(self);
    const tags = new Set(publicView(self, false).tags);
    const sameTag = all.filter((p) => p !== self && publicView(p, false).tags.some((t) => tags.has(t))).slice(0, 5).map(ref);
    return ok(200, { previous: i > 0 ? ref(byFirst[i - 1]) : null, next: i < byFirst.length - 1 ? ref(byFirst[i + 1]) : null, sameTag });
  }
  const m = /^\/public\/posts\/([^/]+)$/.exec(path);
  if (m) {
    const slug = decodeURIComponent(m[1]);
    const p = published().find((x) => x.slug === slug);
    return p ? ok(200, publicView(p)) : notFound();
  }
  return null;
}

// ---- 소유자 ----

const ownedPost = (owner, id) => {
  const p = posts.get(id);
  return p && p.owner === owner ? p : null;
};
const activeDraftOf = (owner, postId) => [...drafts.values()].find((d) => d.owner === owner && d.postId === postId && d.state === "active");
const byUpdated = (a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);

function previewOf(owner, p, v, docs) {
  const documents = v.documentIds.map((id) => {
    const d = docs.get(owner, id);
    return { id, title: d?.title ?? "", publicUrl: d?.published ? publicUrlOf(id) : null };
  });
  const imgs = imageIdsOf(v).map((id) => ({ id, url: imageUrl(id) }));
  const mats = v.materialIds.map((id) => docs.material(owner, id));
  const materials = v.materialIds.map((id, i) => ({ id, title: mats[i]?.title ?? "", sourceUrl: mats[i]?.sourceUrl ?? "" }));
  const publishable = !p.archived && refsFields(owner, v, docs).length === 0;
  const state = JSON.stringify([p.version, v.id, documents, imgs, mats.map((m) => m && [m.id, m.latestVersionId, m.archived])]);
  const previewToken = crypto.createHash("sha256").update(state).digest("hex").slice(0, 32);
  const { id: versionId, title, content, description, slug, tags, coverImageId, documentIds, materialIds, materialSources } = v;
  return {
    postId: p.id, versionId, expectedVersion: p.version, previewToken, publishable,
    title, content, textProjection: projection(content), description, slug, tags, coverImageId, documentIds, materialIds, materialSources,
    author: { login: p.authorLogin }, documents, materials, images: imgs,
    currentPublication: p.publication ? publicView(p) : null,
  };
}

// ---- #137 댓글(api-contracts/issue137-post-comments-v1.md) ----
// 위치 판정은 계약 2절의 일부다: 당시 블록들의 글자가 그대로면 same, 남은 블록이 있으면 changed, 아니면 missing.
// 같은 글자가 다른 블록에 있어도 옮겨 가지 않는다. 문맥 비교로 same이 되는 경우는 흉내 내지 않고 changed/missing으로 둔다.

const comments = new Map(); // id -> { id, postId, version, state, body, createdAt, updatedAt, anchor, resolved, replies[] }
const reasonFail = (status, code, reason, extra = {}) => fail(status, code, "Comment rejected", { details: { reason, ...extra } });
const cp = (s) => [...s];

function quoteAt(list, start, end) {
  const a = list.findIndex((n) => n.id === start?.blockId);
  const b = list.findIndex((n) => n.id === end?.blockId);
  if (a < 0 || b < a) return null;
  if (!(start.offset >= 0 && start.offset < cp(list[a].text).length && end.offset > 0 && end.offset <= cp(list[b].text).length)) return null;
  if (a === b && start.offset >= end.offset) return null;
  return list
    .slice(a, b + 1)
    .map((n, i) => cp(n.text).slice(i === 0 ? start.offset : 0, a + i === b ? end.offset : undefined).join(""))
    .join("\n");
}
function positionOf(p, anchor) {
  const v = latest(p);
  const base = { versionId: v.id, versionNumber: v.number };
  const then = textNodes(p.versions.find((x) => x.id === anchor.versionId).content);
  const nowList = textNodes(v.content);
  const ids = then.slice(then.findIndex((n) => n.id === anchor.start.blockId), then.findIndex((n) => n.id === anchor.end.blockId) + 1).filter((n) => n.text).map((n) => n.id);
  const textIn = (list, id) => list.find((n) => n.id === id)?.text;
  if (quoteAt(nowList, anchor.start, anchor.end) === anchor.quote && ids.every((id) => textIn(then, id) === textIn(nowList, id)))
    return { state: "same", ...base, start: anchor.start, end: anchor.end, blockIds: ids };
  const left = ids.filter((id) => textIn(nowList, id) !== undefined);
  return { state: left.length ? "changed" : "missing", ...base, start: null, end: null, blockIds: left };
}
const commentView = (c) => ({ ...c, position: positionOf(posts.get(c.postId), c.anchor) });
const commentsOf = (p) => [...comments.values()].filter((c) => c.postId === p.id).map(commentView);
const badBody = (v) => {
  if (typeof v !== "string" || !v.trim()) return reasonFail(422, "validation_error", "body_blank");
  return cp(v.trim()).length > 2000 ? reasonFail(422, "content_limit_exceeded", "body_too_long", { limit: 2000 }) : null;
};
const bump = (c, change) => Object.assign(c, change, { version: c.version + 1, updatedAt: now() });

function handleCommentMutation(owner, method, path, b) {
  const m = /^\/research\/posts\/([^/]+)\/comments(?:\/([^/]+)(?:\/(resolve|reopen|replies)(?:\/([^/]+))?)?)?$/.exec(path);
  if (!m) return null;
  const p = ownedPost(owner, m[1]);
  if (!p) return notFound();
  if (p.archived) return reasonFail(409, "conflict", "archived");
  const [, , id, action, replyId] = m;
  const t = now();
  if (!id) {
    if (method !== "POST") return notFound();
    const v = p.versions.find((x) => x.id === b.versionId);
    if (!v) return notFound();
    const bad = badBody(b.body);
    if (bad) return bad;
    const quote = quoteAt(textNodes(v.content), b.start, b.end);
    if (quote === null) return reasonFail(422, "validation_error", "anchor_not_found");
    if (quote !== b.quote) return reasonFail(422, "validation_error", "quote_mismatch");
    if (!quote.trim()) return reasonFail(422, "validation_error", "quote_blank");
    if (cp(quote).length > 5000) return reasonFail(422, "content_limit_exceeded", "quote_too_long", { limit: 5000 });
    const anchor = { versionId: v.id, versionNumber: v.number, start: b.start, end: b.end, quote };
    const c = { id: uuid(), postId: p.id, version: 1, state: "open", body: b.body.trim(), createdAt: t, updatedAt: t, anchor, resolved: null, replies: [] };
    comments.set(c.id, c);
    return ok(201, commentView(c));
  }
  const c = comments.get(id);
  if (!c || c.postId !== p.id) return notFound();
  const stale = () => (b.expectedVersion === c.version ? null : reasonFail(409, "conflict", "comment_version", { current: commentView(c) }));
  if (action === "replies") {
    if (method === "POST" && !replyId) {
      const bad = badBody(b.body);
      if (bad) return bad;
      bump(c, { replies: [...c.replies, { id: uuid(), author: "human", body: b.body.trim(), createdAt: t, updatedAt: t }] });
      return ok(201, commentView(c));
    }
    const r = c.replies.find((x) => x.id === replyId);
    if (!r) return notFound();
    if (stale()) return stale();
    if (method === "DELETE") bump(c, { replies: c.replies.filter((x) => x !== r) });
    else {
      if (r.author === "agent") return reasonFail(422, "validation_error", "agent_reply_not_editable");
      const bad = badBody(b.body);
      if (bad) return bad;
      bump(c, { replies: c.replies.map((x) => (x === r ? { ...r, body: b.body.trim(), updatedAt: t } : x)) });
    }
    return ok(200, commentView(c));
  }
  if (stale()) return stale();
  if (action) {
    const next = action === "resolve" ? "resolved" : "open";
    if (c.state === next) return reasonFail(409, "conflict", "comment_state", { current: commentView(c) });
    bump(c, { state: next, resolved: next === "resolved" ? { at: t, by: "human", versionId: null, versionNumber: null } : null });
    return ok(200, commentView(c));
  }
  if (method === "DELETE") {
    comments.delete(c.id);
    return ok(200, { id: c.id, deleted: true });
  }
  const bad = badBody(b.body);
  if (bad) return bad;
  bump(c, { body: b.body.trim() });
  return ok(200, commentView(c));
}

/** 에이전트(PAT) 흉내: 답글을 달고, resolve면 최신 버전에서 반영했다고 해결한다. */
export function agentComment(id, reply, resolve) {
  const c = comments.get(id);
  if (!c) return null;
  const t = now();
  const v = latest(posts.get(c.postId));
  bump(c, {
    replies: reply ? [...c.replies, { id: uuid(), author: "agent", body: reply, createdAt: t, updatedAt: t }] : c.replies,
    ...(resolve ? { state: "resolved", resolved: { at: t, by: "agent", versionId: v.id, versionNumber: v.number } } : {}),
  });
  return commentView(c);
}

/** GET 소유자 경로. 해당 없으면 null. docs: { get(owner,id), list(owner) } */
export function handlePostRead(owner, path, url, docs) {
  remember(docs);
  let m;
  if ((m = /^\/research\/posts\/([^/]+)\/comments$/.exec(path))) {
    const p = ownedPost(owner, m[1]);
    return p ? ok(200, { latestVersion: { id: latest(p).id, number: latest(p).number }, items: commentsOf(p) }) : notFound();
  }
  if (path === "/research/posts") {
    const q = url.searchParams.get("q") ?? "";
    const list = [...posts.values()]
      .filter((p) => p.owner === owner && !p.archived && latest(p).title.includes(q))
      .sort(byUpdated)
      .map((p) => postView(p, false));
    return ok(200, page(list, url));
  }
  if (path === "/research/post-drafts") {
    const list = [...drafts.values()].filter((d) => d.owner === owner && d.state === "active").sort(byUpdated).map((d) => draftView(d, false));
    return ok(200, page(list, url));
  }
  if (path === "/research/post-document-options") {
    const q = url.searchParams.get("q") ?? "";
    const list = docs
      .list(owner)
      .filter((d) => !d.archived && d.title.includes(q))
      .map((d) => ({ id: d.id, title: d.title, version: d.version, latestVersionId: d.latestVersionId }));
    return ok(200, page(list, url));
  }
  if (path === "/research/post-material-options") {
    const q = url.searchParams.get("q") ?? "";
    const list = docs
      .materials(owner)
      .filter((x) => !x.archived && x.title.includes(q))
      .map(({ id, title, sourceUrl, version, latestVersionId }) => ({ id, title, sourceUrl, version, latestVersionId }));
    return ok(200, page(list, url));
  }
  if ((m = /^\/research\/post-drafts\/([^/]+)$/.exec(path))) {
    const d = drafts.get(m[1]);
    return d && d.owner === owner ? ok(200, draftView(d)) : notFound();
  }
  if ((m = /^\/research\/posts\/([^/]+)(\/draft|\/versions|\/versions\/([^/]+)|\/publication-preview)?$/.exec(path))) {
    const p = ownedPost(owner, m[1]);
    if (!p) return notFound();
    if (!m[2]) return ok(200, postView(p));
    if (m[2] === "/draft") {
      const d = activeDraftOf(owner, p.id);
      return ok(200, { draft: d ? draftView(d) : null });
    }
    if (m[2] === "/versions") return ok(200, page([...p.versions].reverse().map((v) => versionView(p, v, false)), url));
    if (m[2] === "/publication-preview") {
      const vid = url.searchParams.get("versionId");
      const v = vid ? p.versions.find((x) => x.id === vid) : latest(p);
      return v ? ok(200, previewOf(owner, p, v, docs)) : notFound();
    }
    const v = p.versions.find((x) => x.id === m[3]);
    return v ? ok(200, versionView(p, v)) : notFound();
  }
  return null;
}

/** 변경 경로. 해당 없으면 null. user: 현재 계정(login). */
export function handlePostMutation(owner, method, path, b, user, docs) {
  remember(docs);
  const comment = handleCommentMutation(owner, method, path, b);
  if (comment) return comment;
  let m;
  if (method === "POST" && path === "/research/post-drafts") {
    const fields = textFields(b, false);
    if (fields.length) return invalid(fields);
    let base = { postId: null, basePostVersion: null, baseVersionId: null };
    if (b.postId !== undefined && b.postId !== null) {
      const p = ownedPost(owner, b.postId);
      if (!p) return notFound();
      if (p.archived) return conflict("archived");
      if (activeDraftOf(owner, p.id)) return conflict("active_draft_exists");
      if (b.basePostVersion !== p.version) return conflict("post_version");
      if (b.baseVersionId !== latest(p).id) return conflict("base_changed");
      if (slugMismatch(b, p)) return invalid([{ path: "body.slug", message: "slug is fixed" }]);
      base = { postId: p.id, basePostVersion: p.version, baseVersionId: latest(p).id };
    }
    const tw = textWith(owner, b, docs);
    if (tw.failure) return tw.failure;
    const t = now();
    const slug = base.postId ? posts.get(base.postId).slug : "";
    const d = { id: uuid(), owner, ...base, revision: 1, ...tw.value, slug, state: "active", createdAt: t, updatedAt: t };
    drafts.set(d.id, d);
    return ok(201, draftView(d));
  }
  if ((m = /^\/research\/post-drafts\/([^/]+)(\/commit)?$/.exec(path))) {
    const d = drafts.get(m[1]);
    if (!d || d.owner !== owner) return notFound();
    if (d.state !== "active") return conflict("draft_closed");
    if (b.expectedDraftRevision !== d.revision) return conflict("draft_revision");
    const p = d.postId ? ownedPost(owner, d.postId) : null;
    if (method === "DELETE" && !m[2]) {
      Object.assign(d, { state: "discarded", revision: d.revision + 1, updatedAt: now() });
      return ok(200, draftView(d));
    }
    if (method === "PUT" && !m[2]) {
      const fields = textFields(b, false);
      if (fields.length) return invalid(fields);
      if (p && slugMismatch(b, p)) return invalid([{ path: "body.slug", message: "slug is fixed" }]);
      const tw = textWith(owner, b, docs);
      if (tw.failure) return tw.failure;
      Object.assign(d, tw.value, { revision: d.revision + 1, updatedAt: now() });
      return ok(200, draftView(d));
    }
    if (method === "POST" && m[2]) {
      const fields = textFields({ ...d, materialSources: undefined }, true);
      if (fields.length) return invalid(fields);
      const refs = refsFields(owner, d, docs);
      if (refs.length) return invalid(refs);
      const t = now();
      let post = p;
      if (post) {
        if (post.archived) return conflict("archived");
        if (b.expectedVersion !== post.version) return conflict("post_version");
        const moved = post.version !== d.basePostVersion || latest(post).id !== d.baseVersionId;
        if (moved ? b.resolvedBaseVersionId !== latest(post).id : b.resolvedBaseVersionId !== undefined && b.resolvedBaseVersionId !== latest(post).id)
          return conflict("base_changed");
      } else {
        if (b.expectedVersion !== undefined || b.resolvedBaseVersionId !== undefined) return invalid([{ path: "body", message: "new drafts have no post base" }]);
        let slug = newSlug();
        while (reservedSlugs.has(slug)) slug = newSlug();
        post = { id: uuid(), owner, legacy: false, version: 0, archived: false, createdAt: t, updatedAt: t, authorLogin: user.login, authorName: user.login, versions: [], publication: null, slug };
        posts.set(post.id, post);
        reservedSlugs.add(slug);
      }
      const { title, content, description, tags, coverImageId, documentIds } = d;
      const sel = materialsOf(owner, documentIds, d.materialIds, docs);
      const next = { title, content, description, slug: post.slug, tags, coverImageId, documentIds: [...documentIds], ...sel };
      // #141 최신 버전과 같으면 초안만 닫는다
      const versionCreated = !p || !sameSaved(latest(post), next);
      if (versionCreated) {
        post.versions.push({ id: uuid(), number: post.versions.length + 1, ...next, createdAt: t });
        post.version++;
        post.updatedAt = t;
      }
      Object.assign(d, { postId: post.id, state: "committed", revision: d.revision + 1, updatedAt: t });
      return ok(200, { draft: draftView(d), post: postView(post), versionCreated });
    }
  }
  if ((m = /^\/research\/posts\/([^/]+)(\/publications|\/publication)?$/.exec(path))) {
    const p = ownedPost(owner, m[1]);
    if (!p) return notFound();
    if (b.expectedVersion !== p.version) return conflict("post_version");
    if (method === "DELETE" && !m[2]) {
      Object.assign(p, { archived: true, publication: null, version: p.version + 1, updatedAt: now() });
      return ok(200, postView(p, false));
    }
    if (method === "DELETE" && m[2] === "/publication") {
      Object.assign(p, { publication: null, version: p.version + 1, updatedAt: now() });
      return ok(200, { id: p.id, version: p.version, publication: null });
    }
    if (method === "POST" && m[2] === "/publications") {
      if (p.archived) return conflict("archived");
      const v = p.versions.find((x) => x.id === b.versionId);
      if (!v) return notFound();
      const preview = previewOf(owner, p, v, docs);
      if (b.previewToken !== preview.previewToken) return conflict("preview_changed");
      if (!preview.publishable) return invalid(refsFields(owner, v, docs));
      const t = now();
      // #80 B1: 공개 중인 발행본 위에 다시 발행하면 최초 발행일을 이어받는다(발행 취소 뒤 발행은 새로)
      p.publication = { id: uuid(), versionId: v.id, publishedAt: p.publication?.publishedAt ?? t, updatedAt: t, authorLogin: p.authorLogin, authorName: p.authorName, documents: preview.documents, materials: preview.materials };
      Object.assign(p, { version: p.version + 1, updatedAt: t });
      return ok(201, publicView(p));
    }
  }
  return null;
}

/** POST /research/post-material-options/resolve: 연결 문서가 가리키는 자료(직접 관계만, 보관 자료는 excluded). 읽기 전용. */
export function resolvePostMaterials(owner, b, docs) {
  if (!b || !idList(b.documentIds)) return invalid([{ path: "body.documentIds", message: "unique uuids<=50" }]);
  for (const id of b.documentIds) {
    const d = docs.get(owner, id);
    if (!d || d.archived) return notFound();
  }
  const items = [];
  const excludedArchivedIds = [];
  for (const docId of b.documentIds)
    for (const mid of docs.docMaterials(owner, docId)) {
      const m = docs.material(owner, mid);
      if (!m) continue;
      if (m.archived) {
        if (!excludedArchivedIds.includes(mid)) excludedArchivedIds.push(mid);
        continue;
      }
      let item = items.find((x) => x.id === mid);
      if (!item) items.push((item = { id: m.id, title: m.title, sourceUrl: m.sourceUrl, version: m.version, latestVersionId: m.latestVersionId, documentIds: [] }));
      if (!item.documentIds.includes(docId)) item.documentIds.push(docId);
    }
  if (items.length > REF_MAX) return invalid([{ path: "body.documentIds", message: "materials<=50" }]);
  return ok(200, { items, excludedArchivedIds });
}

// ---- 이미지(D2) ----

// 1×1 투명 PNG(모의 원본). 실제 서버는 형식 검사·재인코딩한다.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const IMAGE_LIMIT = 5 * 1024 * 1024;

/** POST /research/post-images(원본 바이트). 형식·크기는 호출 측이 읽은 bytes로 판단한다. */
export function uploadImage(owner, type, bytes) {
  if (!IMAGE_TYPES.includes(type)) return fail(415, "unsupported_media_type", "Unsupported image type");
  if (bytes.length > IMAGE_LIMIT) return fail(413, "payload_too_large", "Image exceeds size limit");
  if (bytes.length === 0) return fail(422, "validation_error", "Image could not be decoded");
  // #141 같은 사용자가 이미 올린 이미지면 그것을 돌려준다
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const same = [...images.values()].find((i) => i.owner === owner && i.mimeType === type && i.sha256 === sha256);
  if (same) return ok(201, imageView(same));
  const row = { id: uuid(), owner, sha256, mimeType: type, size: bytes.length, width: 1, height: 1, createdAt: now() };
  images.set(row.id, row);
  return ok(201, imageView(row));
}
const imageView = (r) => ({ id: r.id, url: imageUrl(r.id), mimeType: r.mimeType, size: r.size, width: r.width, height: r.height, createdAt: r.createdAt });
const imageInUse = (id) =>
  [...posts.values()].some((p) => p.versions.some((v) => imageIdsOf(v).includes(id))) ||
  [...drafts.values()].some((d) => imageIdsOf(d).includes(id));

/** #36 D-36-2: 이미지를 쓰는 곳의 종류(순서 고정, 중복 없음). 삭제 409와 같은 참조 집합(본문+표지). */
function imageUsage(id) {
  const out = [];
  if ([...drafts.values()].some((d) => imageIdsOf(d).includes(id))) out.push("draft");
  if ([...posts.values()].some((p) => p.versions.some((v) => imageIdsOf(v).includes(id)))) out.push("version");
  if ([...posts.values()].some((p) => p.publication && p.versions.some((v) => v.id === p.publication.versionId && imageIdsOf(v).includes(id)))) out.push("publication");
  return out;
}

export function handleImageRead(owner, path, url) {
  if (path !== "/research/post-images") return null;
  const list = [...images.values()]
    .filter((i) => i.owner === owner)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .map((i) => ({ ...imageView(i), usage: imageUsage(i.id) }));
  return ok(200, page(list, url));
}
export function handleImageDelete(owner, path) {
  const m = /^\/research\/post-images\/([^/]+)$/.exec(path);
  if (!m) return null;
  const img = images.get(m[1]);
  if (!img || img.owner !== owner) return notFound();
  if (imageInUse(img.id)) return conflict("image_in_use");
  images.delete(img.id);
  return ok(200, { id: img.id, deleted: true });
}
/** GET /media/post-images/{id}: 현재 발행본(본문·표지)에 쓰이면 누구나, 아니면 소유자만. 없으면 null(404). */
export function mediaBytes(owner, id) {
  const img = images.get(id);
  if (!img) return null;
  const isPublic = published().some((p) => imageIdsOf(p.versions.find((v) => v.id === p.publication.versionId)).includes(id));
  if (!isPublic && img.owner !== owner) return null;
  return { type: img.mimeType, bytes: PNG, isPublic };
}

export const postCounts = () => ({ posts: posts.size, postDrafts: drafts.size, published: published().length });
