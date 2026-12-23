// #139 목록 갱신: 늦은 응답과 겹친 읽기에서도 다른 곳의 변경을 잃지 않는다.
import { describe, expect, it } from "vitest";
import { createReread, putComment } from "./list";
import type { PostComment, PostCommentList } from "./types";

const comment = (id: string, version: number, latest = 1): PostComment => ({
  id, postId: "p", version, state: "open", body: `${id}@${version}`, createdAt: "t", updatedAt: "t",
  anchor: { versionId: "v1", versionNumber: 1, start: { blockId: "a", offset: 0 }, end: { blockId: "a", offset: 1 }, quote: "가" },
  position: { versionId: `v${latest}`, versionNumber: latest }, resolved: null, replies: [],
});
const list = (...items: PostComment[]): PostCommentList => ({ latestVersion: { id: "v1", number: 1 }, items });
const bodies = (l: PostCommentList) => l.items.map((c) => c.body);

describe("putComment", () => {
  it("adds a new one, replaces in place, and learns of a newer post version", () => {
    expect(bodies(putComment(list(comment("a", 1)), comment("b", 1), true))).toEqual(["a@1", "b@1"]);
    const next = putComment(list(comment("a", 1), comment("b", 1)), comment("a", 2, 2));
    expect([bodies(next), next.latestVersion]).toEqual([["a@2", "b@1"], { id: "v2", number: 2 }]);
  });
  it("does not bring back a comment that was deleted while the answer was on its way", () => {
    const next = putComment(list(comment("b", 1)), comment("a", 2, 2));
    expect([bodies(next), next.latestVersion.number]).toEqual([["b@1"], 2]);
  });
  it("does not go back to an older comment or post version", () => {
    const now = { ...list(comment("a", 3, 2)), latestVersion: { id: "v2", number: 2 } };
    expect(putComment(now, comment("a", 2, 1))).toEqual(now);
  });
});

describe("createReread", () => {
  const reader = () => {
    const pending: ((v: unknown) => void)[] = [];
    return { pending, ...createReread(() => new Promise((resolve) => pending.push(resolve))) };
  };
  const settle = () => new Promise((r) => setTimeout(r));
  it("reads again when the result was dropped", async () => {
    const { pending, reread } = reader();
    const done = reread();
    pending[0](null);
    await settle();
    expect(pending).toHaveLength(2);
    pending[1]({ ok: true });
    await done;
    expect(pending).toHaveLength(2);
  });
  it("tells whether a read started or ended since a mark", async () => {
    const { pending, reread, mark } = reader();
    const before = mark();
    expect(mark()).toBe(before);
    const done = reread();
    const during = mark();
    expect(during).not.toBe(before);
    pending[0]({ ok: true });
    await done;
    expect(mark()).not.toBe(during);
  });
  it("never reads twice at once, and reads once more for calls made meanwhile", async () => {
    const { pending, reread } = reader();
    const done = Promise.all([reread(), reread(), reread()]);
    expect(pending).toHaveLength(1);
    pending[0]({ ok: true });
    await settle();
    expect(pending).toHaveLength(2);
    pending[1]({ ok: false });
    await done;
    void reread();
    expect(pending).toHaveLength(3);
  });
});
