import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchResult } from "@/lib/api/client";
import { postErrorMessage } from "@/lib/posts/errors";
import { getPostPublicationPreview, publishPost } from "@/lib/posts/api";
import type { PostPublicationPreview } from "@/lib/posts/types";
import { getPublicationPreview, publishDocument } from "@/lib/research/api";
import type { PublicationPreview } from "@/lib/research/types";
import ErrorNotice from "./ErrorNotice";

let pathname = "/";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));
afterEach(() => vi.unstubAllGlobals());

const ID = "0b6f7a52-1111-4222-8333-0123456789ab";
const ctx = { csrfToken: "c", idempotencyKey: "k" };

/** #106 문서·글의 미리보기와 발행 네 경로가 같은 422를 받는다. */
const CALLS: Record<string, () => Promise<FetchResult<unknown>>> = {
  "document preview": () => getPublicationPreview("d1"),
  "document publish": () => publishDocument("d1", { versionId: "v", expectedVersion: 1, previewToken: "t" } as PublicationPreview, ctx),
  "post preview": () => getPostPublicationPreview("p1", "v"),
  "post publish": () => publishPost({ postId: "p1", versionId: "v", expectedVersion: 1, previewToken: "t" } as PostPublicationPreview, ctx),
};

async function shown(call: () => Promise<FetchResult<unknown>>, item: unknown, at = "/research/document/d1/") {
  pathname = at;
  const body = { error: { code: "validation_error", details: { reason: "attachment_reference_unresolved", item } } };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 422, headers: { "Content-Type": "application/json" } })));
  const res = await call();
  if (res.ok) throw new Error("refusal expected");
  const html = (describe?: typeof postErrorMessage) => renderToStaticMarkup(createElement(ErrorNotice, { failure: res.failure, describe }));
  expect(html(postErrorMessage)).toBe(html());
  return { html: html(), text: html().replace(/<[^>]*>/g, "") };
}

describe("ErrorNotice: a reference that cannot be published", () => {
  it.each(Object.entries(CALLS))("%s: says how to fix it and links the item", async (_, call) => {
    const { html, text } = await shown(call, { type: "material", id: ID });
    expect(html).toMatch(new RegExp(`href="/research/material/${ID}/?"`));
    expect(text).toContain("고칠 자료 열기");
    expect(text).toMatch(/^자료의 제목이나 본문에 .*첨부파일 쪽 참조 넣기/);
    expect(text).not.toMatch(/0b6f7a52|attachment_reference/);
  });

  it("has no link when the item is the page itself or unknown", async () => {
    const call = CALLS["document preview"];
    expect((await shown(call, { type: "document", id: ID }, `/research/document/${ID}/`)).html).not.toContain("href");
    expect((await shown(call, { type: "document", id: ID }, "/write/p1/")).text).toContain("고칠 문서 열기");
    const unknown = await shown(call, { type: "x", id: 1 });
    expect(unknown.html).not.toContain("href");
    expect(unknown.text).toMatch(/^제목이나 본문에/);
  });

  it("asks to remove the address from a post, which has no page references", async () => {
    const { text } = await shown(CALLS["post publish"], { type: "post", id: "p1" }, "/write/p1/");
    expect(text).toMatch(/^글에 .*지우고/);
    expect(text).not.toContain("쪽 참조 넣기");
  });
});
