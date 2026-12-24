import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FetchFailure, FetchResult } from "@/lib/api/client";
import SafeMarkdown from "@/components/research/SafeMarkdown";
import {
  attachmentIds,
  attachmentReference,
  checkFile,
  createUploadKeys,
  groupAttachments,
  isSwitchedOff,
  parseAttachmentHref,
  readPage,
  readSource,
  sendWhenFree,
  sourceHref,
} from "./attachments";
import { fetchAttachmentFile, getAttachmentFeature, parseAttachmentList, parseAttachmentStates, researchErrorMessage, uploadAttachment } from "./api";

const ID = "0b6f7a52-1111-4222-8333-0123456789ab";
const ID2 = "1b6f7a52-1111-4222-8333-0123456789ab";
const MAX = 20 * 1024 * 1024;
const item = (patch: object = {}) => ({
  id: ID, materialId: "m", fileName: "a.pdf", version: 1, isLatest: true, size: 10, mimeType: "application/pdf", sha256: "0".repeat(64),
  source: null, author: "human", createdAt: "2026-12-24T05:00:00Z", ...patch,
});

describe("checkFile", () => {
  const check = (name: string, size = 10) => checkFile({ name, size }, MAX);
  it("accepts up to 200 code points and the exact size limit", () => {
    expect(check("논문.PDF")).toBeNull();
    expect(check(`${"😀".repeat(196)}.pdf`, MAX)).toBeNull();
    expect(check(`${"😀".repeat(197)}.pdf`)).toMatch(/200자/);
    expect(check("a.pdf", MAX + 1)).toMatch(/20MB/);
  });
  it("counts the NFC form", () => {
    expect(check(`${"가".normalize("NFD").repeat(196)}.pdf`)).toBeNull();
  });
  it.each(["a.txt", "pdf", "a.pdf ", "a\u0000.pdf", "a\\b.pdf", "a/b.pdf", "\ud800.pdf", "a\u200b.pdf", "\u202ea.pdf"])("rejects %j", (name) => {
    expect(check(name)).not.toBeNull();
  });
  it("allows the joiners ordinary names use", () => expect(check("👩\u200d💻.pdf")).toBeNull());
  it("rejects an empty file", () => expect(check("a.pdf", 0)).toMatch(/빈/));
});

describe("readSource", () => {
  it("is optional, and takes a web address or a DOI", () => {
    expect(readSource("  ")).toEqual({ ok: true, value: null });
    expect(readSource(" https://example.com/a?b=1 ")).toEqual({ ok: true, value: "https://example.com/a?b=1" });
    expect(readSource("10.1234/abc")).toEqual({ ok: true, value: "10.1234/abc" });
  });
  it.each(["javascript:alert(1)", "example.com", "10.1/x", "ftp://a/b", "http://", "https://a.b/c d", "https://u:p@a.b/", "https://a.b/\u200b", `10.1234/${"a".repeat(249)}`])("rejects %j", (text) => expect(readSource(text).ok).toBe(false));
  it("measures the percent-encoded length", () => {
    const base = "https://a.b/";
    const room = 4096 - encodeURIComponent(base).length;
    expect(readSource(base + "a".repeat(room)).ok).toBe(true);
    expect(readSource(base + "a".repeat(room + 1)).ok).toBe(false);
    // 한글 한 글자는 9바이트
    expect(readSource(base + "가".repeat(Math.floor(room / 9))).ok).toBe(true);
    expect(readSource(base + "가".repeat(Math.floor(room / 9) + 1)).ok).toBe(false);
  });
  it("opens a DOI through doi.org", () => {
    expect(sourceHref("10.1234/a?b#c")).toBe("https://doi.org/10.1234/a%3Fb%23c");
    expect(sourceHref("https://a.b/c")).toBe("https://a.b/c");
  });
});

