// 실제 API 통합 화면 검증: back의 격리 fixture(backend/compose.m3-integration.yml)에서
// 실제 FastAPI/PostgreSQL/Traefik + front web을 브라우저로 확인한다. 모의 API 제어(__mock)를 쓰지 않는다.
// GitHub는 fixture provider다.
// 계정 승인은 운영자 명령이라 live.sh가 /shared/<name>.id를 읽어 승인한 뒤 /shared/<name>.ok를 만든다.
import { chromium } from "playwright";
import fs from "node:fs/promises";

const ORIGIN = process.env.ORIGIN ?? "http://127.0.0.1:18100";
const BASE = process.env.BASE_PATH ?? "";
const SHARED = process.env.SHARED ?? "/shared";
const U = (p) => `${ORIGIN}${BASE}${p}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
async function appears(locator, timeout = 10000) {
  try {
    await locator.first().waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}

const browser = await chromium.launch();
const consoleErrors = [];
const externalHosts = new Set();

async function newPage() {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text());
  });
  page.on("request", (req) => {
    const h = new URL(req.url()).host;
    if (h !== new URL(ORIGIN).host) externalHosts.add(h);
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

// 로그인 → fixture githubId 공유 → 운영자 승인 대기 → 같은 browser로 재로그인(승인 시 기존 session 폐기)
async function approvedAccount(name, page) {
  let meRes = await page.request.get(U("/api/auth/me"));
  if (meRes.status() !== 200) {
    await signIn(page);
    meRes = await page.request.get(U("/api/auth/me"));
  }
  const me = await meRes.json();
  await fs.writeFile(`${SHARED}/${name}.id`, me.user.githubId);
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      await fs.access(`${SHARED}/${name}.ok`);
      break;
    } catch {
      if (Date.now() > deadline) throw new Error(`approval for ${name} timed out`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  // 승인 명령은 기존 session을 폐기한다. 같은 browser(같은 provider identity)로 다시 로그인한다.
  const revoked = (await page.request.get(U("/api/auth/me"))).status();
  check(`${name}. approval revoked previous session`, revoked === 401, `status ${revoked}`);
  await signIn(page);
  const after = await (await page.request.get(U("/api/auth/me"))).json();
  check(`${name}. same provider identity after re-login`, after.user.githubId === me.user.githubId);
  return after.user;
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
        headers: { Origin: ORIGIN, "X-CSRF-Token": await csrf(), "Idempotency-Key": crypto.randomUUID() },
      });
      return { status: r.status(), body: await r.json().catch(() => null) };
    },
  };
}

const A = await newPage();
const page = A.page;
const main = page.locator("main");
const api = apiClient(page);

// L0. 상태 화면(#94: 관리자만). 비로그인에게는 안내만 보이고, API·연구 health는 API로 직접 확인한다.
{
  await page.goto(U("/status/"));
  check("L0. status page admin-only for anonymous", await appears(page.getByText("서비스 상태는 관리자만 볼 수 있습니다.")));
  const health = await page.request.get(U("/api/health"));
  check("L0. API health 200", health.status() === 200, String(health.status()));
  const rh = await page.request.get(U("/api/research/health"));
  check("L0. research health 200", rh.status() === 200, String(rh.status()));
}

// L1. 비로그인
await page.goto(U("/research/"));
check("L1. logged out asks login", await appears(main.getByText("로그인이 필요합니다")));

// L2. 로그인했지만 승인 전: 서버 403 forbidden을 그대로 안내
await signIn(page);
await page.goto(U("/research/"));
check("L2. unapproved -> forbidden notice", await appears(main.getByText("이 기능을 이용할 권한이 없습니다")));

// L3. 승인 후 자료 생성 + 안전한 Markdown 표시
const userA = await approvedAccount("A", page);
check("L3. account approved by operator", userA.isApproved === true, `${userA.role}/${userA.isApproved}`);
const unsafe = [
  "첫 번째 내용",
  "",
  "[안전 링크](https://example.com/x) [나쁜 링크](javascript:alert(1))",
  "",
  '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>',
  "",
  "![외부 이미지](https://tracker.invalid/pixel.png)",
].join("\n");
await page.goto(U("/research/material/new/"));
await main.getByLabel("제목").fill("실물 자료 A");
await main.getByLabel("출처 URL").fill("https://example.com/a");
await main.getByLabel("내용").fill(unsafe);
await main.getByRole("button", { name: "자료 저장" }).click();
await page.waitForURL(/\/research\/material\/[0-9a-f-]{36}\//);
const materialAUrl = page.url();
const materialAId = /* #119 B2 경로형 */ new URL(materialAUrl).pathname.split("/").filter(Boolean).pop();
check("L3. created via real API", await appears(main.getByRole("heading", { name: "실물 자료 A" })));
const prose = main.locator(".prose").first();
await prose.waitFor();
check("L3. stored Markdown preserved verbatim", (await api.get(`/research/materials/${materialAId}`)).body?.content === unsafe);
check("L3. safe link kept", (await prose.getByRole("link", { name: "안전 링크" }).getAttribute("href")) === "https://example.com/x");
check("L3. javascript: link not rendered", (await prose.locator('a[href^="javascript"]').count()) === 0);
check("L3. raw HTML not rendered", (await prose.locator("img, script").count()) === 0 && (await page.evaluate(() => window.__xss)) === undefined);

// L4. 수정 = 새 버전, 이전 버전 열람
await main.getByRole("button", { name: "내용 수정" }).click();
await main.getByLabel("내용").fill("두 번째 내용");
await main.getByRole("button", { name: "새 버전으로 저장" }).click();
await main.getByRole("button", { name: "내용 수정" }).waitFor();
check("L4. v2 shown", await appears(main.locator(".prose").getByText("두 번째 내용")));
check("L4. header v2", (await main.locator("header").innerText()).includes("v2"));
await main.getByRole("button", { name: /v1\s/ }).click();
check("L4. v1 snapshot readable", await appears(main.getByText("첫 번째 내용")));

// 준비: 자료 B, 문서 D (실제 API)
const matB = await api.send("POST", "/research/materials", {
  title: "실물 자료 B",
  sourceUrl: "https://example.com/b",
  collectedAt: new Date().toISOString(),
  contentKind: "summary",
  content: "B 내용",
});
const docD = await api.send("POST", "/research/documents", { title: "실물 문서 D", content: "# D 본문" });
check("setup. B/D created", matB.status === 201 && docD.status === 201, `${matB.status} ${docD.status}`);

// L5. 관계
await page.goto(materialAUrl);
await main.getByRole("combobox", { name: /연결할 (자료|문서) 찾기/ }).fill("실물 자료 B");
await main.getByRole("option", { name: "실물 자료 B", exact: true }).click(); // #119 J2 검색형 콤보박스
// #105 관계 유형은 실제 API의 어휘(GET /research/relation-kinds)에서 온다.
await main.getByLabel("관계 유형").selectOption("same_topic");
await main.getByLabel("연결한 이유").fill("같은 사건을 다룬다");
await main.getByRole("button", { name: "관계 추가" }).click();
check("L5. undirected relation via real API", await appears(main.getByRole("link", { name: "실물 자료 B" })));
check("L5. undirected relation grouped as neutral", await appears(main.getByRole("group", { name: "중립" }).getByText("같은 주제", { exact: true })));
const docUrl = U(`/research/document/${docD.body.id}/`);
await page.goto(docUrl);
await main.getByRole("combobox", { name: /연결할 (자료|문서) 찾기/ }).fill("실물 자료 A");
await main.getByRole("option", { name: "실물 자료 A", exact: true }).click(); // #119 J2 검색형 콤보박스
await main.getByLabel("관계 유형").selectOption("supports");
await main.getByLabel("연결한 이유").fill("문서의 주장 근거");
// 근거 위치: 실제 버전 ID로 저장되고 버전 번호와 함께 돌아온다.
await main.getByRole("button", { name: "+ 근거 위치 추가" }).click();
await main.getByLabel("근거 1 항목").selectOption({ label: "대상: 실물 자료 A" });
await main.getByLabel("근거 1 버전").locator("option", { hasText: "(최신)" }).waitFor({ state: "attached" });
await main.getByLabel("근거 1 위치").fill("p.3");
await main.getByRole("button", { name: "관계 추가" }).click();
check("L5. document→material relation", await appears(main.getByRole("link", { name: "실물 자료 A" })));
check("L5. evidence locator returned by real API", await appears(main.getByRole("list", { name: "근거 위치" }).getByText("p.3", { exact: false })));
await page.goto(materialAUrl);
check("L5. incoming relation reads inverse on material", await appears(main.getByRole("group", { name: "지지·확장" }).getByText("지지받음", { exact: true })));

// L6. 동시 수정 충돌(실제 expectedVersion)
await main.getByRole("button", { name: "내용 수정" }).click();
await main.getByLabel("내용").fill("UI 쪽 수정");
{
  const cur = (await api.get(`/research/materials/${materialAId}`)).body;
  const r = await api.send("PATCH", `/research/materials/${materialAId}`, {
    title: cur.title,
    sourceUrl: cur.sourceUrl,
    collectedAt: cur.collectedAt,
    contentKind: cur.contentKind,
    content: "다른 곳의 수정",
    expectedVersion: cur.version,
  });
  check("setup. external PATCH 200", r.status === 200, String(r.status));
}
{
  const conflictResponse = page.waitForResponse((response) =>
    response.url() === U(`/api/research/materials/${materialAId}`) && response.request().method() === "PATCH"
  );
  await main.getByRole("button", { name: "새 버전으로 저장" }).click();
  const response = await conflictResponse;
  const body = await response.json();
  check(
    "L6. real PATCH rejects stale version with 409 resource_version",
    response.status() === 409 && body.error?.code === "conflict" && body.error?.details?.reason === "resource_version",
    `status ${response.status()}, code ${body.error?.code}, reason ${body.error?.details?.reason}`
  );
}
check("L6. resource_version guidance shown", await appears(main.getByText("다른 곳에서 새 버전을 저장했습니다. 최신 내용을 불러와 비교한 뒤 다시 저장하세요.", { exact: false })));
check("L6. draft preserved", (await main.getByLabel("내용").inputValue()) === "UI 쪽 수정");
check("L6. rejected write preserves the newer server content", (await api.get(`/research/materials/${materialAId}`)).body?.content === "다른 곳의 수정");
await main.getByRole("button", { name: /최신 내용 다시 불러오기/ }).click();
await page.waitForTimeout(1000);
await main.getByRole("button", { name: "새 버전으로 저장" }).click();
await main.getByRole("button", { name: "내용 수정" }).waitFor();
check("L6. save after reload succeeds", await appears(main.locator(".prose").getByText("UI 쪽 수정")));

// L7. 응답 유실 후 재시도: 실제 Idempotency-Key replay로 1건만 생성
{
  const countDocs = async () => (await api.get("/research/documents?limit=100")).body.items.length;
  const before = await countDocs();
  await page.goto(U("/research/document/new/"));
  await main.getByLabel("제목").fill("실물 재시도 문서");
  await main.getByLabel("본문").fill("본문");
  let dropped = false;
  const keys = [];
  // #22: 새 문서는 서버 초안 commit으로 만든다.
  await page.route("**/api/research/document-drafts/*/commit", async (route) => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (!dropped) {
      dropped = true;
      await route.fetch();
      return route.abort();
    }
    return route.continue();
  });
  await main.getByRole("button", { name: "문서 저장" }).click();
  check("L7. lost response shows failure", await appears(main.getByText("서버에 연결할 수 없습니다")));
  await main.getByRole("button", { name: "문서 저장" }).click();
  await page.waitForURL(/\/research\/document\/[0-9a-f-]{36}\//);
  await page.unroute("**/api/research/document-drafts/*/commit");
  check("L7. same key reused", keys.length === 2 && keys[0] === keys[1], JSON.stringify(keys));
  check("L7. exactly one document created", (await countDocs()) === before + 1);
}

// L8. 공개(확정 정책, 실제 API): 미리보기에 글→자료 직접 연결만(자료↔자료 간접 연결 제외) → 공개 → 방문자 열람
//     → 수정 후 재공개 시 최신 공개본만, 이전 release ID 404
const publishButton = () => main.getByRole("button", { name: /글과 참고 자료 \d+개 공개/ });
await page.goto(docUrl);
await main.getByRole("button", { name: "공개하기" }).click();
await publishButton().waitFor();
{
  const preview = await main.locator("section").filter({ has: page.getByRole("heading", { name: "함께 공개될 참고 자료" }) }).last().innerText();
  check("L8. real preview lists direct material", preview.includes("실물 자료 A"));
  check("L8. real preview excludes indirect material", !preview.includes("실물 자료 B"));
  check("L8. real preview count 1", (await publishButton().innerText()).includes("1개"));
}
await publishButton().click();
check("L8. published via real API", await appears(main.getByText("공개 중", { exact: true })));
const publicUrl = U(`/public/document/${docD.body.id}/`);
{
  const V = await newPage();
  await V.page.goto(publicUrl);
  const vm = V.page.locator("main");
  check("L8. visitor reads public document", await appears(vm.getByRole("heading", { name: "실물 문서 D", exact: true })));
  const t = await vm.innerText();
  check("L8. direct material public, indirect not", t.includes("실물 자료 A") && !t.includes("실물 자료 B"));
  await vm.getByText("저장된 내용 보기").first().click();
  check("L8. public material stored content shown", await appears(vm.locator(".prose").nth(1)));
  // #124: 공개 문서에 '이 문서로 대화하기'가 없다.
  check("L8. no conversation start on the public document", (await vm.getByText("이 문서로 대화하기").count()) === 0 && (await vm.getByLabel("새 대화 제목").count()) === 0);
  const first = (await api.get(`/research/documents/${docD.body.id}`)).body;
  const firstRelease = first.publication.id;
  const r = await api.send("PATCH", `/research/documents/${docD.body.id}`, { title: "실물 문서 D", content: "# D 두 번째 공개본", expectedVersion: first.version });
  check("setup. document edited", r.status === 200, String(r.status));
  await page.goto(docUrl);
  await main.getByRole("button", { name: "새 내용으로 다시 공개" }).click();
  // ‘공개 중’은 다시 공개 전부터 보이므로, 새 공개 POST 응답이 온 뒤에 방문자 화면을 새로 고친다.
  const republished = page.waitForResponse(
    (res) => res.request().method() === "POST" && /\/api\/research\/documents\/[^/]+\/publications$/.test(new URL(res.url()).pathname)
  );
  await publishButton().click();
  const republishRes = await republished;
  check("L8. republish accepted by real API", republishRes.ok(), String(republishRes.status()));
  await main.getByText("공개 중", { exact: true }).waitFor();
  await V.page.reload();
  check("L8. readers see latest release only", await appears(vm.getByText("D 두 번째 공개본")));
  const old = await V.page.request.get(U(`/api/public/releases/${firstRelease}`));
  check("L8. previous release id -> 404 (real)", old.status() === 404, String(old.status()));
  await V.context.close();
}

// L8c. 공개 중 문서를 보관해도 철회할 수 있다(리뷰 F1): 보관 → 철회 버튼 유지 → 철회 → 익명 404
{
  const g = await api.send("POST", "/research/documents", { title: "실물 보관 공개 문서", content: "보관 공개 본문" });
  const gid = g.body.id;
  const pvG = (await api.get(`/research/documents/${gid}/publication-preview`)).body;
  const pubG = await api.send("POST", `/research/documents/${gid}/publications`, { versionId: pvG.versionId, expectedVersion: pvG.expectedVersion, previewToken: pvG.previewToken });
  check("L8c. setup published", pubG.status === 201, String(pubG.status));
  await page.goto(U(`/research/document/${gid}/`));
  await main.getByRole("button", { name: "보관", exact: true }).click();
  await main.getByText("보관한 문서입니다").waitFor();
  check("L8c. archived+published still offers withdraw", await appears(main.getByRole("button", { name: "공개 철회" })));
  check("L8c. archived doc cannot be republished", (await main.getByRole("button", { name: /다시 공개|공개하기/ }).count()) === 0);
  const anonBefore = await (await browser.newContext()).request.get(U(`/api/public/documents/${gid}`));
  check("L8c. still public while archived", anonBefore.status() === 200, String(anonBefore.status()));
  await main.getByRole("button", { name: "공개 철회" }).click();
  check("L8c. withdrawn", await appears(main.getByText("비공개 문서입니다")));
  const anonCtx = await browser.newContext();
  const anonAfter = await anonCtx.request.get(U(`/api/public/documents/${gid}`));
  check("L8c. anonymous public read 404 after withdraw", anonAfter.status() === 404, String(anonAfter.status()));
  await anonCtx.close();
  const own = await api.get(`/research/documents/${gid}`);
  check("L8c. owner record preserved after withdraw", own.status === 200 && own.body.archived === true && own.body.publication === null && own.body.content === "보관 공개 본문");
}

// L8d. 보관 자료의 직접 관계 2개 해제 중 두 번째만 503 → 미리보기 재조회 → 남은 관계만 같은 key로 재시도(리뷰 F2)
{
  const h = await api.send("POST", "/research/documents", { title: "실물 연결 정리 문서", content: "본문" });
  const x = await api.send("POST", "/research/materials", {
    title: "실물 보관 자료 X",
    sourceUrl: "https://example.com/x",
    collectedAt: new Date().toISOString(),
    contentKind: "summary",
    content: "X 내용",
  });
  for (const kind of ["supports", "uses_data"]) {
    await api.send("POST", "/research/relations", {
      source: { type: "document", id: h.body.id },
      target: { type: "material", id: x.body.id },
      kind,
      description: "e2e 근거",
    });
  }
  await api.send("DELETE", `/research/materials/${x.body.id}`, { expectedVersion: x.body.version });
  await page.goto(U(`/research/document/${h.body.id}/`));
  await main.getByRole("button", { name: "공개하기" }).click();
  await main.getByText("보관됨").waitFor();
  const deletes = [];
  let n = 0;
  await page.route("**/api/research/relations/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    n += 1;
    deletes.push({ path: new URL(route.request().url()).pathname, key: route.request().headers()["idempotency-key"] });
    if (n === 2) {
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "not_ready", message: "Service is not ready" } }) });
    }
    return route.continue();
  });
  await main.getByRole("button", { name: "이 글과의 연결 해제" }).click();
  check("L8d. partial failure shown", await appears(main.getByText("연결을 해제하지 못했습니다")));
  await main.getByRole("button", { name: "이 글과의 연결 해제" }).click();
  check("L8d. retry clears remaining relation", await appears(main.getByRole("button", { name: "글과 참고 자료 0개 공개" })));
  check("L8d. publish no longer blocked", await main.getByRole("button", { name: "글과 참고 자료 0개 공개" }).isEnabled());
  await page.unroute("**/api/research/relations/*");
  check(
    "L8d. retry targeted only the failed relation with its original key",
    deletes.length === 3 && deletes[2].path === deletes[1].path && deletes[2].key === deletes[1].key && deletes[0].path !== deletes[1].path,
    JSON.stringify(deletes.map((d) => d.path.split("/").pop().slice(0, 8) + ":" + d.key.slice(0, 8)))
  );
}

// L8e. 두 번째 DELETE 503 + 이어지는 미리보기 재조회도 503 → 오래된 목록에서도 완료한 관계는 건너뛰고 실패 관계만 같은 key로(리뷰 F2 잔여)
{
  const h = await api.send("POST", "/research/documents", { title: "실물 재조회 실패 문서", content: "본문" });
  const x = await api.send("POST", "/research/materials", {
    title: "실물 보관 자료 Y",
    sourceUrl: "https://example.com/y",
    collectedAt: new Date().toISOString(),
    contentKind: "summary",
    content: "Y 내용",
  });
  for (const kind of ["supports", "uses_data"]) {
    await api.send("POST", "/research/relations", {
      source: { type: "document", id: h.body.id },
      target: { type: "material", id: x.body.id },
      kind,
      description: "e2e 근거",
    });
  }
  await api.send("DELETE", `/research/materials/${x.body.id}`, { expectedVersion: x.body.version });
  await page.goto(U(`/research/document/${h.body.id}/`));
  await main.getByRole("button", { name: "공개하기" }).click();
  await main.getByText("보관됨").waitFor();
  const deletes = [];
  let n = 0;
  let failNextPreview = false;
  await page.route("**/api/research/relations/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    n += 1;
    deletes.push({ path: new URL(route.request().url()).pathname, key: route.request().headers()["idempotency-key"] });
    if (n === 2) {
      failNextPreview = true;
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "not_ready", message: "Service is not ready" } }) });
    }
    return route.continue();
  });
  await page.route("**/api/research/documents/*/publication-preview*", async (route) => {
    if (failNextPreview) {
      failNextPreview = false;
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "not_ready", message: "Service is not ready" } }) });
    }
    return route.continue();
  });
  await main.getByRole("button", { name: "이 글과의 연결 해제" }).click();
  check("L8e. delete failure shown", await appears(main.getByText("연결을 해제하지 못했습니다")));
  check("L8e. preview refresh failure shown, last preview kept", await appears(main.getByText("최신 미리보기를 불러오지 못했습니다")) && (await main.getByText("보관됨").count()) > 0);
  await main.getByRole("button", { name: "이 글과의 연결 해제" }).click();
  check("L8e. retry clears remaining relation", await appears(main.getByRole("button", { name: "글과 참고 자료 0개 공개" })));
  await page.unroute("**/api/research/relations/*");
  await page.unroute("**/api/research/documents/*/publication-preview*");
  check(
    "L8e. stale list: completed relation skipped, failed relation resent with original key",
    deletes.length === 3 && deletes[2].path === deletes[1].path && deletes[2].key === deletes[1].key && deletes[0].path !== deletes[1].path,
    JSON.stringify(deletes.map((d) => d.path.split("/").pop().slice(0, 8) + ":" + d.key.slice(0, 8)))
  );
}

// LW. #22 실제 API(0005_writing): 서버 초안 자동 저장·새로고침 복구·명시 저장, 다른 곳 저장 뒤 비교해야 저장, 버리기
{
  const created = await api.send("POST", "/research/documents", { title: "실물 편집 문서", content: "실물 원래 본문\n" });
  check("LW. setup: document", created.status === 201, String(created.status));
  const id = created.body.id;
  const draftOf = async () => (await api.get(`/research/documents/${id}/draft`)).body?.draft ?? null;
  await page.goto(U(`/research/document/${id}/`));
  await main.getByRole("button", { name: "내용 수정" }).click();
  await main.getByLabel("본문").fill("실물 자동 저장 초안");
  check("LW. autosave saved", await appears(main.getByText("초안 자동 저장됨"), 10000));
  const d = await draftOf();
  const head = (await api.get(`/research/documents/${id}`)).body;
  check("LW. real draft, no version", d?.content === "실물 자동 저장 초안" && d?.state === "active" && head.latestVersion.number === 1, JSON.stringify({ d, n: head.latestVersion.number }));
  await page.reload();
  await main.getByRole("button", { name: "초안 이어서 편집" }).click();
  check("LW. reload restores real draft", (await main.getByLabel("본문").inputValue()) === "실물 자동 저장 초안");
  // 다른 곳(직접 HTTP 저장)에서 문서가 바뀜 → 명시 저장은 비교 뒤에만
  const ext = await api.send("PATCH", `/research/documents/${id}`, { title: head.title, content: "실물 외부 수정", expectedVersion: head.version });
  check("setup. external PATCH 200", ext.status === 200, String(ext.status));
  await main.getByRole("button", { name: "새 버전으로 저장" }).click();
  check("LW. real 409 base_changed -> compare shown", await appears(main.locator('[data-diff="del"]', { hasText: "실물 외부 수정" }), 10000));
  await main.getByRole("button", { name: "비교했고 이 내용으로 저장" }).click();
  await main.getByRole("button", { name: "내용 수정" }).waitFor();
  const after = (await api.get(`/research/documents/${id}`)).body;
  check("LW. saved after compare: one version, draft closed", after.content === "실물 자동 저장 초안" && after.latestVersion.number === 3 && (await draftOf()) === null, String(after.latestVersion.number));
  await main.getByRole("button", { name: "내용 수정" }).click();
  await main.getByLabel("본문").fill("실물 버릴 초안");
  await main.getByText("초안 자동 저장됨").waitFor();
  await main.getByRole("button", { name: "초안 버리기…" }).click();
  await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
  await main.getByRole("button", { name: "내용 수정" }).waitFor();
  check("LW. discard: no draft, no version", (await draftOf()) === null && (await api.get(`/research/documents/${id}`)).body.latestVersion.number === 3);
}

// LA. #106 자료 첨부(실제 API, 0014_material_attachments. 저장소는 fixture의 디렉터리)
{
  const pdf = (text) => Buffer.from(`%PDF-1.4\n${text}\nstartxref\n9\n%%EOF\n`);
  const file = (name, buffer) => ({ name, mimeType: "application/pdf", buffer });
  const mat = await api.send("POST", "/research/materials", { title: "실물 첨부 자료", sourceUrl: "https://example.com/att", collectedAt: "2026-12-24T00:00:00Z", contentKind: "summary", content: "첨부 본문 " });
  const matUrl = U(`/research/material/${mat.body.id}/`);
  const list = async () => (await api.get(`/research/materials/${mat.body.id}/attachments`)).body;
  const panel = main.getByRole("region", { name: "첨부파일" });
  const rows = panel.getByRole("list", { name: "첨부파일 목록" });
  const queue = panel.getByRole("list", { name: "올리는 파일" });
  const put = async (files, sources = {}) => {
    await panel.getByLabel(/^PDF 파일/).setInputFiles(files);
    for (const [name, source] of Object.entries(sources)) await panel.getByLabel(`${name} 출처 (선택)`).fill(source);
    await panel.getByRole("button", { name: "올리기", exact: true }).click();
  };
  const bytesOf = async (link) => {
    const [d] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), link.click()]);
    const chunks = [];
    for await (const c of await d.createReadStream()) chunks.push(c);
    return { name: d.suggestedFilename(), bytes: Buffer.concat(chunks) };
  };

  check("LA. attachments are on", (await list())?.enabled === true, JSON.stringify(await list()));
  await page.goto(matUrl);
  // 퍼센트 인코딩해 정확히 4,096바이트인 한글 출처
  const base = "https://example.com/";
  const room = 4096 - encodeURIComponent(base).length;
  const longSource = base + "a".repeat(room % 9) + "가".repeat(Math.floor(room / 9));
  await put(file("논문 1.pdf", pdf("one")), { "논문 1.pdf": longSource });
  check("LA. uploaded with the longest Korean source", (await appears(rows.getByText("논문 1.pdf", { exact: true }))) && (await list()).items[0]?.source === longSource);
  await put([file("논문 1.pdf", pdf("two")), file("같은 내용.pdf", pdf("one"))]);
  check("LA. same name is v2, same content is the existing file", (await appears(panel.getByText("이미 있는 파일입니다: 논문 1.pdf v1"))) && (await appears(rows.getByRole("button", { name: "논문 1.pdf v2 삭제" }))) && (await list()).items.map((a) => a.version).join() === "2,1");
  await put([file("그림.pdf", Buffer.from("not a pdf at all")), file("잘림.pdf", Buffer.from("%PDF-1.4\n"))]);
  check("LA. refused files are explained apart", (await appears(queue.getByText("PDF로 읽을 수 없는 파일", { exact: false }))) && (await appears(queue.getByText("잘렸거나 손상", { exact: false }))));

  // 한도에 꼭 맞는 20 MiB(Traefik을 거친다)
  const max = (await list()).maxBytes;
  const big = pdf("b".repeat(max - pdf("").length));
  await put(file("큰 파일.pdf", big));
  check("LA. a file of exactly the limit is stored", big.length === max && (await appears(rows.getByText("큰 파일.pdf", { exact: true }), 90000)), String(big.length));
  const back = await bytesOf(rows.getByRole("link", { name: "큰 파일.pdf v1 내려받기" }));
  check("LA. and comes back whole under its name", back.name === "큰 파일.pdf" && back.bytes.equals(big), `${back.name} ${back.bytes.length}`);

  // 본문 참조, 관계 근거, 공개
  const v2 = (await list()).items.find((a) => a.fileName === "논문 1.pdf" && a.version === 2);
  await main.getByRole("button", { name: "내용 수정" }).click();
  await main.getByRole("button", { name: "첨부파일 쪽 참조 넣기" }).click();
  await main.getByLabel("참조할 첨부파일").selectOption(v2.id);
  await main.getByLabel("참조할 쪽").fill("12");
  await main.getByRole("button", { name: "커서 자리에 넣기" }).click();
  await main.getByRole("button", { name: "새 버전으로 저장" }).click();
  await main.getByRole("button", { name: "내용 수정" }).waitFor();
  const reference = main.locator(".prose").first().getByRole("link", { name: "p.12" });
  check("LA. the saved reference downloads its version", (await appears(reference)) && (await bytesOf(reference)).bytes.equals(pdf("two")));
  const now = (await api.get(`/research/materials/${mat.body.id}`)).body;
  const doc = await api.send("POST", "/research/documents", { title: "실물 첨부 문서", content: `공개 본문 [p.3](attachment:${v2.id}#page=3)` });
  const rel = await api.send("POST", "/research/relations", {
    source: { type: "document", id: doc.body.id }, target: { type: "material", id: mat.body.id }, kind: "supports", description: "첨부 근거",
    evidence: [{ itemId: mat.body.id, versionId: now.latestVersion.id, attachment: { id: v2.id, page: 7 } }],
  });
  check("LA. evidence with only an attachment page is accepted", rel.status === 201 && rel.body.evidence[0].attachment.fileName === "논문 1.pdf", String(rel.status));
  await page.goto(U(`/research/document/${doc.body.id}/`));
  check("LA. evidence and document references are links", (await appears(main.getByRole("link", { name: "논문 1.pdf v2 p.7" }))) && (await appears(main.locator(".prose").first().getByRole("link", { name: "p.3" }))));
  const pv = (await api.get(`/research/documents/${doc.body.id}/publication-preview`)).body;
  const published = await api.send("POST", `/research/documents/${doc.body.id}/publications`, { versionId: pv.versionId, expectedVersion: pv.expectedVersion, previewToken: pv.previewToken });
  const visitor = await newPage();
  const open = await visitor.page.request.get(U(`/api/public/documents/${doc.body.id}`));
  const text = await open.text();
  check("LA. public result keeps only page numbers", published.status === 201 && open.status() === 200 && JSON.parse(text).content === "공개 본문 p.3" && !text.includes(v2.id) && !text.includes("논문 1.pdf"), `${published.status} ${open.status()}`);
  check("LA. the file is not open to visitors", (await visitor.page.request.get(U(`/api/research/attachments/${v2.id}/file`))).status() === 401);
  await visitor.context.close();

  // 공개할 수 없는 모양의 참조: 미리보기와 공개 모두 고칠 자료를 알려 준다
  {
    const material = (content) => ({ title: "참조가 잘못된 자료", sourceUrl: "https://example.com/bad", collectedAt: "2026-12-24T00:00:00Z", contentKind: "summary", content });
    const bad = `[비공개.pdf][r]\n\n[r]: attachment:${v2.id}#page=12 "x" y`;
    const bm = await api.send("POST", "/research/materials", material(bad));
    const bd = await api.send("POST", "/research/documents", { title: "참조 확인 문서", content: "본문" });
    const br = await api.send("POST", "/research/relations", { source: { type: "document", id: bd.body.id }, target: { type: "material", id: bm.body.id }, kind: "supports", description: "근거" });
    check("LA. unresolved reference: setup", [bm, bd, br].every((r) => r.status === 201), [bm, bd, br].map((r) => r.status).join());
    const notice = main.getByRole("alert").filter({ hasText: "공개할 수 없는 모양의 첨부파일 참조" });
    const fix = notice.getByRole("link", { name: "고칠 자료 열기" });
    const plain = async () => !/[0-9a-f]{8}-[0-9a-f]{4}|attachment_reference/.test(await notice.innerText());
    const bdUrl = U(`/research/document/${bd.body.id}/`);
    await page.goto(bdUrl);
    await main.getByRole("button", { name: "공개하기" }).click();
    check("LA. unresolved reference: preview is refused with a way to fix it", (await appears(notice)) && (await notice.innerText()).includes("첨부파일 쪽 참조 넣기") && (await plain()));
    check("LA. unresolved reference: nothing to publish", await main.getByRole("button", { name: "공개", exact: true }).isDisabled());
    await fix.click();
    check("LA. unresolved reference: the link opens the material", await appears(main.getByRole("heading", { name: "참조가 잘못된 자료", level: 1 })));
    await main.getByRole("button", { name: "내용 수정" }).click();
    await main.getByRole("textbox", { name: "내용", exact: true }).fill(`고침 [p.12](attachment:${v2.id}#page=12)`);
    await main.getByRole("button", { name: "새 버전으로 저장" }).click();
    await main.getByRole("button", { name: "내용 수정" }).waitFor();
    await page.goto(bdUrl);
    await main.getByRole("button", { name: "공개하기" }).click();
    const publish = main.getByRole("button", { name: "글과 참고 자료 1개 공개" });
    check("LA. unresolved reference: publishable once fixed", (await appears(publish)) && (await publish.isEnabled()));
    // 미리보기를 연 뒤 다른 곳에서 자료가 다시 잘못되면 공개가 거절된다
    const again = await api.send("PATCH", `/research/materials/${bm.body.id}`, { ...material(bad), expectedVersion: bm.body.version + 1 });
    await publish.click();
    check("LA. unresolved reference: publishing is refused the same way", again.status === 200 && (await appears(notice.filter({ hasText: "공개하지 못했습니다." }))) && (await fix.isVisible()) && (await plain()), String(again.status));
  }

  await page.goto(matUrl);
  await rows.getByRole("button", { name: "논문 1.pdf v2 삭제" }).click();
  check("LA. deleted file: reference and evidence say so", (await appears(main.locator(".prose").first().getByText("p.12 (삭제된 첨부)"))) && (await appears(main.getByText("논문 1.pdf v2 p.7 (삭제된 첨부)"))));
  check("LA. its file is gone", (await api.get(`/research/attachments/${v2.id}/file`)).status === 404);
}

