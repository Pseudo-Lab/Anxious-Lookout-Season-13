import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyDocument } from "@/lib/blocks/types";
import { getDocument, getMaterial, getVersion, listVersions } from "./api";
import { getPost, getPostVersion, listPostVersions } from "@/lib/posts/api";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const at = "2026-11-17T00:00:00Z";
const oldAuthor = { kind: "pat", credentialId: id(4), name: "private name" };
// #124 F3: 대화는 지워졌지만 버전의 Codex 작성자·대화 id는 남는다(provenance). 화면이 열 수 있는 대상이 아니므로 읽지 않는다.
const codexAuthor = { kind: "codex", conversationId: id(5) };
const noConversation = (v: unknown) => expect(JSON.stringify(v)).not.toContain(id(5));
const respond = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } })));
afterEach(() => vi.unstubAllGlobals());

describe.each(["document", "material"] as const)("#104 %s version metadata", (type) => {
  it.each([undefined, oldAuthor, codexAuthor])("reads versions without retaining author %o", async (author) => {
    // #105: summary는 항상, bibliography는 자료 버전에만 온다.
    const version = { id: id(2), itemId: id(1), title: "제목", content: "본문", number: 2, createdAt: at, author, summary: null,
      ...(type === "material" ? { bibliography: null } : {}) };
    respond({ items: [version], nextCursor: null });
    const list = await listVersions(type, id(1));
    expect(list.ok).toBe(true);
    if (list.ok) expect(list.data.items[0]).not.toHaveProperty("author");
    noConversation(list);
    respond(version);
    const detail = await getVersion(type, id(1), id(2));
    expect(detail.ok && detail.data.content).toBe("본문");
    if (detail.ok) expect(detail.data).not.toHaveProperty("author");
    noConversation(detail);
    respond({ id: id(1), type, title: "제목", content: "본문", createdAt: at, updatedAt: at, version: 2, archived: false,
      latestVersion: version, publication: null, sourceUrl: "https://example.com", collectedAt: at, contentKind: "excerpt", summary: null, bibliography: null });
    const resource = await (type === "document" ? getDocument(id(1)) : getMaterial(id(1)));
    expect(resource.ok).toBe(true);
    if (resource.ok) expect(resource.data.latestVersion).not.toHaveProperty("author");
    noConversation(resource);
  });
});

it.each([undefined, oldAuthor, codexAuthor])("#104 post versions omit author while public owner remains separate %o", async (author) => {
  const version = { id: id(2), postId: id(1), number: 2, createdAt: at, title: "글", content: emptyDocument(), description: "", slug: "post",
    tags: [], coverImageId: null, documentIds: [], materialIds: [], materialSources: [], author };
  respond({ items: [version], nextCursor: null });
  const list = await listPostVersions(id(1));
  expect(list.ok).toBe(true);
  if (list.ok) expect(list.data.items[0]).not.toHaveProperty("author");
  respond(version);
  const detail = await getPostVersion(id(1), id(2));
  expect(detail.ok).toBe(true);
  if (detail.ok) expect(detail.data).not.toHaveProperty("author");
  noConversation([list, detail]);
  respond({ id: id(1), version: 2, archived: false, createdAt: at, updatedAt: at, author: { login: "owner" }, latestVersion: version, publication: null });
  const post = await getPost(id(1));
  expect(post.ok && post.data.author).toEqual({ login: "owner" });
  if (post.ok) expect(post.data.latestVersion).not.toHaveProperty("author");
  noConversation(post);
});