describe("references", () => {
  it("writes only the page as the link text and reads it back", () => {
    expect(attachmentReference(ID, 12)).toBe(`[p.12](attachment:${ID}#page=12)`);
    expect(parseAttachmentHref(`attachment:${ID}#page=12`)).toEqual({ id: ID, page: 12 });
    expect(parseAttachmentHref(`attachment:${ID}`)).toEqual({ id: ID, page: null });
  });
  it.each([`attachment:${ID.toUpperCase()}`, "attachment:x#page=1", `attachment:${ID}#page=0`, `attachment:${ID}#page=5001`, `attachment:${ID}#x`, `https://a/attachment:${ID}`])(
    "ignores %j",
    (href) => expect(parseAttachmentHref(href)).toBeNull()
  );
  it("collects each ID once", () => {
    expect(attachmentIds(`${attachmentReference(ID, 1)} ${attachmentReference(ID2, 2)} ${attachmentReference(ID, 3)}`)).toEqual([ID, ID2]);
    expect(attachmentIds("없음")).toEqual([]);
  });
  it("readPage takes 1 to 5000", () => {
    expect([readPage(" 1 "), readPage("5000"), readPage("0"), readPage("5001"), readPage("1e2"), readPage("")]).toEqual([1, 5000, null, null, null, null]);
  });
  it("stays plain text outside the owner screens", () => {
    const html = renderToStaticMarkup(createElement(SafeMarkdown, { content: `앞 ${attachmentReference(ID, 12)} [밖](https://example.com/)` }));
    expect(html).toContain("p.12");
    expect(html).not.toContain(ID);
    expect(html).toContain('href="https://example.com/"');
  });
});

describe("responses", () => {
  it("groups by name in the order the server sent", () => {
    const list = parseAttachmentList({
      enabled: true, maxBytes: MAX,
      items: [item({ id: "b2", fileName: "b.pdf", version: 2 }), item({ id: "b1", fileName: "b.pdf", isLatest: false }), item({ id: "a1" })],
    });
    expect(groupAttachments(list!.items).map((g) => [g.fileName, g.latest.id, g.older.map((a) => a.id)])).toEqual([["b.pdf", "b2", ["b1"]], ["a.pdf", "a1", []]]);
  });
  it("rejects a list with a malformed item", () => {
    expect(parseAttachmentList({ enabled: true, maxBytes: MAX, items: [item({ author: "bot" })] })).toBeNull();
    expect(parseAttachmentStates({ enabled: false, items: [{ id: ID, materialId: "m", fileName: "a.pdf", version: 1, deleted: true }] })?.items).toHaveLength(1);
  });
});

describe("requests", () => {
  afterEach(() => vi.unstubAllGlobals());
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const upload = () => uploadAttachment("m1", new Blob(["x"]), { fileName: "논문 1.pdf", source: "https://a.b/가" }, { csrfToken: "c", idempotencyKey: "k" });

  it("sends the raw bytes with encoded name and source headers", async () => {
    const fetch = vi.fn(async () => json(201, { ...item(), created: false }));
    vi.stubGlobal("fetch", fetch);
    expect(await upload()).toMatchObject({ ok: true, data: { created: false, attachment: { id: ID } } });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/api\/research\/materials\/m1\/attachments$/);
    expect(init.body).toBeInstanceOf(Blob);
    expect(init.headers).toMatchObject({
      "Content-Type": "application/pdf",
      "X-Attachment-Name": encodeURIComponent("논문 1.pdf"),
      "X-Attachment-Source": encodeURIComponent("https://a.b/가"),
      "X-CSRF-Token": "c",
      "Idempotency-Key": "k",
    });
  });
  it("reads the wait time and the wrong field, and explains each PDF problem", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(429, { error: { code: "attachment_busy", details: { retryAfterSeconds: 10 } } })));
    expect(await upload()).toMatchObject({ ok: false, failure: { status: 429, code: "attachment_busy", retryAfterSeconds: 10 } });
    vi.stubGlobal("fetch", vi.fn(async () => json(422, { error: { code: "validation_error", details: { field: "source" } } })));
    const bad = await upload();
    expect(!bad.ok && researchErrorMessage(bad.failure)).toMatch(/출처/);
    const say = (reason: string) => researchErrorMessage({ kind: "http", status: 415, code: "unsupported_media_type", reason });
    expect(say("pdf_header")).not.toBe(say("pdf_incomplete"));
  });
  it("asks whether attachments are on without needing one", async () => {
    const fetch = vi.fn(async () => json(200, { enabled: false, items: [] }));
    vi.stubGlobal("fetch", fetch);
    const off = await getAttachmentFeature();
    expect((fetch.mock.calls[0] as unknown[])[0]).toMatch(/\/research\/attachments\?ids=[0-9a-f-]{36}$/);
    expect(isSwitchedOff(off)).toBe(true);
    expect(isSwitchedOff({ ok: true, status: 200, data: { enabled: true } })).toBe(false);
    expect(isSwitchedOff({ ok: false, failure: { kind: "http", status: 404 } })).toBe(true);
    // 잠깐의 장애를 꺼짐으로 보지 않는다
    expect(isSwitchedOff({ ok: false, failure: { kind: "network" } })).toBe(false);
    expect(isSwitchedOff({ ok: false, failure: { kind: "http", status: 503 } })).toBe(false);
  });
  it("a download cut off midway is a failure, not a short file", async () => {
    const cut = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.error(new Error("cut"));
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(cut, { status: 200 })));
    expect(await fetchAttachmentFile(ID)).toEqual({ ok: false, failure: { kind: "network" } });
  });
});

