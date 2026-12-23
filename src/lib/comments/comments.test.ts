// #137 댓글 응답 해석과 버전별 표시 선택(api-contracts/issue137-post-comments-v1.md).
import { describe, expect, it } from "vitest";
import { commentErrorMessage, isStale, parseComment, parseCommentList } from "./api";
import { cardsFor, draftStatus, startDraft, strayCards } from "./draft";
import { marksFor, openCount } from "./marks";

const point = (blockId: string, offset: number) => ({ blockId, offset });
const comment = (extra: Record<string, unknown> = {}) => ({
  id: "c1", postId: "p1", version: 1, state: "open", body: "내용", createdAt: "2026-12-22T00:00:00Z", updatedAt: "2026-12-22T00:00:00Z",
  anchor: { versionId: "v1", versionNumber: 1, start: point("a", 0), end: point("a", 2), quote: "가나" },
  position: { state: "same", versionId: "v2", versionNumber: 2, start: point("b", 1), end: point("b", 3), blockIds: ["b"] },
  resolved: null,
  replies: [],
  ...extra,
});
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
    ["position without a version", { position: { ...comment().position, versionId: null } }],
    ["unknown reply author", { replies: [{ id: "r", author: "bot", body: "", createdAt: "t", updatedAt: "t" }] }],
    ["resolved left out", { resolved: undefined }],
  ])("rejects %s", (_n, extra) => {
    expect(parseComment(comment(extra))).toBeNull();
    expect(parseCommentList({ latestVersion: { id: "v2", number: 2 }, items: [comment(extra)] })).toBeNull();
  });
});

describe("comments belong to the version they were written on (#139)", () => {
  const done = { state: "resolved", resolved: { at: "t", by: "human", versionId: null, versionNumber: null } };
  it("marks them there at the original place, and nowhere else", () => {
    expect(marksFor([parsed()], "v1")).toEqual([{ id: "c1", start: point("a", 0), end: point("a", 2) }]);
    // 서버가 최신 버전에서 같은 자리(same)라고 해도 새 버전에는 보이지 않는다
    expect(marksFor([parsed()], "v2")).toEqual([]);
  });
  it("does not mark or count resolved ones", () => {
    expect(marksFor([parsed(done)], "v1")).toEqual([]);
    const items = [parsed(), parsed({ id: "c2", ...done }), parsed({ id: "c3" }), parsed({ id: "c4", anchor: { ...comment().anchor, versionId: "v2", versionNumber: 2 } })];
    expect(["v1", "v2", "v3"].map((v) => openCount(items, v))).toEqual([2, 1, 0]);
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
    expect(cardsFor(elsewhere, drafts, "v1", "open").map((x) => x.comment.id)).toEqual(["c1", "c2"]);
    expect(cardsFor(elsewhere, drafts, "v1", "resolved")).toEqual([]);
    expect(cardsFor(elsewhere, {}, "v1", "resolved").map((x) => x.comment.id)).toEqual(["c1"]);
    expect(cardsFor([], drafts, "v1", "open")).toEqual([{ comment: base, deleted: true }]);
    expect(cardsFor([], drafts, "v1", "resolved")).toEqual([]);
  });
  it("lists only that version's comments, and keeps input whose version is not on screen", () => {
    const drafts = { c1: { ...startDraft(base, "reply"), text: "쓰던 답글" } };
    expect([cardsFor([base], drafts, "v2", "open"), cardsFor([], drafts, "v2", "open")]).toEqual([[], []]);
    expect(strayCards([base], {}, ["v2"])).toEqual([]);
    expect(strayCards([base], drafts, ["v2"])).toEqual([{ comment: base, deleted: false }]);
    expect(strayCards([], drafts, ["v2"])).toEqual([{ comment: base, deleted: true }]);
    // 버전 기록에서 v1을 펼치면 그쪽 목록이 맡는다
    expect(strayCards([base], drafts, ["v2", "v1"])).toEqual([]);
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
