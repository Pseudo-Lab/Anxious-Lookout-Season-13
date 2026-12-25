// #153 F3: 한 번에 발행해도 화면에 보인 것만 공개한다.
import { describe, expect, it, vi } from "vitest";
import type { FetchFailure, FetchResult } from "@/lib/api/client";
import { publishVersion, type PublishIo } from "./publish";
import type { Post, PostPublicationPreview, PublicPost } from "./types";

const post = (version: number, latest = "v1", publication: { id: string; versionId: string } | null = null) =>
  ({ id: "p", version, latestVersion: { id: latest }, publication: publication && { ...publication, slug: "s" } }) as unknown as Post;
const preview = (expectedVersion: number, versionId = "v1", publishable = true) =>
  ({ postId: "p", versionId, expectedVersion, previewToken: "t", publishable }) as unknown as PostPublicationPreview;
const ok = <T,>(data: T): FetchResult<T> => ({ ok: true, status: 200, data });
const no = (failure: FetchFailure): FetchResult<never> => ({ ok: false, failure });
const conflict = (reason: string): FetchFailure => ({ kind: "http", status: 409, code: "conflict", reason });

function io(over: Partial<PublishIo> = {}) {
  return {
    preview: vi.fn(over.preview ?? (async () => ok(preview(3)))),
    send: vi.fn(over.send ?? (async () => ok({ slug: "s" } as PublicPost))),
    reload: vi.fn(over.reload ?? (async () => post(4))),
  };
}

describe("publishVersion", () => {
  it("publishes the shown version with one request and refreshes the post", async () => {
    const x = io();
    expect(await publishVersion(post(3), "v1", x)).toEqual({ kind: "published", slug: "s" });
    expect(x.preview).toHaveBeenCalledWith("p", "v1");
    expect(x.send).toHaveBeenCalledTimes(1);
    expect(x.reload).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the post changed after the screen was opened", async () => {
    const now = post(4, "v2");
    const x = io({ preview: async () => ok(preview(4)), reload: async () => now });
    expect(await publishVersion(post(3), "v1", x)).toEqual({ kind: "moved", now });
    expect(x.send).not.toHaveBeenCalled();
  });

  it("does not retry a conflict by itself", async () => {
    for (const reason of ["preview_changed", "post_version"]) {
      const x = io({ send: async () => no(conflict(reason)) });
      expect(await publishVersion(post(3), "v1", x)).toMatchObject({ kind: "moved" });
      expect(x.send).toHaveBeenCalledTimes(1);
      expect(x.preview).toHaveBeenCalledTimes(1);
    }
  });

  it("publishes the state of the open preview", async () => {
    const shown = { ...preview(3), previewToken: "shown" };
    const x = io();
    await publishVersion(post(3), "v1", x, shown);
    expect(x.preview).not.toHaveBeenCalled();
    expect(x.send).toHaveBeenCalledWith(shown);
  });

  it("does not use an open preview of another version", async () => {
    const x = io();
    expect(await publishVersion(post(3), "v1", x, preview(3, "v0"))).toMatchObject({ kind: "moved" });
    expect(x.send).not.toHaveBeenCalled();
  });

  it("reports archived references without sending", async () => {
    const blocked = preview(3, "v1", false);
    const x = io({ preview: async () => ok(blocked) });
    expect(await publishVersion(post(3), "v1", x)).toEqual({ kind: "blocked", preview: blocked });
    expect(x.send).not.toHaveBeenCalled();
  });

  it("a lost answer is reported as unknown unless the post shows the new release", async () => {
    const lost = async () => no({ kind: "timeout" } as FetchFailure);
    expect(await publishVersion(post(3), "v1", io({ send: lost, reload: async () => post(3) }))).toMatchObject({ kind: "failed", uncertain: true });
    expect(await publishVersion(post(3), "v1", io({ send: lost, reload: async () => null }))).toMatchObject({ kind: "failed", uncertain: true });
    const done = post(4, "v1", { id: "r2", versionId: "v1" });
    expect(await publishVersion(post(3, "v1", { id: "r1", versionId: "v0" }), "v1", io({ send: lost, reload: async () => done }))).toEqual({ kind: "published", slug: "s" });
  });

  it("pressing again after a lost answer that had landed finds the release instead of publishing twice", async () => {
    const x = io({ preview: async () => ok(preview(4)), reload: async () => post(4, "v1", { id: "r1", versionId: "v1" }) });
    expect(await publishVersion(post(3), "v1", x)).toEqual({ kind: "published", slug: "s" });
    expect(x.send).not.toHaveBeenCalled();
  });

  it("an older release of the same version is not taken for this one", async () => {
    const release = { id: "r1", versionId: "v1" };
    const x = io({ preview: async () => ok(preview(4)), reload: async () => post(4, "v2", release) });
    expect(await publishVersion(post(3, "v1", release), "v1", x)).toMatchObject({ kind: "moved" });
  });

  it("a refused publication keeps its reason", async () => {
    const failure: FetchFailure = { kind: "http", status: 422, code: "validation_error", reason: "attachment_reference_unresolved" };
    const x = io({ send: async () => no(failure) });
    expect(await publishVersion(post(3), "v1", x)).toEqual({ kind: "failed", failure, uncertain: false });
    expect(x.reload).not.toHaveBeenCalled();
  });
});