// L10. 다른 승인 계정(B): A의 자료는 404로 숨김, B 목록은 비어 있음
{
  const B = await newPage();
  await approvedAccount("B", B.page);
  const bm = B.page.locator("main");
  await B.page.goto(materialAUrl);
  check("L10. foreign material -> not found", await appears(bm.getByText("항목을 찾을 수 없습니다")));
  await B.page.goto(U("/research/"));
  check("L10. B list empty", await appears(bm.getByText("아직 저장한 자료가 없습니다")));
  await B.context.close();
}

// L13. 관리자 화면(실제 API): ops CLI로 bootstrap한 관리자가 승인 대기 계정을 편집자로 지정 → 대상 재로그인 후 이용
{
  const P = await newPage();
  await signIn(P.page); // 승인 대기 계정
  const pMe = await (await P.page.request.get(U("/api/auth/me"))).json();
  await P.page.goto(U("/research/"));
  check("L13. pending account forbidden before grant", await appears(P.page.locator("main").getByText("이 기능을 이용할 권한이 없습니다")));
  const ADM = await newPage();
  const adminUser = await approvedAccount("ADM", ADM.page);
  check("L13. operator-bootstrapped admin", adminUser.role === "admin" && adminUser.isApproved);
  await ADM.page.goto(U("/admin/"));
  const am = ADM.page.locator("main");
  const row = am.locator("section[aria-labelledby]").getByRole("listitem").filter({ hasText: new RegExp(`${pMe.user.login}\\b`) });
  await row.first().waitFor();
  check("L13. admin own row locked", await appears(am.getByRole("listitem").filter({ hasText: "(나)" }).getByText("본인 계정은 바꿀 수 없습니다")));
  await row.getByRole("button", { name: /^편집자로 지정/ }).click();
  await row.getByLabel("변경 사유").fill("실물 통합 편집자 지정");
  await row.getByRole("button", { name: "적용" }).click();
  check("L13. real membership change applied", await appears(row.getByText("대상 사용자는 다시 로그인해야 합니다")));
  // #119 L1(리뷰 round3): 승인하면 목록을 다시 읽어 승인 대기 구역을 떠나 승인된 회원 구역에 보인다
  {
    const pending = am.getByRole("region", { name: "승인 대기" });
    const approved = am.getByRole("region", { name: "승인된 회원" });
    const moved = await approved.getByRole("listitem").filter({ hasText: new RegExp(`${pMe.user.login}\\b`) }).first().waitFor({ timeout: 10000 }).then(() => true, () => false);
    check("L13. approved account moved out of the pending section", moved && (await pending.getByRole("listitem").filter({ hasText: new RegExp(`${pMe.user.login}\\b`) }).count()) === 0);
  }
  check("L13. target session revoked (real)", (await P.page.request.get(U("/api/auth/me"))).status() === 401);
  await signIn(P.page);
  const pAfter = await (await P.page.request.get(U("/api/auth/me"))).json();
  check("L13. target is approved editor after re-login", pAfter.user.role === "editor" && pAfter.user.isApproved);
  check("L13. target sees research nav", await appears(P.page.locator("header").getByRole("link", { name: "내 연구" })));
  await page.goto(U("/admin/"));
  check("L13. editor cannot use admin screen", await appears(main.getByText("승인된 관리자만 이용할 수 있습니다")));
  const forbidden = await api.get("/admin/accounts");
  check("L13. editor admin API -> 403 (real)", forbidden.status === 403, String(forbidden.status));
  await P.context.close();
  await ADM.context.close();
}

