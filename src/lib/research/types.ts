// api-contracts/m3-research-data.md 기준 응답 형태.

export type ItemType = "material" | "document";
export type ContentKind = "full" | "excerpt" | "summary";

export const CONTENT_KINDS: readonly ContentKind[] = ["full", "excerpt", "summary"];

export const CONTENT_KIND_LABELS: Record<ContentKind, string> = {
  full: "전체",
  excerpt: "발췌",
  summary: "요약",
};

export const ITEM_TYPE_LABELS: Record<ItemType, string> = {
  material: "자료",
  document: "문서",
};

export interface VersionRef {
  id: string;
  number: number;
  createdAt: string;
}

export interface Publication {
  id: string;
  state: "published";
  versionId: string;
  publishedAt: string;
  // 자료 item ID
  materialIds: string[];
  // 공개에 고정된 자료 버전(선택 편집용)
  materials: { id: string; versionId: string }[];
}

interface ItemBase {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  // 낙관적 동시성 revision(보관·공개 상태 변경 포함). 내용 버전 번호는 latestVersion.number.
  version: number;
  latestVersion: VersionRef;
  archived: boolean;
}

// #105 서지정보(CSL-JSON 부분집합, api-contracts/issue105-research-wiki-v1.md 4.1). 키는 CSL 변수 이름 그대로다.
// URL·접근일은 서지정보에 두지 않는다(자료의 sourceUrl·collectedAt이 기준값).
export type CslName = { family: string; given?: string } | { literal: string };
export interface CslDate {
  "date-parts": number[][];
}
export interface Bibliography {
  // 계약의 CslType 중 하나. 새 값이 생길 수 있어 문자열로 받고 모르는 값은 그대로 표시한다.
  type: string;
  title?: string;
  author?: CslName[];
  issued?: CslDate;
  "container-title"?: string;
  publisher?: string;
  volume?: string;
  issue?: string;
  page?: string;
  number?: string;
  DOI?: string;
  ISBN?: string;
  ISSN?: string;
}

export interface MaterialSummary extends ItemBase {
  type: "material";
  sourceUrl: string;
  collectedAt: string;
  contentKind: ContentKind;
  // #105 한 줄 요약·서지정보(최신 버전 값). 없으면 null.
  summary: string | null;
  bibliography: Bibliography | null;
  // #105 목록에만 있음: 활성 관계 수
  relationCount?: number;
}

export interface Material extends MaterialSummary {
  content: string;
}

export interface DocumentSummary extends ItemBase {
  type: "document";
  publication: Publication | null;
  // #105 한 줄 요약(최신 버전 값). 없으면 null.
  summary: string | null;
  // #105 목록에만 있음: 활성 관계 수
  relationCount?: number;
}

export interface ResearchDocument extends DocumentSummary {
  content: string;
}

export interface VersionSummary {
  id: string;
  itemId: string;
  number: number;
  title: string;
  createdAt: string;
  // 자료 스냅샷에만 있음
  sourceUrl?: string;
  collectedAt?: string;
  contentKind?: ContentKind;
  // #105 그 버전의 한 줄 요약(없으면 null)·서지정보(자료 버전만)
  summary: string | null;
  bibliography?: Bibliography | null;
}

export interface Version extends VersionSummary {
  content: string;
}

// #22 서버 초안(api-contracts/issue22-writing-editor.md). 버전이 아니며 명시 저장(commit)만 버전을 만든다.
export type DraftState = "active" | "committed" | "discarded";
export interface Draft {
  id: string;
  // 아직 만들지 않은 새 문서 초안이면 null
  documentId: string | null;
  revision: number;
  baseDocumentVersion: number | null;
  baseVersionId: string | null;
  title: string;
  // 목록 응답에는 없다
  content?: string;
  updatedAt: string;
  state: DraftState;
}

export interface Endpoint {
  type: ItemType;
  id: string;
  title: string;
}

export type RelationDirection = "outgoing" | "incoming" | "bidirectional";

// #105 관계 근거 위치. itemId는 그 관계의 source 또는 target이다.
export interface Evidence {
  itemId: string;
  versionId: string;
  // 표시용 버전 번호
  versionNumber: number;
  locator: string | null;
  quote: string | null;
  // #106 그 자료의 첨부와 쪽. 이 필드가 없던 응답은 null로 읽는다.
  attachment: EvidenceAttachment | null;
}

