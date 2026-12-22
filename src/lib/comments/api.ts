import { apiUrl, fetchJson, type FetchFailure } from "@/lib/api/client";
import { postErrorMessage } from "@/lib/posts/errors";
import { mutate, type MutationContext } from "@/lib/research/api";
import { own } from "@/lib/research/own";
import type { AnchorRange, Point } from "./anchor";
import { COMMENT_LIMITS, type CommentReply, type PostComment, type PostCommentList } from "./types";

// #137 댓글 API(api-contracts/issue137-post-comments-v1.md 4절). 형식이 계약과 다르면 invalid로 처리한다.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isId = (v: unknown): v is string => isStr(v) && v !== "";
const isInt = (v: unknown): v is number => Number.isInteger(v);
const isAuthor = (v: unknown): v is "human" | "agent" => v === "human" || v === "agent";
const enc = encodeURIComponent;

const parsePoint = (v: unknown): Point | null => (isObj(v) && isId(v.blockId) && isInt(v.offset) ? { blockId: v.blockId, offset: v.offset } : null);

function parseReply(v: unknown): CommentReply | null {
  if (!isObj(v) || !isId(v.id) || !isAuthor(v.author) || !isStr(v.body) || !isStr(v.createdAt) || !isStr(v.updatedAt)) return null;
  return { id: v.id, author: v.author, body: v.body, createdAt: v.createdAt, updatedAt: v.updatedAt };
}

function parseAnchor(v: unknown): PostComment["anchor"] | null {
  if (!isObj(v) || !isId(v.versionId) || !isInt(v.versionNumber) || !isStr(v.quote)) return null;
  const start = parsePoint(v.start);
  const end = parsePoint(v.end);
  return start && end && { versionId: v.versionId, versionNumber: v.versionNumber, start, end, quote: v.quote };
}

function parsePosition(v: unknown): PostComment["position"] | null {
  if (!isObj(v) || !isId(v.versionId) || !isInt(v.versionNumber) || !Array.isArray(v.blockIds) || !v.blockIds.every(isId)) return null;
  const base = { versionId: v.versionId, versionNumber: v.versionNumber, blockIds: v.blockIds as string[] };
  if (v.state === "same") {
    const start = parsePoint(v.start);
    const end = parsePoint(v.end);
    return start && end && { ...base, state: "same", start, end };
  }
  if (v.state !== "changed" && v.state !== "missing") return null;
  return { ...base, state: v.state, start: null, end: null };
}

function parseResolved(v: unknown): PostComment["resolved"] | undefined {
  if (v === null) return null;
  if (!isObj(v) || !isStr(v.at) || !isAuthor(v.by)) return undefined;
  if ((v.versionId !== null && !isId(v.versionId)) || (v.versionNumber !== null && !isInt(v.versionNumber))) return undefined;
  return { at: v.at, by: v.by, versionId: v.versionId, versionNumber: v.versionNumber };
}

export function parseComment(v: unknown): PostComment | null {
  if (!isObj(v) || !isId(v.id) || !isId(v.postId) || !isInt(v.version) || !isStr(v.body) || !isStr(v.createdAt) || !isStr(v.updatedAt)) return null;
  if ((v.state !== "open" && v.state !== "resolved") || !Array.isArray(v.replies)) return null;
  const anchor = parseAnchor(v.anchor);
  const position = parsePosition(v.position);
  const resolved = parseResolved(v.resolved);
  const replies = v.replies.map(parseReply);
  if (!anchor || !position || resolved === undefined || replies.some((r) => r === null)) return null;
  return {
    id: v.id, postId: v.postId, version: v.version, state: v.state, body: v.body, createdAt: v.createdAt, updatedAt: v.updatedAt,
    anchor, position, resolved, replies: replies as CommentReply[],
  };
}

export function parseCommentList(v: unknown): PostCommentList | null {
  if (!isObj(v) || !isObj(v.latestVersion) || !isId(v.latestVersion.id) || !isInt(v.latestVersion.number) || !Array.isArray(v.items)) return null;
  const items = v.items.map(parseComment);
  if (items.some((c) => c === null)) return null;
  return { latestVersion: { id: v.latestVersion.id, number: v.latestVersion.number }, items: items as PostComment[] };
}