// L11. 생성 요청이 서버에 반영(201)된 뒤 응답이 늦는 동안 명시적 로그아웃 → 늦은 실패가 보관소에 다시 쓰지 않음(리뷰 F3-2 실 API)
{
  await page.goto(U("/research/document/new/"));
  await main.getByLabel("제목").fill("로그아웃 경합 실물 문서");
  await main.getByLabel("본문").fill("로그아웃 경합 실물 본문");
  let release;
  let accepted;
  const gate = new Promise((r) => (release = r));
  const seen = new Promise((r) => (accepted = r));
  let createdStatus = 0;
  await page.route("**/api/research/document-drafts/*/commit", async (route) => {
    createdStatus = (await route.fetch()).status();
    accepted();
    await gate;
    return route.abort();
  });
  void main.getByRole("button", { name: "문서 저장" }).click();
  await seen;
  check("L11. real create committed before logout", createdStatus === 200, String(createdStatus));
  { const m = page.locator("header").getByRole("button", { name: /계정 메뉴/ }).first(); if ((await m.getAttribute("aria-expanded")) !== "true") await m.click(); }
  await page.locator("header").getByRole("button", { name: "로그아웃", exact: true }).first().click();
  await page.locator("header").getByRole("link", { name: "GitHub 로그인" }).first().waitFor();
  const store = () => page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  check("L11. store empty right after logout", (await store()) === "{}", await store());
  release();
  await page.waitForTimeout(1500);
  check("L11. late failure after logout leaves store empty", (await store()) === "{}", await store());
  await page.unroute("**/api/research/document-drafts/*/commit");
}

// L12. 로그아웃 후 실제 API 401, 화면은 로그인 안내
await page.goto(U("/research/"));
check("L12. after logout API 401", (await api.get("/research/materials")).status === 401);
check("L12. after logout UI asks login", await appears(main.getByText("로그인이 필요합니다")));
// #119 A2: 남아도 되는 것은 로그아웃 상태의 메뉴 자리 힌트(세 값 모두 false) 하나뿐이다. 계정별 요청·토큰은 없어야 한다.
{
  const stored = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  const hint = stored.local["anxious:nav-hint"];
  const okHint = hint === undefined || JSON.stringify(JSON.parse(hint)) === JSON.stringify({ signedIn: false, research: false, write: false });
  check(
    "L12. after logout storage holds only the signed-out nav hint",
    Object.keys(stored.local).every((k) => k === "anxious:nav-hint") && okHint && Object.keys(stored.session).length === 0,
    JSON.stringify(stored)
  );
}

check("console has no errors", consoleErrors.length === 0, consoleErrors.join(" | "));
check("no external tracker requests", ![...externalHosts].some((h) => h.includes("tracker") || h.includes("example.com")), [...externalHosts].join(", "));

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\nRESULT ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