describe("uploading while busy", () => {
  const busy: FetchFailure = { kind: "http", status: 429, code: "attachment_busy", retryAfterSeconds: 7 };
  const refused = (failure: FetchFailure): FetchResult<string> => ({ ok: false, failure });
  const done: FetchResult<string> = { ok: true, status: 201, data: "x" };

  it("waits as told and sends again until it is accepted", async () => {
    const answers = [refused(busy), refused(busy), done];
    const wait = vi.fn(async () => {});
    const shown: boolean[] = [];
    expect(await sendWhenFree(async () => answers.shift()!, { wait, alive: () => true, onWait: (w) => shown.push(w) })).toBe(done);
    expect(wait.mock.calls).toEqual([[7000], [7000]]);
    expect(shown).toEqual([true, false, true, false]);
  });
  it("gives up in the end, and does not send after the screen is gone", async () => {
    const send = vi.fn(async () => refused(busy));
    const wait = vi.fn(async () => {});
    expect(await sendWhenFree(send, { wait, alive: () => true, onWait: () => {} })).toEqual(refused(busy));
    // 서버가 죽은 뒤 이어받을 수 있는 2분보다 길게 기다린다(기본 간격 10초 기준).
    expect((send.mock.calls.length - 1) * 10).toBeGreaterThan(120);
    send.mockClear();
    let alive = true;
    await sendWhenFree(send, { wait: async () => void (alive = false), alive: () => alive, onWait: () => {} });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("does not wait for other refusals", async () => {
    const wait = vi.fn(async () => {});
    for (const f of [{ kind: "network" }, { kind: "http", status: 503, code: "attachment_store_unavailable" }, { kind: "http", status: 429, code: "rate_limited" }] as FetchFailure[])
      expect(await sendWhenFree(async () => refused(f), { wait, alive: () => true, onWait: () => {} })).toEqual(refused(f));
    expect(wait).not.toHaveBeenCalled();
  });
  it("keeps the key through busy and unknown results, and renews it after a certain refusal", () => {
    const keys = createUploadKeys();
    const first = keys.keyFor("1");
    keys.settle(first, busy);
    expect(keys.keyFor("1")).toBe(first);
    keys.settle(first, { kind: "http", status: 503, code: "attachment_store_unavailable" });
    expect(keys.keyFor("1")).toBe(first);
    const other = keys.keyFor("2");
    keys.settle(other, { kind: "http", status: 409, code: "attachment_capacity_reached" });
    expect(keys.keyFor("2")).not.toBe(other);
  });
});