// ---- #106 자료 첨부(api-contracts/issue106-material-attachments-v1.md) ----

/** 첨부 하나 = 올린 파일 하나 = 버전 하나. 같은 자료에서 이름이 같으면 버전이 올라간다. */
export interface Attachment {
  id: string;
  materialId: string;
  fileName: string;
  version: number;
  isLatest: boolean;
  size: number;
  // http/https 주소 또는 DOI
  source: string | null;
  author: "human" | "agent";
  createdAt: string;
}

export interface AttachmentList {
  // false면 올리기·내려받기를 할 수 없다(기능 꺼짐)
  enabled: boolean;
  maxBytes: number;
  items: Attachment[];
}

/** 본문 참조가 가리키는 첨부의 지금 상태. 삭제한 첨부도 온다. */
export interface AttachmentState {
  id: string;
  materialId: string;
  fileName: string;
  version: number;
  deleted: boolean;
}

export interface EvidenceAttachment {
  id: string;
  // PDF의 몇 번째 장인지(첫 장이 1)
  page: number;
  fileName: string;
  version: number;
  deleted: boolean;
}

export interface Relation {
  id: string;
  source: Endpoint;
  target: Endpoint;
  // 저장된 원래 문자열. 기존 자유 텍스트도 그대로 온다.
  kind: string;
  // #105 kind가 어휘 key이면 true. false면 기존 자유 텍스트(‘기타’)다.
  kindKnown: boolean;
  // 근거 문구
  description: string;
  directed: boolean;
  // #105 근거 위치 목록(저장 순서)
  evidence: Evidence[];
  version: number;
  createdAt: string;
  updatedAt: string;
  // 대상별 관계 목록에서만 있음(이 항목 기준 방향)
  direction?: RelationDirection;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  // #119 A7·I3·L1: 같은 조건의 전체 건수(cursor 무관). 이전 API·건수를 주지 않는 목록에는 없다.
  total?: number;
}

export interface PublishedMaterial {
  id: string;
  versionId: string;
  // 공개에 고정된 자료 내용 버전 번호
  number?: number;
  title: string;
  sourceUrl: string;
  collectedAt: string;
  contentKind: ContentKind;
  // 확정 정책: 공개 자료는 저장 내용과 출처를 항상 포함한다.
  content: string;
}

/** 공개 전 미리보기: 지금 공개하면 함께 노출될 직접 연결 자료(서버 도출). */
export interface PreviewMaterial {
  id: string;
  versionId: string;
  number: number;
  title: string;
  sourceUrl: string;
  collectedAt: string;
  contentKind: ContentKind;
  content: string;
  // 보관된 자료는 미리보기에 보이지만 관계를 해제하기 전까지 공개를 막는다.
  archived: boolean;
  relations: { id: string; version: number }[];
}

export interface PublicationPreview {
  documentId: string;
  versionId: string;
  title: string;
  content: string;
  expectedVersion: number;
  previewToken: string;
  publishable: boolean;
  materials: PreviewMaterial[];
}

export interface PublicSnapshot {
  id: string;
  documentId: string;
  versionId: string;
  title: string;
  content: string;
  publishedAt: string;
  materials: PublishedMaterial[];
  author: { login: string };
}

export interface PublicDocumentSummary {
  id: string;
  documentId: string;
  title: string;
  publishedAt: string;
  author: { login: string };
}

export interface ArchiveResult {
  id: string;
  archived: true;
  version: number;
}

// 계약의 길이 제한
export const LIMITS = {
  title: 300,
  content: 200_000,
  description: 4_000,
  kind: 80,
  // #105 (모두 Unicode code point 기준)
  summary: 300,
  evidence: 20,
  locator: 100,
  quote: 500,
  // #106
  attachmentName: 200,
  attachmentPage: 5_000,
  // 참조 상태를 한 번에 묻는 수
  attachmentIds: 50,
  // 퍼센트 인코딩한 길이
  attachmentSource: 4_096,
} as const;

// 관리자 화면: 계정 승인·역할
export interface AdminAccount {
  accountId: string;
  githubId: string;
  login: string;
  role: "admin" | "editor" | "commenter";
  isApproved: boolean;
  createdAt: string;
  updatedAt: string;
  // 동시 변경 감지 값(updatedAt의 정확한 문자열). 그대로 expectedVersion으로 보낸다.
  version: string;
}