const root = (postId: string): `/${string}` => `/research/posts/${enc(postId)}/comments`;
const one = (c: PostComment): `/${string}` => `${root(c.postId)}/${enc(c.id)}`;
const parseDeleted = (id: string) => (v: unknown) => (isObj(v) && v.deleted === true ? { id } : null);

export const listComments = (postId: string) => fetchJson(apiUrl(root(postId)), parseCommentList);
export const createComment = (postId: string, input: AnchorRange & { versionId: string; quote: string; body: string }, ctx: MutationContext) =>
  mutate(root(postId), "POST", input, parseComment, ctx);
export const editComment = (c: PostComment, body: string, ctx: MutationContext) => mutate(one(c), "PATCH", { expectedVersion: c.version, body }, parseComment, ctx);
export const deleteComment = (c: PostComment, ctx: MutationContext) => mutate(one(c), "DELETE", { expectedVersion: c.version }, parseDeleted(c.id), ctx);
export const setResolved = (c: PostComment, resolved: boolean, ctx: MutationContext) =>
  mutate(`${one(c)}/${resolved ? "resolve" : "reopen"}`, "POST", { expectedVersion: c.version }, parseComment, ctx);
export const addReply = (c: PostComment, body: string, ctx: MutationContext) => mutate(`${one(c)}/replies`, "POST", { body }, parseComment, ctx);
export const editReply = (c: PostComment, replyId: string, body: string, ctx: MutationContext) =>
  mutate(`${one(c)}/replies/${enc(replyId)}`, "PATCH", { expectedVersion: c.version, body }, parseComment, ctx);
export const deleteReply = (c: PostComment, replyId: string, ctx: MutationContext) =>
  mutate(`${one(c)}/replies/${enc(replyId)}`, "DELETE", { expectedVersion: c.version }, parseComment, ctx);

const REASONS: Record<string, string> = {
  archived: "삭제한 글에는 댓글을 쓸 수 없습니다.",
  comment_version: "댓글이 그사이 바뀌었습니다. 최신 내용을 확인한 뒤 다시 시도하세요.",
  comment_state: "이미 처리된 댓글입니다.",
  anchor_not_found: "선택한 위치를 찾을 수 없습니다. 다시 선택해 주세요.",
  quote_mismatch: "선택한 글자가 저장된 글과 다릅니다. 새로고침한 뒤 다시 선택해 주세요.",
  quote_blank: "글자를 선택해 주세요.",
  body_blank: "내용을 입력해 주세요.",
  agent_reply_not_editable: "에이전트가 쓴 답글은 수정할 수 없습니다.",
  quote_too_long: `선택한 글자가 너무 깁니다(${COMMENT_LIMITS.quote.toLocaleString()}자까지).`,
  too_many_blocks: `선택한 범위가 너무 넓습니다(문단 ${COMMENT_LIMITS.blocks}개까지).`,
  body_too_long: `${COMMENT_LIMITS.body.toLocaleString()}자까지 쓸 수 있습니다.`,
  comment_limit: "이 글에는 댓글을 더 달 수 없습니다.",
  reply_limit: "이 댓글에는 답글을 더 달 수 없습니다.",
  text_limit: "이 글의 댓글이 너무 많아 더 저장할 수 없습니다.",
};

/** 화면에서 미리 막을 때도 서버와 같은 문구를 쓴다. */
export const reasonMessage = (reason: string): string | undefined => own(REASONS, reason);

export function commentErrorMessage(failure: FetchFailure): string | null {
  // 2xx인데 읽지 못한 응답: 처리됐을 수 있으므로 일반 설명(응답 형식)만 보인다
  if (failure.kind === "invalid") return null;
  return (failure.kind === "http" && failure.reason && reasonMessage(failure.reason)) || postErrorMessage(failure);
}

/** 댓글이 서버에서 달라진 거절. 목록을 다시 읽어야 다음 시도가 통한다. */
export const isStale = (failure: FetchFailure) =>
  failure.kind === "http" && (failure.status === 404 || failure.reason === "comment_version" || failure.reason === "comment_state" || failure.reason === "archived");
