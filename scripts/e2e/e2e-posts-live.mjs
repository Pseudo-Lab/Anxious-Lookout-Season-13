// 실제 API 글 흐름 화면 검증: back의 격리 fixture(backend/compose.m3-integration.yml)에서 실제 FastAPI/PostgreSQL/Traefik + front web.
// 이관 글 공개 → /write 초안 자동 저장·복구 → 저장 → 발행·익명 공개 → 이미지·재발행 diff → 발행 취소.
// #137 본문 댓글(CM): 화면에서 단 위치를 실제 서버가 저장·판정하는지 본다. 모의 API(__mock)를 쓰지 않는다.
// #124: 예전 offline Codex fixture 세션 검증(e2e-research-offline.mjs)에서 챗봇과 무관한 글 구간(IP1–IP4, IP8)만 남겼다.
// 조율(live-posts.sh): A.id → 운영자 승인 → A.ok.
import { chromium } from "playwright";
import fs from "node:fs/promises";

const ORIGIN = process.env.ORIGIN ?? "http://127.0.0.1:18100";
const SHARED = process.env.SHARED ?? "/shared";
const U = (p) => `${ORIGIN}${p}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
async function appears(locator, timeout = 20000) {
  try {
    await locator.first().waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}
async function waitFile(name, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fs.access(`${SHARED}/${name}`);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${name}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

const browser = await chromium.launch();
const consoleErrors = [];
async function newPage() {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text());
  });
  page.on("dialog", (d) => void d.accept());
  return { context, page };
}
async function signIn(page) {
  await page.goto(U("/"));
  await page.locator("header").getByRole("link", { name: "GitHub 로그인" }).first().click();
  await page.waitForURL(U("/"));
  await page.locator("header").getByRole("button", { name: /계정 메뉴/ }).first().waitFor();
}
async function approvedAccount(name, page) {
  await signIn(page);
  const me = await (await page.request.get(U("/api/auth/me"))).json();
  await fs.writeFile(`${SHARED}/${name}.id`, me.user.githubId);
  await waitFile(`${name}.ok`);
  await signIn(page); // 승인은 기존 session을 폐기한다
  return (await (await page.request.get(U("/api/auth/me"))).json()).user;
}
function apiClient(page) {
  async function csrf() {
    return (await (await page.request.get(U("/api/auth/me"))).json()).csrfToken;
  }
  return {
    async get(path) {
      const r = await page.request.get(U(`/api${path}`));
      return { status: r.status(), body: await r.json().catch(() => null) };
    },
    async send(method, path, data) {
      const r = await page.request.fetch(U(`/api${path}`), {
        method,
        data,
        headers: { Origin: ORIGIN, "X-CSRF-Token": await csrf(), "Idempotency-Key": crypto.randomUUID(), "X-Post-Contract-Revision": "1.1" },
      });
      return { status: r.status(), body: await r.json().catch(() => null) };
    },
  };
}

const A = await newPage();
const userA = await approvedAccount("A", A.page);
check("setup. approved fixture account", userA.isApproved && userA.role === "editor");

const page = A.page;
const main = page.locator("main");
// #153 임시저장은 편집기를 연 채로 둔다. 저장한 글 화면을 보려면 편집을 닫는다.
async function saveAndClose() {
  await main.getByRole("button", { name: "임시저장", exact: true }).click();
  await main.getByText(/^저장했습니다 · v\d+$/).waitFor({ timeout: 20000 });
  await main.getByRole("button", { name: /^편집 닫기/ }).click();
  await main.getByRole("button", { name: "내용 수정" }).waitFor({ timeout: 20000 });
}
// #32 글 본문은 블록 편집기다. 전부 지우고 줄마다 입력한다("# " 제목 입력 규칙, 줄 사이 Enter = 새 문단).
const bodyBox = () => main.locator(".ProseMirror");
async function writeBody(lines) {
  await bodyBox().waitFor({ timeout: 20000 });
  await bodyBox().click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Control+Alt+0");
  for (const [i, line] of lines.entries()) {
    if (i) await page.keyboard.press("Enter");
    await page.keyboard.type(line);
  }
}
const api = apiClient(page);
// 1×1 PNG(서버가 실제로 decode·재인코딩한다)
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

// IP. #28 글: 이관 글 공개 → 초안 자동 저장·복구 → 저장 → 발행·익명 공개 → 이미지·재발행 diff → 발행 취소
{
  const anonCtx = await browser.newContext();
  const anon = await anonCtx.newPage();
  await anon.goto(U("/posts/"));
  check("IP1. legacy MDX posts imported (0006 seed) and listed", await appears(anon.getByRole("link", { name: /Observatory에 오신 것을 환영합니다/ })));
  await anon.goto(U("/posts/welcome-to-observatory/"));
  await anon.locator("article h1").first().waitFor().catch(() => {});
  const legacy = await anon.locator("main").innerText();
  check("IP1. legacy post detail with original author", legacy.includes("Observatory에 오신 것을 환영합니다") && legacy.includes("관리자"), legacy.slice(0, 160));
  {
    const r = await anon.request.get(U("/api/public/posts/welcome-to-observatory"));
    const body = r.ok() ? await r.json() : null;
    check(
      "IP1. #32: 0007 migrated legacy post to post-blocks; renderer shows it without a format error",
      body?.content?.format === "post-blocks" && typeof body.textProjection === "string" && (await anon.locator("article [role=alert]").count()) === 0 && (await anon.locator("article .prose h2").count()) >= 1,
      JSON.stringify({ format: body?.content?.format, projection: body?.textProjection?.slice(0, 60), articleAlerts: await anon.locator("article [role=alert]").allInnerTexts(), h2: await anon.locator("article .prose h2").count() })
    );
  }
  await anon.goto(U("/tags/AI/"));
  check("IP1. legacy tag page", await appears(anon.getByRole("link", { name: /Transformer 아키텍처 이해하기/ })));

  const doc = await api.send("POST", "/research/documents", { title: "글 바탕 문서", content: "비공개 바탕 본문" });
  check("IP2. setup: document", doc.status === 201, String(doc.status));
  // #31 W3: 문서가 가리키는 자료(문서→자료 관계)와 직접 고를 자료
  const mat = await api.send("POST", "/research/materials", { title: "글 바탕 자료", sourceUrl: "https://example.com/offline-source", collectedAt: "2026-10-18T00:00:00Z", contentKind: "excerpt", content: "자료 비공개 메모" });
  const mat2 = await api.send("POST", "/research/materials", { title: "직접 고른 오프라인 자료", sourceUrl: "https://example.com/offline-direct", collectedAt: "2026-10-18T00:00:00Z", contentKind: "summary", content: "직접 자료 비공개 메모" });
  const rel = await api.send("POST", "/research/relations", { source: { type: "document", id: doc.body.id }, target: { type: "material", id: mat.body.id }, kind: "supports", description: "e2e 근거" });
  check("IP2. setup: materials + document->material relation", mat.status === 201 && mat2.status === 201 && rel.status === 201, `${mat.status} ${mat2.status} ${rel.status}`);
  await page.goto(U("/write/new/"));
  await main.getByLabel("제목").fill("오프라인 첫 글");
  check("IP2. W1: no slug input", (await main.getByLabel(/주소\(slug\)/).count()) === 0);
  await main.getByLabel("태그", { exact: true }).fill("오프라인");
  await main.getByLabel("태그", { exact: true }).press("Enter");
  // #44: 글 편집기에는 요약 입력이 없다(e2e-write WP3와 같은 현재 계약).
  check("IP2. #44: no summary input", (await main.getByRole("button", { name: "요약 추가(선택)" }).count()) === 0 && (await main.getByLabel("요약").count()) === 0);
  await main.getByRole("button", { name: "문서 연결" }).click();
  await main.getByLabel("연결할 문서 찾기").fill("글 바탕");
  await main.getByRole("button", { name: "글 바탕 문서 연결" }).click();
  const matBox = main.getByRole("region", { name: "바탕이 된 자료" });
  check("IP2. W3: real resolve adds the document's material", await appears(matBox.locator("li", { hasText: "글 바탕 자료" }).getByText("문서에서 자동 포함", { exact: false }), 20000), (await matBox.innerText()).slice(0, 300));
  await matBox.getByRole("button", { name: "자료 추가" }).click();
  await matBox.getByLabel("추가할 자료 찾기").fill("직접 고른");
  await matBox.getByRole("button", { name: "직접 고른 오프라인 자료 추가" }).click();
  check("IP2. W3: material added directly", await appears(matBox.locator("li", { hasText: "직접 고른 오프라인 자료" }).getByText("직접 추가")));
  await writeBody(["# 오프라인 본문", "첫 버전 문장"]);
  await main.getByText("초안 자동 저장됨").first().waitFor({ timeout: 20000 });
  await page.waitForURL(/[?&]draft=/, { timeout: 10000 }).catch(() => {});
  const draftId = new URL(page.url()).searchParams.get("draft");
  const d = draftId ? await api.get(`/research/post-drafts/${draftId}`) : null;
  check(
    "IP2. real API draft holds all post fields",
    d?.status === 200 &&
      d.body.slug === "" &&
      d.body.tags?.[0] === "오프라인" &&
      d.body.documentIds?.[0] === doc.body.id &&
      JSON.stringify(d.body.materialIds) === JSON.stringify([mat.body.id, mat2.body.id]) &&
      d.body.postId === null,
    JSON.stringify(d?.body ?? null).slice(0, 200)
  );
  check(
    "IP2. #32: real API accepted the canonical block document (server projection matches)",
    d?.body?.content?.format === "post-blocks" && d.body.content.blocks.map((b) => b.type).join(",") === "heading,paragraph" && d.body.textProjection === "오프라인 본문\n\n첫 버전 문장",
    JSON.stringify({ types: d?.body?.content?.blocks?.map((b) => b.type), projection: d?.body?.textProjection })
  );
  await page.reload();
  await main.getByLabel("제목").waitFor();
  check(
    "IP2. reload restores server draft (with materials)",
    (await main.getByLabel("제목").inputValue()) === "오프라인 첫 글" && (await appears(matBox.locator("li", { hasText: "직접 고른 오프라인 자료" }).getByText("직접 추가")))
  );
  await saveAndClose();
  await page.waitForURL(/\/write\/[0-9a-f-]{36}\//, { timeout: 20000 }).catch(() => {});
  const postId = /* #119 B2 경로형 */ new URL(page.url()).pathname.split("/").filter(Boolean).pop();
  const p1 = postId ? await api.get(`/research/posts/${postId}`) : null;
  const slug = p1?.body?.latestVersion?.slug ?? "";
  check(
    "IP2. commit: post v1 with server-generated slug and material sources, draft committed",
    p1?.status === 200 &&
      p1.body.latestVersion.number === 1 &&
      /^post-[0-9a-f]{32}$/.test(slug) &&
      JSON.stringify(p1.body.latestVersion.materialSources) === JSON.stringify([{ materialId: mat.body.id, documentIds: [doc.body.id] }, { materialId: mat2.body.id, documentIds: [] }]) &&
      (await api.get(`/research/post-drafts/${draftId}`)).body.state === "committed",
    JSON.stringify({ slug, sources: p1?.body?.latestVersion?.materialSources })
  );

  // 발행: 미리보기의 문서 제목 공개 안내 → 발행 → 익명 조회(문서 본문 비공개)
  const pub = main.getByRole("region", { name: "발행" });
  await pub.getByRole("button", { name: "미리보기", exact: true }).click();
  check("IP3. preview lists based-on documents (#119 F4)", await appears(pub.getByText("바탕이 된 참고 문서 (1)")));
  check("IP3. W3: preview lists public material title + URL", await appears(pub.getByText("글 바탕 자료 — https://example.com/offline-source")));
  await pub.getByRole("button", { name: "발행", exact: true }).click();
  check("IP3. published", await appears(pub.getByText("발행했습니다", { exact: false })));
  await anon.goto(U(`/posts/${slug}/`));
  await anon.locator("article h1").first().waitFor().catch(() => {});
  const pubText = await anon.locator("main").innerText();
  check("IP3. anonymous public post shows v1", pubText.includes("첫 버전 문장") && pubText.includes("오프라인 첫 글"));
  check("IP3. private based-on document hidden from readers (#119 F4)", !pubText.includes("글 바탕 문서") && !pubText.includes("비공개 바탕 본문"));
  check(
    "IP3. W3: based-on materials show linked title + domain only (#119 F3)",
    pubText.includes("글 바탕 자료") && pubText.includes("직접 고른 오프라인 자료") && (await anon.getByRole("link", { name: /^글 바탕 자료/ }).getAttribute("href")) === "https://example.com/offline-source" && !pubText.includes("비공개 메모")
  );
  const pubRes = await anon.request.get(U(`/api/public/posts/${slug}`));
  check(
    "IP3. public API revalidation headers (ETag + must-revalidate)",
    pubRes.status() === 200 && !!pubRes.headers()["etag"] && (pubRes.headers()["cache-control"] ?? "").includes("must-revalidate"),
    `${pubRes.status()} ${pubRes.headers()["cache-control"]}`
  );
  await anon.goto(U("/"));
  check("IP3. home lists the new post first", await appears(anon.locator("main article").first().getByText("오프라인 첫 글")));

  // 수정 → v2 → 현재 공개본 대비 diff → 재발행 → 발행 취소
  await main.getByRole("button", { name: "내용 수정" }).click();
  await writeBody(["# 오프라인 본문", "두 번째 버전 문장"]);
  // 이미지(#44): 본문 도구 막대의 '이미지 올리기'(파일 선택 → 원본 바이트 업로드 → 커서 위치에 이미지 블록). 표지 지정 UI는 없다.
  // 서버가 형식 검사·재인코딩한다.
  {
    const button = main.getByRole("toolbar", { name: "서식", exact: true }).getByRole("button", { name: "이미지 올리기" });
    const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 10000 }), button.click()]);
    await chooser.setFiles({ name: "offline.png", mimeType: "image/png", buffer: PNG });
  }
  check("IP4. image uploaded via real API (toolbar)", await appears(bodyBox().locator("figure[data-type=post-image]"), 20000));
  check("IP4. #44: no image panel or cover control", (await main.getByRole("region", { name: "이미지" }).count()) === 0 && (await main.getByRole("button", { name: "표지로" }).count()) === 0);
  const uploaded = (await api.get("/research/post-images")).body?.items?.[0];
  check("IP4. image url is canonical own path", !!uploaded && uploaded.url === `/api/media/post-images/${uploaded.id}` && uploaded.mimeType === "image/png", JSON.stringify(uploaded));
  await bodyBox().locator("figure[data-type=post-image] img").first().waitFor({ timeout: 20000 }).catch(() => {});
  check("IP4. #32: image block inserted by imageId", (await bodyBox().locator("figure[data-type=post-image] img").first().getAttribute("src").catch(() => null)) === uploaded?.url);
  await main.getByText("초안 자동 저장됨").first().waitFor({ timeout: 20000 });
  // #153 편집기에서 비교를 보고 한 번에 다시 발행한다
  const firstPublished = (await api.get(`/public/posts/${slug}`)).body.publishedAt;
  await main.getByRole("button", { name: "미리보기", exact: true }).click();
  await main.getByRole("button", { name: "현재 공개본과 비교" }).click();
  check("IP4. republish diff vs current publication", await appears(main.getByRole("region", { name: "미리보기" }).locator('[data-diff="add"]', { hasText: "두 번째 버전 문장" })));
  await main.getByRole("button", { name: "다시 발행", exact: true }).click();
  check("IP4. republished from the editor in one press", await appears(main.getByText("발행했습니다 · v2", { exact: false }), 20000));
  check("IP4. #153: v2 is public, first publication time kept", (await api.get(`/research/posts/${postId}`)).body.latestVersion.number === 2 && (await api.get(`/public/posts/${slug}`)).body.publishedAt === firstPublished);
  await anon.goto(U(`/posts/${slug}/`));
  check("IP4. anonymous sees v2", await appears(anon.getByText("두 번째 버전 문장")));
  await anon.locator("article .prose img").first().waitFor({ timeout: 20000 }).catch(() => {});
  const pubImgs = await anon.locator("article img").evaluateAll((els) => els.map((e) => [e.getAttribute("src"), e.complete && e.naturalWidth > 0]));
  check("IP4. anonymous: body image loads from real API (no cover, #44)", pubImgs.length === 1 && pubImgs.every(([src, loaded]) => src === uploaded?.url && loaded), JSON.stringify(pubImgs));
  const media = await anon.request.get(U(uploaded?.url ?? "/x"));
  check(
    "IP4. published image public with nosniff + revalidate",
    media.status() === 200 && media.headers()["x-content-type-options"] === "nosniff" && (media.headers()["cache-control"] ?? "").includes("must-revalidate"),
    `${media.status()} ${media.headers()["cache-control"]}`
  );

  // 발행 취소: 익명 404, 목록에서 빠짐
  await page.goto(U(`/write/${postId}/`));
  await pub.getByRole("button", { name: "발행 취소…" }).click();
  await pub.getByRole("button", { name: "발행 취소", exact: true }).click();
  check("IP8. unpublished", await appears(pub.getByText("발행을 취소했습니다", { exact: false })));
  await anon.goto(U(`/posts/${slug}/`));
  check("IP8. anonymous 404 after unpublish", await appears(anon.getByText("글을 찾을 수 없습니다")));
  check("IP8. public API 404", (await anon.request.get(U(`/api/public/posts/${slug}`))).status() === 404);
  check("IP8. image no longer public after unpublish", (await anon.request.get(U(uploaded?.url ?? "/x"))).status() === 404);
  await anonCtx.close();
}

// CM. #137 본문 댓글: 선택 → 저장 → 새로고침 → 새 버전의 위치 → 답글·해결·삭제 → 공개 화면에 없음
try {
  const block = (...runs) => ({ id: crypto.randomUUID(), type: "paragraph", runs, align: "left" });
  const run = (text, marks = []) => ({ text, marks });
  const P1 = block(run("실제 서버에 저장한 😀 이모지 문장을 고른다."));
  const P2 = block(run("여러 블록은 "), run("굵은 😀 글자", ["bold"]), run("에서 시작한다."));
  const P3 = block(run("다음 문단에서 끝난다."));
  const P4 = block(run("댓글이 없는 문단이다."));
  const draft = await api.send("POST", "/research/post-drafts", {
    title: "본문 표시 확인", content: { format: "post-blocks", version: 1, blocks: [P1, P2, P3, P4] },
    description: "", tags: [], coverImageId: null, documentIds: [], materialIds: [],
  });
  const saved = await api.send("POST", `/research/post-drafts/${draft.body.id}/commit`, { expectedDraftRevision: draft.body.revision });
  const postId = saved.body?.post?.id;
  if (!postId) throw new Error(`post not saved: ${draft.status} ${saved.status} ${JSON.stringify(saved.body)}`);

  const view = main.locator(".post-body:not(.ProseMirror)").first();
  const panel = page.getByRole("region", { name: "댓글", exact: true });
  const composer = page.getByRole("region", { name: "새 댓글" });
  // #139 버전 기록에서 펼친 v1의 댓글과 본문
  const oldPanel = page.getByRole("region", { name: "v1 댓글", exact: true });
  const oldView = main.locator("#version-history .post-body");
  const openV1 = async () => {
    await main.getByRole("button", { name: /^v1 / }).click();
    await oldPanel.waitFor({ timeout: 20000 });
  };
  const cardOf = (c, root = oldPanel) => root.locator(`#comment-${c.id}`);
  const comments = async () => (await api.get(`/research/posts/${postId}/comments`)).body;
  const commentOf = async (text) => (await comments()).items.find((c) => c.body === text);
  const squash = (t) => t.replace(/\s+/g, "");
  const marked = async (c, root = view) => squash((await root.locator(`mark[data-comments~="${c.id}"]`).allInnerTexts()).join(""));
  const until = async (fn, timeout = 20000) => {
    for (const end = Date.now() + timeout; ; await new Promise((r) => setTimeout(r, 200))) {
      if (await fn().catch(() => false)) return true;
      if (Date.now() > end) return false;
    }
  };
  const open = async () => {
    await page.goto(U(`/write/${postId}/`));
    await view.locator(`[data-leaf="${P1.id}"]`).waitFor({ timeout: 20000 });
  };
  /** 블록 안 words의 첫 글자 왼쪽(start) 또는 마지막 글자 오른쪽(end)의 화면 좌표. 양 끝은 이모지가 아니어야 한다. */
  const at = (id, words, side, scroll) =>
    view.locator(`[data-leaf="${id}"]`).evaluate((el, [words, side, scroll]) => {
      if (scroll) el.scrollIntoView({ block: "center" });
      const found = el.textContent.indexOf(words);
      if (found < 0) throw new Error(`not in block: ${words}`);
      let left = side === "start" ? found : found + words.length - 1;
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; left -= n.length, n = walk.nextNode()) {
        if (left >= n.length) continue;
        const range = document.createRange();
        range.setStart(n, left);
        range.setEnd(n, left + 1);
        const b = range.getBoundingClientRect();
        return { x: side === "start" ? b.left + 1 : b.right - 1, y: b.top + b.height / 2 };
      }
      throw new Error("outside block");
    }, [words, side, scroll]);
  /** from 블록의 첫 낱말부터 to 블록의 마지막 낱말까지 마우스로 끌어 고르고 댓글을 단다. */
  async function comment([fromId, first], [toId, last], text) {
    const b = await at(toId, last, "end", true);
    const a = await at(fromId, first, "start", false);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 5 });
    await page.mouse.move(b.x, b.y, { steps: 5 });
    await page.mouse.up();
    // #148 넓은 화면에서는 버튼 없이 고른 글자 옆에 입력칸이 나온다
    await composer.getByLabel("댓글").fill(text);
    await composer.getByRole("button", { name: "댓글 달기" }).click();
    await panel.locator(".comment-card", { hasText: text }).waitFor({ timeout: 20000 });
    return commentOf(text);
  }
  /** 편집기에서 한 줄 문단의 글자를 모두 바꾸고 새 버전으로 저장한다. */
  async function rewrite(from, to) {
    await main.getByRole("button", { name: "내용 수정" }).click();
    await bodyBox().waitFor({ timeout: 20000 });
    await bodyBox().locator("p", { hasText: from }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Home");
    await page.keyboard.type(to);
    await main.getByText("초안 자동 저장됨").first().waitFor({ timeout: 20000 });
    await saveAndClose();
    const { latestVersion } = (await api.get(`/research/posts/${postId}`)).body;
    return { number: latestVersion.number, blocks: latestVersion.content.blocks.map((b) => [b.id, (b.runs ?? []).map((r) => r.text).join("")]) };
  }
  const place = (c) => JSON.stringify({ anchor: c?.anchor, position: c?.position });

  await open();
  const one = await comment([P1.id, "저장한"], [P1.id, "이모지"], "이모지 댓글");
  check("CM1. emoji: the server accepts the quote and code point offsets", one.anchor.quote === "저장한 😀 이모지" && one.anchor.start.offset === 7 && one.anchor.end.offset === 16 && one.position.state === "same", place(one));
  const many = await comment([P2.id, "굵은"], [P3.id, "문단"], "여러 블록 댓글");
  check("CM1. several blocks joined by a line break", many.anchor.quote === "굵은 😀 글자에서 시작한다.\n다음 문단" && many.position.state === "same", place(many));
  await open();
  const both = async (root = view) => (await marked(one, root)) === squash(one.anchor.quote) && (await marked(many, root)) === squash(many.anchor.quote);
  check("CM1. same places after reload", await until(() => both()), `${await marked(one)} / ${await marked(many)}`);

  const v2 = await rewrite("댓글이 없는 문단이다.", "댓글이 없는 문단을 고쳤다.");
  check("CM2. v2: another block edited, block ids kept by the editor", v2.number === 2 && JSON.stringify(v2.blocks.map(([id]) => id)) === JSON.stringify([P1.id, P2.id, P3.id, P4.id]) && v2.blocks[3][1] === "댓글이 없는 문단을 고쳤다.", JSON.stringify(v2));
  const onlyOnV1 = async () => (await panel.count()) === 0 && (await view.locator("mark").count()) === 0 && (await comments()).items.every((c) => c.anchor.versionNumber === 1);
  check("CM2. v2: no v1 comments in the body or beside it", await until(onlyOnV1), (await comments()).items.map(place).join(" "));
  const v3 = await rewrite("실제 서버에 저장한", "완전히 다른 내용으로 바꾼다.");
  check("CM2. v3: the commented text edited, block id kept", v3.number === 3 && JSON.stringify(v3.blocks[0]) === JSON.stringify([P1.id, "완전히 다른 내용으로 바꾼다."]), JSON.stringify(v3));
  check("CM2. v3: still none", await until(onlyOnV1));
  // #141 고쳤다가 되돌린 초안을 실제 서버에 저장: 버전은 그대로, 초안은 남지 않는다
  await main.getByRole("button", { name: "내용 수정" }).click();
  await bodyBox().waitFor({ timeout: 20000 });
  await bodyBox().locator("p", { hasText: "완전히 다른 내용으로 바꾼다." }).click();
  await page.keyboard.press("End");
  await page.keyboard.type("Z");
  const draftNow = async () => (await api.get(`/research/posts/${postId}/draft`)).body.draft;
  const drafted = await until(async () => JSON.stringify((await draftNow())?.content ?? "").includes("Z"));
  await page.keyboard.press("Backspace");
  await main.getByRole("button", { name: "임시저장", exact: true }).click();
  const told = await appears(main.getByText("바뀐 내용이 없어 새 버전을 만들지 않았습니다."), 20000);
  const kept = (await api.get(`/research/posts/${postId}`)).body.latestVersion;
  check("CM2. undone edit: the note, still v3, no draft", drafted && told && kept.number === 3 && (await draftNow()) === null, JSON.stringify([drafted, told, kept.number]));
  await main.getByRole("button", { name: /^편집 닫기/ }).click();
  await main.getByRole("button", { name: "내용 수정" }).waitFor({ timeout: 20000 });
  check("CM2. v1 row shows two open comments", await appears(main.getByRole("button", { name: /^v1 / }).getByText("열린 댓글 2")));
  await openV1();
  check("CM2. v1: both comments where they were written", (await until(() => both(oldView))) && (await oldPanel.locator(".comment-card").count()) === 2, `${await marked(one, oldView)} / ${await marked(many, oldView)}`);

  await cardOf(many).getByRole("button", { name: "답글", exact: true }).click();
  await cardOf(many).getByRole("textbox", { name: "답글", exact: true }).fill("실제 서버 답글");
  // 저장은 됐지만 응답을 잃은 뒤 목록을 오갔다 다시 보낸다: 서버가 같은 요청으로 알아본다
  const lose = async (r) => {
    await r.fetch();
    await r.abort();
  };
  await page.route("**/replies", lose);
  await cardOf(many).getByRole("button", { name: "답글 달기" }).click();
  check("CM3. lost response is reported", await appears(cardOf(many).getByRole("alert")));
  await page.unroute("**/replies", lose);
  await oldPanel.getByRole("button", { name: /^해결됨/ }).click();
  await oldPanel.getByRole("button", { name: /^열림/ }).click();
  await cardOf(many).getByRole("button", { name: "답글 달기" }).click();
  const shownReply = await appears(cardOf(many).getByRole("list", { name: "답글" }).getByText("실제 서버 답글"));
  const { replies } = await commentOf("여러 블록 댓글");
  check("CM3. retried after switching lists: one reply stored", shownReply && replies.length === 1 && replies[0].author === "human", JSON.stringify(replies));
  await cardOf(many).getByRole("button", { name: "해결", exact: true }).click();
  check("CM3. resolved: out of the open list and the body", await until(async () => (await cardOf(many).count()) === 0 && (await marked(many, oldView)) === "" && (await commentOf("여러 블록 댓글")).state === "resolved"));
  await oldPanel.getByRole("button", { name: /^해결됨/ }).click();
  await cardOf(many).getByRole("button", { name: "다시 열기" }).click();
  check("CM3. reopened", await until(async () => (await commentOf("여러 블록 댓글")).state === "open"));
  await oldPanel.getByRole("button", { name: /^열림/ }).click();
  check("CM3. marked again with its reply", (await until(async () => (await marked(many, oldView)) === squash(many.anchor.quote))) && (await appears(cardOf(many).getByText("실제 서버 답글"))));

  const pub = main.getByRole("region", { name: "발행" });
  await pub.getByRole("button", { name: "발행", exact: true }).click();
  check("CM4. published with open comments", await appears(pub.getByText("발행했습니다", { exact: false })));
  await open();
  const live = await comment([P4.id, "문단을"], [P4.id, "고쳤다"], "발행 중 댓글");
  check("CM4. commented while published", live.anchor.versionNumber === 3 && (await panel.locator(".comment-card").count()) === 1, place(live));
  const slug = (await api.get(`/research/posts/${postId}`)).body.publication.slug;
  const readers = await browser.newContext();
  const reader = await readers.newPage();
  await reader.goto(U(`/posts/${slug}/`));
  check("CM4. public page shows the post", await appears(reader.getByText("완전히 다른 내용으로 바꾼다.")));
  const secrets = [one, many, live].flatMap((c) => [c.id, c.body]).concat("실제 서버 답글");
  const leaks = (text) => secrets.filter((s) => text.includes(s));
  const html = await reader.content();
  check("CM4. public page has no comments, marks or comment buttons", leaks(html).length === 0 && (await reader.locator("[data-leaf], [data-comments], .comment-mark, .comment-button, .comment-card").count()) === 0, leaks(html).join(", "));
  const [listing, detail] = [await reader.request.get(U("/api/public/posts")), await reader.request.get(U(`/api/public/posts/${slug}`))];
  const publicBody = (await listing.text()) + (await detail.text());
  check("CM4. public API has no comments", listing.ok() && detail.ok() && publicBody.includes("완전히 다른 내용으로 바꾼다.") && leaks(publicBody).length === 0, `${listing.status()} ${detail.status()} ${leaks(publicBody).join(", ")}`);
  check("CM4. comments need a signed-in owner", [401, 403, 404].includes((await reader.request.get(U(`/api/research/posts/${postId}/comments`))).status()));
  await readers.close();

  await openV1();
  await cardOf(many).getByRole("button", { name: "삭제", exact: true }).click();
  check("CM5. deleted with its reply", await until(async () => (await cardOf(many).count()) === 0 && (await marked(many, oldView)) === "" && !(await commentOf("여러 블록 댓글"))));
  await open();
  await openV1();
  check("CM5. still gone after reload, the others remain on their versions", (await appears(cardOf(live, panel))) && (await cardOf(one).count()) === 1 && (await cardOf(many).count()) === 0);
} catch (e) {
  check("CM. comment scenario finished", false, e.stack ?? String(e));
}

check("console has no errors", consoleErrors.length === 0, consoleErrors.join(" | "));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\nRESULT ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
