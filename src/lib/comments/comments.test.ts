// #137 댓글 응답 해석과 버전별 표시 선택(api-contracts/issue137-post-comments-v1.md).
import { describe, expect, it } from "vitest";
import { commentErrorMessage, isStale, parseComment, parseCommentList } from "./api";
import { cardsFor, draftStatus, startDraft } from "./draft";
import { marksFor } from "./marks";
import type { PostComment } from "./types";

const point = (blockId: string, offset: number) => ({ blockId, offset });
const comment = (extra: Record<string, unknown> = {}) => ({
  id: "c1", postId: "p1", version: 1, state: "open", body: "내용", createdAt: "2026-12-22T00:00:00Z", updatedAt: "2026-12-22T00:00:00Z",
  anchor: { versionId: "v1", versionNumber: 1, start: point("a", 0), end: point("a", 2), quote: "가나" },
  position: { state: "same", versionId: "v2", versionNumber: 2, start: point("b", 1), end: point("b", 3), blockIds: ["b"] },
  resolved: null,
  replies: [],
  ...extra,
});
const lost = (state: string, blockIds: string[]) => ({ state, versionId: "v2", versionNumber: 2, start: null, end: null, blockIds });
const parsed = (extra: Record<string, unknown> = {}) => parseComment(comment(extra))!;

describe("parsing", () => {
  it("reads a comment and drops fields the contract does not name", () => {
    const c = parseComment(comment({ replies: [{ id: "r", author: "agent", body: "답", createdAt: "t", updatedAt: "t", tokenName: "내 토큰" }], owner: "x" }));
    expect(c?.replies).toEqual([{ id: "r", author: "agent", body: "답", createdAt: "t", updatedAt: "t" }]);
    expect(JSON.stringify(c)).not.toMatch(/토큰|owner/);
  });
  it("reads the resolving agent and version", () => {
    expect(parsed({ state: "resolved", resolved: { at: "t", by: "agent", versionId: "v2", versionNumber: 2 } }).resolved).toEqual({ at: "t", by: "agent", versionId: "v2", versionNumber: 2 });
    expect(parsed({ state: "resolved", resolved: { at: "t", by: "human", versionId: null, versionNumber: null } }).resolved?.versionNumber).toBeNull();
  });
  it.each([
    ["same without a position", { position: { ...comment().position, start: null } }],
    ["unknown position state", { position: lost("moved", []) }],
    ["unknown reply author", { replies: [{ id: "r", author: "bot", body: "", createdAt: "t", updatedAt: "t" }] }],
    ["resolved left out", { resolved: undefined }],
  ])("rejects %s", (_n, extra) => {
    expect(parseComment(comment(extra))).toBeNull();
    expect(parseCommentList({ latestVersion: { id: "v2", number: 2 }, items: [comment(extra)] })).toBeNull();
  });
});

describe("marksFor", () => {
  const list = [{ id: "a", text: "가나다" }, { id: "b", text: "x가나" }, { id: "empty", text: "" }];
  const ids = (cs: PostComment[], v: string) => marksFor(cs, v, list);
  it("uses the server position on the latest version and the original one on the version it was written on", () => {
    expect(ids([parsed()], "v2")).toEqual([{ id: "c1", ranges: [{ start: point("b", 1), end: point("b", 3) }] }]);
    expect(ids([parsed()], "v1")).toEqual([{ id: "c1", ranges: [{ start: point("a", 0), end: point("a", 2) }] }]);
  });
  it("shows nothing on other versions", () => {
    expect(ids([parsed()], "v3")).toEqual([]);
  });
  it("marks the remaining blocks when the text changed, nothing when it is gone", () => {
    expect(ids([parsed({ position: lost("changed", ["a", "empty"]) })], "v2")).toEqual([{ id: "c1", ranges: [{ start: point("a", 0), end: point("a", 3) }] }]);
    expect(ids([parsed({ position: lost("missing", []) })], "v2")).toEqual([]);
  });
  it("leaves out resolved comments", () => {
    expect(ids([parsed({ state: "resolved", resolved: { at: "t", by: "human", versionId: null, versionNumber: null } })], "v2")).toEqual([]);
  });
});

describe("drafts", () => {
  const reply = (id: string, body: string) => ({ id, author: "human", body, createdAt: "t", updatedAt: "t" });
  const base = parsed({ replies: [reply("r1", "첫 답글")] });
  const resolved = { state: "resolved", resolved: { at: "t", by: "human", versionId: null, versionNumber: null } };
  it("keeps the version it started from when the list is read again", () => {
    const draft = startDraft(base, "body");
    expect([draft.text, draft.base.version, draftStatus(draft, base)]).toEqual(["내용", 1, "ready"]);
    expect(draftStatus(draft, parsed({ version: 2, body: "다른 탭" }))).toBe("changed");
    expect(draftStatus({ ...draft, base: parsed({ version: 2 }) }, parsed({ version: 2 }))).toBe("ready");
  });
  it("does the same for editing a reply, and notices a deleted one", () => {
    const draft = startDraft(base, "edit-reply", "r1");
    expect(draft.text).toBe("첫 답글");
    expect(draftStatus(draft, parsed({ version: 2, replies: [reply("r1", "다른 탭")] }))).toBe("changed");
    expect(draftStatus(draft, parsed({ version: 2 }))).toBe("deleted");
  });
  it("a new reply needs only the comment to exist", () => {
    expect(draftStatus(startDraft(base, "reply"), parsed({ version: 5 }))).toBe("ready");
    expect(draftStatus(startDraft(base, "reply"), undefined)).toBe("deleted");
  });
  it("keeps a card with input in its list when it was resolved or deleted elsewhere", () => {
    const drafts = { c1: startDraft(base, "body") };
    const elsewhere = [parsed({ version: 2, ...resolved }), parsed({ id: "c2" })];
    expect(cardsFor(elsewhere, drafts, "open").map((x) => x.comment.id)).toEqual(["c1", "c2"]);
    expect(cardsFor(elsewhere, drafts, "resolved")).toEqual([]);
    expect(cardsFor(elsewhere, {}, "resolved").map((x) => x.comment.id)).toEqual(["c1"]);
    expect(cardsFor([], drafts, "open")).toEqual([{ comment: base, deleted: true }]);
    expect(cardsFor([], drafts, "resolved")).toEqual([]);
  });
});

describe("errors", () => {
  const http = (status: number, code: string, reason?: string) => ({ kind: "http" as const, status, code, reason });
  it("explains the reason and knows when to reload", () => {
    expect(commentErrorMessage(http(409, "conflict", "comment_version"))).toContain("댓글이 그사이 바뀌었습니다");
    expect(commentErrorMessage(http(422, "content_limit_exceeded", "comment_limit"))).toContain("더 달 수 없습니다");
    expect(commentErrorMessage(http(503, "not_ready"))).toContain("준비되지 않았습니다");
    expect(isStale(http(409, "conflict", "comment_state"))).toBe(true);
    expect(isStale(http(422, "validation_error", "body_blank"))).toBe(false);
  });
});
