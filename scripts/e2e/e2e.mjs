// front 화면·HTTP 검증. 모의 게이트웨이(:8080) 뒤의 Next standalone을 실제 브라우저(Chromium)로 확인한다.
import { chromium } from "playwright";

const ORIGIN = process.env.ORIGIN ?? "http://127.0.0.1:8080";
const BASE = process.env.BASE_PATH ?? "";
const EXPECT_SHA = process.env.EXPECT_SHA ?? "";
const U = (p) => `${ORIGIN}${BASE}${p}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
// 클라이언트에서 늦게 그려지는 요소: 나타날 때까지 기다린 뒤 판정한다(즉시 isVisible()은 hydration과 경쟁).
async function appears(locator, timeout = 5000) {
  try {
    await locator.first().waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}
// #151: 페이지에 있는 아이콘 링크는 모두 새 그림을 돌려준다. SVG와 apple 링크는 어느 페이지에나 있다.
// ICO 링크는 Next.js가 일부 페이지에 넣지 않으므로 없어도 되지만, 주소를 바로 요청하면 새 그림이 나와야 한다.
// 상단 로고는 두 테마에서 탭 아이콘과 같은 색이다.
async function checkSiteIcons(page) {
  const types = { "favicon.ico": /^image\/(x-icon|vnd\.microsoft\.icon)/, "icon.svg": /^image\/svg\+xml/, "apple-icon.png": /^image\/png/ };
  // 그림 위쪽 가운데는 어느 파일에서나 배경색 #4f46e5다(Next.js 기본 아이콘은 검은색).
  const load = (urls) =>
    page.evaluate(
      (list) =>
        Promise.all(
          list.map(async (url) => {
            const r = await fetch(url);
            const img = new Image();
            img.src = url;
            const decoded = await img.decode().then(() => true, () => false);
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 32;
            const ctx = canvas.getContext("2d");
            if (decoded) ctx.drawImage(img, 0, 0, 32, 32);
            const color = [...ctx.getImageData(16, 3, 1, 1).data];
            return { path: new URL(url).pathname, status: r.status, type: r.headers.get("content-type") ?? "", color, width: img.naturalWidth };
          })
        ),
      urls
    );
  const isNew = (icon) => {
    const type = Object.entries(types).find(([file]) => icon.path === `${BASE}/${file}`)?.[1];
    return !!type && icon.status === 200 && type.test(icon.type) && [79, 70, 229, 255].every((v, i) => Math.abs(icon.color[i] - v) <= 2);
  };
  for (const p of ["/posts/", "/"]) {
    await page.goto(U(p));
    const links = await page.locator('link[rel~="icon"], link[rel="apple-touch-icon"]').evaluateAll((all) => all.map((l) => ({ rel: l.rel, url: l.href })));
    const icons = (await load(links.map((l) => l.url))).map((icon, i) => ({ rel: links[i].rel, ...icon }));
    const apple = icons.find((i) => i.rel === "apple-touch-icon" && i.path === `${BASE}/apple-icon.png`);
    check(`#151 ${p}: every icon link -> 200 new icon`, icons.length > 0 && icons.every(isNew), JSON.stringify(icons));
    check(`#151 ${p}: has the SVG tab icon link`, icons.some((i) => i.rel === "icon" && i.path === `${BASE}/icon.svg`), icons.map((i) => `${i.rel} ${i.path}`).join(", "));
    check(`#151 ${p}: has the 180px apple icon link`, apple?.width === 180, JSON.stringify(apple));
  }
  const [ico] = await load([U("/favicon.ico")]);
  check("#151 favicon.ico requested directly -> 200 new icon", isNew(ico), JSON.stringify(ico));
  const home = page.locator("header").first().getByRole("link", { name: "초조한 전망대", exact: true });
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    const logo = await home.locator("svg").evaluate((svg) => {
      const box = svg.getBoundingClientRect();
      return { size: [box.width, box.height], hidden: svg.getAttribute("aria-hidden"), fill: getComputedStyle(svg.querySelector("rect")).fill };
    });
    check(`#151 ${scheme}: header logo is 28px, decorative, icon color`, logo.size.join() === "28,28" && logo.hidden === "true" && logo.fill === "rgb(79, 70, 229)", JSON.stringify(logo));
  }
  await page.emulateMedia({ colorScheme: null });
}
const setMock = (q) => fetch(`${ORIGIN}/__mock/set?${q}`).then((r) => r.json());

// ---------- HTTP ----------
// #28: 글·태그 상세는 DB 발행본을 브라우저가 조회하므로 없는 slug·태그도 셸은 200이다(화면에서 "찾을 수 없음").
for (const p of ["/", "/posts/", "/posts/welcome-to-observatory/", "/posts/not-built-slug/", "/tags/", "/tags/AI/", "/tags/NewTag/", "/status/", "/write/", "/admin/", "/auth/login/"]) {
  const r = await fetch(U(p), { redirect: "manual" });
  check(`GET ${p} -> 200`, r.status === 200, `status ${r.status}`);
}
// #28 D4: /view는 제거됐다(/posts/[slug]로 통일)
for (const p of ["/view/", "/nope/", "/auth/callback/", "/admin/users/"]) {
  const r = await fetch(U(p), { redirect: "manual" });
  const ct = r.headers.get("content-type") ?? "";
  check(`GET ${p} -> 404 html`, r.status === 404 && ct.includes("text/html"), `status ${r.status} ${ct}`);
}
{
  const r = await fetch(U("/apis"), { redirect: "manual" });
  const ct = r.headers.get("content-type") ?? "";
  check("GET /apis -> web (not API JSON)", !ct.includes("application/json"), `status ${r.status} ${ct}`);
}
{
  const r = await fetch(U("/version.json"));
  const body = await r.json().catch(() => null);
  check("version.json Cache-Control no-store", r.headers.get("cache-control") === "no-store", r.headers.get("cache-control"));
  check("version.json sha == expected", body?.sha === EXPECT_SHA, JSON.stringify(body));
}
{
  const html = await (await fetch(U("/"))).text();
  const asset = /(?:src|href)="([^"]*\/_next\/static\/[^"]+\.(?:js|css))"/.exec(html)?.[1];
  check(`asset path uses base '${BASE}'`, asset?.startsWith(`${BASE}/_next/static/`), asset);
  const r = await fetch(`${ORIGIN}${asset}`);
  check("static asset 200 immutable", r.status === 200 && (r.headers.get("cache-control") ?? "").includes("immutable"), r.headers.get("cache-control"));
  check("HTML has no supabase reference", !/supabase/i.test(html));
}

for (const p of ["/posts/welcome-to-observatory/", "/tags/AI/"]) {
  // 동적 셸은 요청마다 렌더하고 공유 캐시에 저장되지 않아야 한다(발행 취소 즉시 반영, 읽기 전용 FS에 ISR 쓰기 없음).
  const r = await fetch(U(p));
  const cc = r.headers.get("cache-control") ?? "";
  check(`${p} shell not cached (no s-maxage)`, !/s-maxage|immutable/.test(cc), cc);
  const html = await r.text();
  check(`${p} shell has no post body (browser loads it)`, !html.includes("Observatory는 스터디 그룹"));
}

// ---------- Browser ----------
const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
const consoleErrors = [];
const externalHosts = new Set();
page.on("console", (m) => {
  if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text());
});
page.on("request", (req) => {
  const h = new URL(req.url()).host;
  if (h !== new URL(ORIGIN).host) externalHosts.add(h);
});
const header = page.locator("header").first();
if (process.env.EXPECT_INSECURE === "1") {
  await page.goto(U("/"));
  check("origin is not a secure context (public IP HTTP 조건)", (await page.evaluate(() => window.isSecureContext)) === false);
}

await setMock("me=normal&health=normal&nextLogin=pending&logout=normal");

await checkSiteIcons(page);

// A. 비로그인
await page.goto(U("/"));
const loginLink = header.getByRole("link", { name: "GitHub 로그인" }).first();
await loginLink.waitFor();
check("A. unauthenticated header shows login link", await loginLink.isVisible());
check("A. login link -> <base>/api/auth/github/start", (await loginLink.getAttribute("href")) === `${BASE}/api/auth/github/start`, await loginLink.getAttribute("href"));
check("A. no 글 쓰기 nav when logged out", (await header.getByRole("link", { name: "글 쓰기" }).count()) === 0);

// B. 로그인(승인 대기)
await loginLink.click();
await page.waitForURL(U("/"));
await header.getByText("mock-user").first().waitFor();
check("B. after login header shows login name", await header.getByText("mock-user").first().isVisible());
check("B. pending badge shown", await header.getByText("승인 대기").first().isVisible());
check("B. pending user has no 글 쓰기 nav", (await header.getByRole("link", { name: "글 쓰기" }).count()) === 0);
const cookies = await context.cookies();
const sidCookie = cookies.find((c) => c.name === "mock_sid");
check("B. session cookie HttpOnly, Path=<base>/api", sidCookie?.httpOnly && sidCookie?.path === `${BASE}/api`, JSON.stringify(sidCookie && { path: sidCookie.path, httpOnly: sidCookie.httpOnly }));
// #119 A2: localStorage에는 메뉴 자리 힌트(불리언 3개)만 있을 수 있다. 세션·CSRF 값은 어디에도 없다.
{
  const store = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  const csrf = (await (await context.request.get(U("/api/auth/me"))).json()).csrfToken;
  const sidValue = sidCookie?.value ?? "";
  const flat = JSON.stringify(store);
  const localKeys = Object.keys(store.local);
  const hint = store.local["anxious:nav-hint"] ? JSON.parse(store.local["anxious:nav-hint"]) : null;
  check(
    "B. storage holds only the boolean nav hint (no token)",
    localKeys.every((k) => k === "anxious:nav-hint") &&
      Object.keys(store.session).length === 0 &&
      (hint === null || (Object.keys(hint).sort().join() === "research,signedIn,write" && Object.values(hint).every((v) => typeof v === "boolean"))) &&
      !!csrf && !flat.includes(csrf) && !!sidValue && !flat.includes(sidValue),
    flat
  );
}

// C. 상태 화면(#94: 관리자만). 일반(승인 대기) 계정에는 메뉴·홈 버튼이 없고, 주소로 들어오면 안내만 보인다.
check("C. non-admin: no 상태 nav", (await header.getByRole("link", { name: "상태" }).count()) === 0);
check("C. non-admin: no 서비스 상태 button on home", (await page.locator("main").getByRole("link", { name: "서비스 상태" }).count()) === 0);
{ const m = header.getByRole("button", { name: /계정 메뉴/ }).first(); await m.click(); }
check("C. non-admin: account menu has API 토큰 but no 서비스 상태/관리 (#119 D4)", (await appears(header.getByRole("link", { name: "API 토큰" }))) && (await header.getByRole("link", { name: /서비스 상태|관리/ }).count()) === 0);
await page.keyboard.press("Escape");
await page.goto(U("/status/"));
check("C. non-admin: status page shows admin-only notice", await appears(page.getByText("서비스 상태는 관리자만 볼 수 있습니다.")));
check("C. non-admin: no status details", !(await page.locator("main").innerText()).includes("API 상태"));
// 관리자(별도 브라우저)는 메뉴와 상세를 본다.
async function adminStatusPage() {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  const h = p.locator("header").first();
  await setMock("nextLogin=admin");
  await p.goto(U("/"));
  await h.getByRole("link", { name: "GitHub 로그인" }).first().click();
  await h.getByText("mock-user").first().waitFor();
  await setMock("nextLogin=pending");
  return { ctx, p, h };
}
{
  const a = await adminStatusPage();
  // #119 D4: 서비스 상태·관리는 상단 메뉴가 아니라 계정 메뉴에 있고, 홈 히어로 버튼은 없다
  check("C. admin: no 상태 in top nav", (await a.h.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: /상태|관리/ }).count()) === 0);
  check("C. admin: no 서비스 상태 button on home", (await a.p.locator("main").getByRole("link", { name: "서비스 상태" }).count()) === 0);
  await a.h.getByRole("button", { name: /계정 메뉴/ }).first().click();
  check("C. admin: account menu has 서비스 상태 + 관리", (await appears(a.h.getByRole("link", { name: "서비스 상태" }))) && (await appears(a.h.getByRole("link", { name: "관리" }))));
  await a.p.goto(U("/status/"));
  await a.p.getByText("API 상태").waitFor();
  await a.p.waitForFunction(() => !document.body.innerText.includes("확인 중..."), null, { timeout: 10000 });
  const statusText = await a.p.locator("main").innerText();
  // #119 H1: 앞 7자만 보이고 전체 해시는 복사 버튼으로
  const webSha = (await (await fetch(U("/version.json"))).json()).sha;
  const apiSha = "b".repeat(40);
  check("C. status shows web sha (7 chars only)", !!webSha && statusText.includes(webSha.slice(0, 7)) && !statusText.includes(webSha), webSha);
  // 복사 버튼은 전체 해시를 클립보드에 넣는다(웹·API 각각)
  await a.ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  // 클립보드를 쓸 수 없는 origin(보안 컨텍스트 아님)이면 화면이 전체 해시를 보여 직접 복사하게 한다. 어느 쪽이든 전체 해시를 얻을 수 있어야 한다.
  const copied = async (label) => {
    const row = a.p.locator(`[data-commit-sha="${label}"]`);
    await row.getByRole("button", { name: new RegExp(`복사.*${label} 전체 커밋 해시`) }).click();
    const status = row.getByRole("status");
    await status.waitFor();
    if ((await status.innerText()).includes("복사했습니다")) return a.p.evaluate(() => navigator.clipboard.readText());
    return row.locator("code").innerText();
  };
  check("C. web sha copy gives the full hash", (await copied("웹")) === webSha);
  check("C. API sha copy gives the full hash", (await copied("API")) === apiSha);
  check("C. status shows build time in local format (#119 H2)", !/\d{4}-\d{2}-\d{2}T/.test(statusText));
  check("C. status shows API 정상", statusText.includes("정상 (요청을 받을 준비가 되었습니다)"));
  check("C. status shows API version (7 chars only)", statusText.includes("bbbbbbb") && !statusText.includes(apiSha));
  check("C. status shows account (admin)", statusText.includes("mock-user") && statusText.includes("관리자"));
  await a.ctx.close();
}

// D. 로그아웃 실패(403) -> 로그인 유지 + 오류 표시
await setMock("logout=403");
{ const m = header.getByRole("button", { name: /계정 메뉴/ }).first(); if ((await m.getAttribute("aria-expanded")) !== "true") await m.click(); }
await header.getByRole("button", { name: "로그아웃", exact: true }).first().click();
await header.getByRole("alert").first().waitFor();
check("D. logout 403 shows error", (await header.getByRole("alert").first().innerText()).includes("로그아웃 실패"));
check("D. still logged in after 403", await header.getByText("mock-user").first().isVisible());

// D2. 서버 일시 실패(503) -> 로그인 유지 + 오류 표시(성공으로 처리하지 않음)
await setMock("logout=503");
{ const m = header.getByRole("button", { name: /계정 메뉴/ }).first(); if ((await m.getAttribute("aria-expanded")) !== "true") await m.click(); }
await header.getByRole("button", { name: "로그아웃", exact: true }).first().click();
await header.getByText("not_ready").first().waitFor();
check("D2. logout 503 shows error", (await header.getByRole("alert").first().innerText()).includes("로그아웃 실패"));
check("D2. still logged in after 503", await header.getByText("mock-user").first().isVisible());

// E. 로그아웃 성공 (POST + X-CSRF-Token). 서버가 5초 넘게 걸려도 끊지 않고 성공한다.
await setMock("logout=slow");
{ const m = header.getByRole("button", { name: /계정 메뉴/ }).first(); if ((await m.getAttribute("aria-expanded")) !== "true") await m.click(); }
await header.getByRole("button", { name: "로그아웃", exact: true }).first().click();
await header.getByRole("link", { name: "GitHub 로그인" }).first().waitFor({ timeout: 20000 });
await setMock("logout=normal");
const calls = await (await fetch(`${ORIGIN}/__mock/calls`)).json();
const lastLogout = calls.filter((c) => c.path === "/auth/logout").at(-1);
check("E. logout POST with X-CSRF-Token and Origin", lastLogout?.method === "POST" && !!lastLogout.csrf && lastLogout.origin === ORIGIN, JSON.stringify(lastLogout));
check("E. header back to login link", await header.getByRole("link", { name: "GitHub 로그인" }).first().isVisible());

// F. 승인된 사용자 -> 글 쓰기 메뉴 -> 글 쓰기 화면(#28)
await setMock("nextLogin=approved");
await page.goto(U("/"));
await header.getByRole("link", { name: "GitHub 로그인" }).first().click();
await page.waitForURL(U("/"));
await header.getByRole("link", { name: "글 쓰기" }).first().waitFor();
check("F. approved user sees 글 쓰기 nav", true);
check("F. approved user has no pending badge", (await header.getByText("승인 대기").count()) === 0);
await header.getByRole("link", { name: "글 쓰기" }).first().click();
await page.waitForURL(U("/write/"));
check("F. /write/ shows post writing (not 준비 중)", await appears(page.locator("main").getByRole("heading", { name: "글 쓰기" })));

// F2. #119 B11·A2: 로그인 상태 조회 경로와 메뉴 자리
{
  const authCalls = (p) => {
    const seen = [];
    p.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (path.endsWith("/api/auth/session") || path.endsWith("/api/auth/me")) seen.push(path.endsWith("/session") ? "session" : "me");
    });
    return seen;
  };
  // 익명: /auth/session 200 하나로 끝나고 /auth/me(401)를 부르지 않는다
  {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    const seen = authCalls(p);
    await p.goto(U("/"));
    await p.locator("header").getByRole("link", { name: "GitHub 로그인" }).first().waitFor();
    await p.waitForTimeout(300);
    check("F2. anonymous: session probe only, no /auth/me", seen.includes("session") && !seen.includes("me"), JSON.stringify(seen));
    await ctx.close();
  }
  // 이전 API(/auth/session 404): /auth/me로 되돌아가 로그인 상태를 그대로 보인다
  {
    await setMock("session=404");
    const p = await context.newPage();
    const seen = authCalls(p);
    await p.goto(U("/"));
    const ok = await p.locator("header").getByRole("button", { name: /계정 메뉴/ }).first().waitFor({ timeout: 10000 }).then(() => true, () => false);
    check("F2. session 404 falls back to /auth/me and stays signed in", ok && JSON.stringify(seen.slice(0, 2)) === JSON.stringify(["session", "me"]), JSON.stringify(seen));
    await setMock("session=normal");
    await p.close();
  }
  // A2: 힌트가 없는 800px 첫 화면에서 로그인 확인을 늦춰도, 확인 전후 메뉴·계정 영역 자리가 그대로다
  {
    const p = await context.newPage();
    await p.setViewportSize({ width: 800, height: 900 });
    await p.addInitScript(() => {
      try {
        localStorage.removeItem("anxious:nav-hint");
      } catch {}
    });
    let release;
    const gate = new Promise((r) => (release = r));
    await p.route("**/api/auth/session", async (route) => {
      await gate;
      await route.continue();
    });
    await p.goto(U("/"));
    const h = p.locator("header").first();
    const nav = h.getByRole("navigation", { name: "주 메뉴" }).first();
    const box = async (l) => {
      const b = await l.boundingBox();
      return b && [Math.round(b.x), Math.round(b.y), Math.round(b.width)];
    };
    await nav.getByRole("link", { name: "홈" }).waitFor();
    const account = h.locator("[data-account-slot]").first();
    const before = { home: await box(nav.getByRole("link", { name: "홈" })), list: await box(nav.getByRole("link", { name: "글 목록" })), account: await box(account) };
    release();
    await nav.getByRole("link", { name: "글 쓰기" }).waitFor();
    const after = { home: await box(nav.getByRole("link", { name: "홈" })), list: await box(nav.getByRole("link", { name: "글 목록" })), account: await box(account) };
    // 계정 칸은 높이까지 고정했다. 반올림 차이만 허용한다(각 좌표·폭 1px 이하).
    const same = (a, b) => !!a && !!b && a.every((v, i) => Math.abs(v - b[i]) <= 1);
    check(
      "F2. A2: menu and account slot keep their place after a delayed session check (800px, ≤1px)",
      same(before.home, after.home) && same(before.list, after.list) && same(before.account, after.account),
      JSON.stringify({ before, after })
    );
    await p.close();
  }
}

// G. callback 실패 코드
await setMock("nextLogin=access_denied");
await page.goto(U("/auth/login/"));
// 이미 로그인된 상태라 로그아웃 후 시도
await page.goto(U("/"));
{ const m = header.getByRole("button", { name: /계정 메뉴/ }).first(); if ((await m.getAttribute("aria-expanded")) !== "true") await m.click(); }
await header.getByRole("button", { name: "로그아웃", exact: true }).first().click();
await header.getByRole("link", { name: "GitHub 로그인" }).first().click();
await page.waitForURL(/auth_error=access_denied/);
check("G. access_denied message", await appears(page.getByText("GitHub 로그인 동의가 취소되었습니다.")));
await page.goto(U("/auth/login/?auth_error=%3Cb%3Ex%3C%2Fb%3E"));
await page.getByRole("alert").first().waitFor();
const alertText = await page.getByRole("alert").first().innerText();
check("G. unknown code -> generic message, not reflected", alertText.includes("로그인에 실패했습니다") && !alertText.includes("<b>"), alertText);

// H. me 503 / 비JSON 502 -> 확인 실패(비로그인으로 가장하지 않음)
for (const m of ["503", "html502"]) {
  await setMock(`me=${m}`);
  await page.goto(U("/"));
  const errBtn = header.getByRole("button", { name: /로그인 상태 확인 실패/ }).first();
  await errBtn.waitFor();
  check(`H. me ${m} -> header shows 확인 실패`, await errBtn.isVisible());
  check(`H. me ${m} -> no login link shown`, (await header.getByRole("link", { name: "GitHub 로그인" }).count()) === 0);
}
// #94: 로그인 상태를 확인하지 못하면 관리자인지 알 수 없으므로 상태 화면은 안내만 보인다.
await page.goto(U("/status/"));
check("H. me error: status page stays admin-only", await appears(page.getByText("서비스 상태는 관리자만 볼 수 있습니다.")));
await setMock("me=normal");
await header.getByRole("button", { name: /로그인 상태 확인 실패/ }).first().click();
await header.getByRole("link", { name: "GitHub 로그인" }).first().waitFor();
check("H. retry after recovery -> unauthenticated", true);

// I. health 503(관리자 화면)
{
  const prevLogin = "pending";
  const a = await adminStatusPage();
  await setMock("health=503");
  await a.p.goto(U("/status/"));
  await a.p.getByText("API 상태").waitFor();
  await a.p.waitForFunction(() => !document.body.innerText.includes("확인 중..."), null, { timeout: 10000 });
  check("I. health 503 -> 준비되지 않음", (await a.p.locator("main").innerText()).includes("준비되지 않음 (not_ready)"));
  await setMock(`health=normal&nextLogin=${prevLogin}`);
  await a.ctx.close();
}

// J. 글 상세: #119 F5 내부 사정 문구 없음, 목록·태그로 가는 길(E3)
await page.goto(U("/posts/welcome-to-observatory/"));
await page.locator("article h1").first().waitFor();
check("J. post detail has no 'moving servers' notice (#119 F5)", (await page.getByText("새 서버로 옮기는 중").count()) === 0);
check("J. post detail links to tag list (#119 E3)", await appears(page.locator("main").getByRole("link", { name: "모든 태그" })));
check("J. tab title is the post title (#119 A3)", (await page.title()).startsWith("Observatory에 오신 것을 환영합니다"), await page.title());
// #80 F5: 다른 날 다시 발행한 글(mock seed)은 최초 발행일과 수정일을 함께 보인다
{
  const head = page.locator("article header");
  const revised = head.locator('time[datetime="2026-03-21T03:00:00Z"]');
  check("J. #80: republished post shows first publish date and revised date", (await appears(revised)) && (await revised.innerText()).endsWith("수정") && (await head.locator('time[title^="최초 발행일 "]').count()) === 1);
}

// P. #28 공개 글(DB 발행본, 모의 seed = 이관된 MDX 3개)
{
  const apiCalls = [];
  const onReq = (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith(`${BASE}/api/public/`)) apiCalls.push(u.pathname + u.search);
  };
  page.on("request", onReq);
  await page.goto(U("/"));
  check("P. home lists recent published posts", await appears(page.getByRole("link", { name: /Observatory에 오신 것을 환영합니다/ })));
  const home = await page.locator("main").innerText();
  check("P. home shows all 3 imported posts, newest first",
    home.indexOf("Observatory에 오신") < home.indexOf("Transformer 아키텍처") && home.indexOf("Transformer 아키텍처") < home.indexOf("개발자를 위한 Docker"), home.slice(0, 400));
  check("P. home shows imported author name", home.includes("관리자"));
  // #119 C1/C2: 카드 요약은 서버 excerpt(소제목 제외, 문장 단위)이고 화면에서만 두 줄로 줄인다
  {
    const card = page.locator("main article", { hasText: "Observatory에 오신" }).first();
    const summary = (await card.locator("p.line-clamp-2").first().textContent()) ?? "";
    check("P. C2: card summary has no heading text", summary.startsWith("Observatory는") && !summary.includes("Observatory란?"), summary);
    check("P. C1: summary in the DOM is not cut mid-sentence", !summary.endsWith("…") && /[.!?다]$/.test(summary.trim()), summary);
  }
  check("P. #80: card of the republished post shows the revised date", await appears(page.locator("main article", { hasText: "Observatory에 오신" }).locator('time[datetime="2026-03-21T03:00:00Z"]')));
  check("P. home asks first page only (limit=5)", apiCalls.some((c) => c.startsWith(`${BASE}/api/public/posts?`) && c.includes("limit=5")), apiCalls.join(","));
  await page.goto(U("/posts/"));
  check("P. /posts lists posts", await appears(page.getByRole("link", { name: /개발자를 위한 Docker 기초/ })));
  // #119 A7: 검색·태그·작성자 조건과 건수. 태그는 목록 전체(첫 100개)가 아니라 입력한 글자로 서버에서 찾는다(post-tags ?q=).
  {
    const main = page.locator("main");
    check("P. A7: total count shown", await appears(main.getByText("전체 3편", { exact: false })));
    await main.getByRole("searchbox", { name: "제목·본문 검색" }).fill("attention");
    await main.getByRole("button", { name: "찾기", exact: true }).click();
    await page.waitForURL(/[?&]q=attention/);
    check("P. A7: title/body search (case-insensitive) narrows the list", (await appears(main.getByText("찾은 글 1편", { exact: false }))) && (await main.getByRole("link", { name: /Transformer 아키텍처/ }).count()) === 1);
    await main.getByRole("button", { name: "조건 지우기" }).click();
    await page.waitForURL(U("/posts/"));
    // #121: 태그 후보는 <datalist>가 아니라 칸 바로 아래 칸 폭의 목록(combobox + listbox). 겹쳐 뜨고 안에서 스크롤된다.
    const tagInput = main.getByRole("combobox", { name: "태그" });
    const tagList = main.getByRole("listbox", { name: "태그 후보" });
    check("P. #121: no browser datalist for the tag filter", (await main.locator("datalist").count()) === 0 && (await tagInput.getAttribute("list")) === null);
    const form = main.getByRole("search", { name: "글 찾기" });
    const formBefore = await form.boundingBox();
    await tagInput.click();
    await tagList.getByRole("option").first().waitFor({ timeout: 5000 }).catch(() => {});
    check("P. #121: focus opens the list (aria-expanded)", (await tagInput.getAttribute("aria-expanded")) === "true" && (await tagList.isVisible()));
    const geom = async () => {
      const [i, l] = [await tagInput.boundingBox(), await tagList.boundingBox()];
      return i && l ? { gap: Math.round(l.y - (i.y + i.height)), dx: Math.round(Math.abs(l.x - i.x)), dw: Math.round(Math.abs(l.width - i.width)) } : null;
    };
    {
      const g = await geom();
      check("P. #121: list opens right below the field with the field's width", !!g && g.gap >= 0 && g.gap <= 8 && g.dx <= 1 && g.dw <= 1, JSON.stringify(g));
      const formOpen = await form.boundingBox();
      check("P. #121: the open list overlays, it does not push the page", !!formBefore && !!formOpen && Math.abs(formOpen.height - formBefore.height) <= 1, `${formBefore?.height} → ${formOpen?.height}`);
      const style = await tagList.evaluate((el) => ({ maxHeight: getComputedStyle(el).maxHeight, overflowY: getComputedStyle(el).overflowY }));
      check("P. #121: list has a max height and scrolls inside", style.maxHeight !== "none" && style.overflowY === "auto", JSON.stringify(style));
      check("P. #121: options show tag name and post count", await appears(tagList.getByRole("option", { name: "Docker 글 1편" })));
    }
    await tagInput.fill("ock");
    await page.waitForTimeout(400);
    check("P. A7: tag suggestions come from post-tags ?q=", apiCalls.some((c) => c.startsWith(`${BASE}/api/public/post-tags?`) && c.includes("q=ock")), apiCalls.join(","));
    check("P. #121: typing narrows the candidates", (await tagList.getByRole("option").count()) === 1 && (await appears(tagList.getByRole("option", { name: /^Docker/ }))));
    // 마우스로 고르면 바로 적용되고 목록이 닫힌다
    await tagList.getByRole("option", { name: /^Docker/ }).click();
    await page.waitForURL(/[?&]tag=Docker/);
    check("P. A7: tag filter applied", (await appears(main.getByText("찾은 글 1편", { exact: false }))) && (await main.getByRole("link", { name: /개발자를 위한 Docker 기초/ }).count()) === 1);
    check("P. #121: choosing closes the list and fills the field", (await tagInput.getAttribute("aria-expanded")) === "false" && (await tagInput.inputValue()) === "Docker");
    // 칸을 비우면 태그 조건이 빠진다
    await tagInput.fill("");
    await page.waitForURL(U("/posts/"));
    check("P. #121: clearing the field removes the tag filter", await appears(main.getByText("전체 3편", { exact: false })));
    // 키보드: ↓로 옮기고(activedescendant) Enter로 고른다. Escape로 닫는다.
    await tagInput.focus();
    await tagInput.fill("A");
    await tagList.getByRole("option", { name: /^AI/ }).waitFor({ timeout: 5000 }).catch(() => {});
    await page.keyboard.press("Escape");
    check("P. #121: Escape closes the list", (await tagInput.getAttribute("aria-expanded")) === "false" && !(await tagList.isVisible()));
    await page.keyboard.press("ArrowDown");
    const activeId = await tagInput.getAttribute("aria-activedescendant");
    const activeText = activeId ? ((await page.locator(`[id="${activeId}"]`).getAttribute("aria-label")) ?? "") : "";
    check("P. #121: ArrowDown reopens and marks the first candidate active", (await tagList.isVisible()) && !!activeId && (await page.locator(`[id="${activeId}"]`).getAttribute("aria-selected")) === "true", `${activeId} ${activeText}`);
    const chosen = activeText.replace(/ 글 \d+편$/, "");
    await page.keyboard.press("Enter");
    await page.waitForURL(new RegExp(`[?&]tag=${encodeURIComponent(chosen)}(&|$)`), { timeout: 5000 }).catch(() => {});
    check("P. #121: Enter applies the active candidate", new URL(page.url()).searchParams.get("tag") === chosen && (await tagInput.getAttribute("aria-expanded")) === "false", `${chosen} ${page.url()}`);
    // 리뷰 round1: Escape로 닫은 뒤 칸을 다시 누르면 열린다(초점은 칸에 그대로 있다)
    await page.keyboard.press("Escape");
    const isOpen = async () => (await tagInput.getAttribute("aria-expanded")) === "true" && (await tagList.isVisible());
    check("P. #121: setup — Escape closed the list with focus kept in the field", !(await isOpen()) && (await tagInput.evaluate((el) => el === document.activeElement)));
    await tagInput.click();
    check("P. #121: clicking the focused field again reopens the list", await isOpen());
    // 바깥을 누르거나 초점이 나가면 닫힌다(먼저 실제로 열렸는지 단언한다)
    check("P. #121: setup — list open before the outside click", await isOpen());
    await main.locator("h1").first().click();
    check("P. #121: clicking outside closes the list", !(await isOpen()));
    await tagInput.click();
    check("P. #121: setup — list open before Tab", await isOpen());
    await page.keyboard.press("Tab");
    check("P. #121: moving focus away closes the list", !(await isOpen()));
    // 리뷰 round1: 오른쪽 버튼은 고르지 않고, 기본 버튼 click(보조 기술의 click 활성화와 같은 DOM click)은 고른다
    {
      const tagNow = () => new URL(page.url()).searchParams.get("tag");
      const before = tagNow();
      await tagInput.click();
      const first = tagList.getByRole("option").first();
      await first.waitFor({ timeout: 5000 }).catch(() => {});
      const label = ((await first.getAttribute("aria-label")) ?? "").replace(/ 글 \d+편$/, "");
      await first.click({ button: "right" });
      await page.waitForTimeout(300);
      check("P. #121: right button does not apply a candidate", tagNow() === before && (await isOpen()), `${before} → ${tagNow()}`);
      await page.keyboard.press("Escape");
      await tagInput.click();
      await first.evaluate((el) => el.click());
      await page.waitForURL((u) => u.searchParams.get("tag") === label, { timeout: 5000 }).catch(() => {});
      check("P. #121: a click-only activation (no mousedown) applies the candidate", tagNow() === label && !(await isOpen()), `${label} ${page.url()}`);
    }
    await main.getByRole("button", { name: "조건 지우기" }).click();
    await page.waitForURL(U("/posts/"));
    // 태그가 많을 때: 최대 높이 안에서 스크롤되고 페이지는 그대로(모의 응답 40개)
    await page.route(/\/api\/public\/post-tags(\?|$)/, (route) =>
      route.fulfill({ json: { items: Array.from({ length: 40 }, (_, i) => ({ tag: `태그${String(i).padStart(2, "0")}`, count: 40 - i })), nextCursor: null } })
    );
    await tagInput.fill("태그");
    await tagList.getByRole("option", { name: /^태그39/ }).waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
    const scroll = await tagList.evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    check("P. #121: many tags scroll inside the list", scroll.sh > scroll.ch + 10, JSON.stringify(scroll));
    // 리뷰 round1 blocker: 목록 스크롤바(오른쪽 가장자리)를 눌러 끌어도 닫히지 않고, 손을 떼면 칸으로 초점이 돌아온다
    {
      const b = await tagList.boundingBox();
      const bar = await tagList.evaluate((el) => el.offsetWidth - el.clientWidth);
      const x = b.x + b.width - Math.max(2, Math.floor(bar / 2) || 2);
      await page.mouse.move(x, b.y + 12);
      await page.mouse.down();
      const openWhilePressed = (await tagInput.getAttribute("aria-expanded")) === "true";
      await page.mouse.move(x, b.y + b.height - 12, { steps: 5 });
      await page.mouse.up();
      await page.waitForTimeout(150);
      const after = await tagList.evaluate((el) => el.scrollTop);
      check(
        "P. #121: pressing/dragging inside the list (scrollbar edge) keeps it open and returns focus to the field",
        openWhilePressed && (await tagList.isVisible()) && (await tagInput.evaluate((el) => el === document.activeElement)),
        `scrollbar=${bar}px scrollTop=${after}`
      );
    }
    // 리뷰 round2: 위 드래그가 후보 위를 지나면(오버레이 스크롤바 등) 활성 후보가 생긴다. 포인터를 목록 밖으로 옮기고 Escape로 닫았다가
    // 다시 열어 활성 후보를 비운 뒤 키보드로 내려간다.
    {
      const f = await form.boundingBox();
      await page.mouse.move(f.x + 2, Math.max(1, f.y - 20));
      await page.keyboard.press("Escape");
      await tagInput.click();
      await tagList.waitFor({ state: "visible", timeout: 3000 }).catch(() => {});
      check("P. #121: setup — list reopened with no active candidate", (await tagList.isVisible()) && (await tagInput.getAttribute("aria-activedescendant")) === null);
    }
    for (let i = 0; i < 30; i++) await page.keyboard.press("ArrowDown");
    const inView = await page.evaluate(() => {
      const input = document.querySelector('input[role="combobox"]');
      const opt = document.getElementById(input?.getAttribute("aria-activedescendant") ?? "");
      const box = opt?.closest('[role="listbox"]');
      if (!opt || !box) return null;
      const [o, b] = [opt.getBoundingClientRect(), box.getBoundingClientRect()];
      return { text: opt.getAttribute("aria-label"), inside: o.top >= b.top - 1 && o.bottom <= b.bottom + 1 };
    });
    check("P. #121: the keyboard-active candidate is scrolled into view", !!inView?.inside && inView.text.startsWith("태그29"), JSON.stringify(inView));
    await page.keyboard.press("Escape");
    await page.unroute(/\/api\/public\/post-tags(\?|$)/);
    await tagInput.fill("");
    await page.waitForURL(U("/posts/"));
    // 리뷰 round3(axe aria-required-children): 0건·조회 실패에는 listbox를 두지 않고 같은 자리의 상태 줄(role=status)로 알린다.
    // 빈 상태에서도 Escape·Tab으로 닫히고, 직접 쓴 글자는 Enter로 적용된다.
    {
      const status = main.locator('[data-tag-status][role="status"]');
      const below = async (loc) => {
        const [i, l] = [await tagInput.boundingBox(), await loc.boundingBox()];
        return !!i && !!l && l.y - (i.y + i.height) >= 0 && l.y - (i.y + i.height) <= 8 && Math.abs(l.x - i.x) <= 1 && Math.abs(l.width - i.width) <= 1;
      };
      await tagInput.fill("없는태그zz");
      await status.getByText("맞는 태그가 없습니다", { exact: true }).waitFor({ timeout: 5000 }).catch(() => {});
      check(
        "P. #121: no matches — status line below the field, no listbox, aria-expanded false",
        (await status.isVisible()) && (await status.innerText()) === "맞는 태그가 없습니다" && (await below(status)) &&
          (await main.getByRole("listbox").count()) === 0 && (await tagInput.getAttribute("aria-expanded")) === "false" && (await tagInput.getAttribute("aria-controls")) === null
      );
      await page.keyboard.press("Escape");
      check("P. #121: no matches — Escape hides the status line", !(await status.isVisible()));
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.searchParams.get("tag") === "없는태그zz", { timeout: 5000 }).catch(() => {});
      check("P. #121: no matches — Enter applies the typed text", new URL(page.url()).searchParams.get("tag") === "없는태그zz", page.url());
      await page.route(/\/api\/public\/post-tags(\?|$)/, (route) => route.fulfill({ status: 503, json: { error: { code: "not_ready", message: "x" } } }));
      await tagInput.fill("실패");
      await status.getByText("태그를 불러오지 못했습니다", { exact: true }).waitFor({ timeout: 5000 }).catch(() => {});
      check(
        "P. #121: post-tags 503 — status line, no listbox, aria-expanded false",
        (await status.isVisible()) && (await main.getByRole("listbox").count()) === 0 && (await tagInput.getAttribute("aria-expanded")) === "false"
      );
      await page.keyboard.press("Tab");
      check("P. #121: post-tags 503 — Tab away hides the status line", !(await status.isVisible()));
      await page.unroute(/\/api\/public\/post-tags(\?|$)/);
      await tagInput.fill("");
      await page.waitForURL(U("/posts/"));
    }
  }
  // #121: 375px에서도 칸 바로 아래 칸 폭
  {
    const mctx = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    const mp = await mctx.newPage();
    await mp.goto(U("/posts/"));
    const mi = mp.locator("main").getByRole("combobox", { name: "태그" });
    const ml = mp.locator("main").getByRole("listbox", { name: "태그 후보" });
    await mi.tap();
    await ml.getByRole("option").first().waitFor({ timeout: 5000 }).catch(() => {});
    const [i, l] = [await mi.boundingBox(), await ml.boundingBox()];
    const g = i && l ? { gap: Math.round(l.y - (i.y + i.height)), dx: Math.round(Math.abs(l.x - i.x)), dw: Math.round(Math.abs(l.width - i.width)), right: Math.round(l.x + l.width) } : null;
    check("P. #121: 375px list right below the field with the field's width, inside the screen", !!g && g.gap >= 0 && g.gap <= 8 && g.dx <= 1 && g.dw <= 1 && g.right <= 375, JSON.stringify(g));
    await ml.getByRole("option", { name: /^Docker/ }).tap();
    await mp.waitForURL(/[?&]tag=Docker/);
    check("P. #121: 375px tap on a candidate applies it", await appears(mp.locator("main").getByText("찾은 글 1편", { exact: false })));
    await mctx.close();
  }
  await page.getByRole("link", { name: /개발자를 위한 Docker 기초/ }).first().click();
  await page.waitForURL(U("/posts/docker-basics-for-developers/"));
  await page.locator("article h1").first().waitFor();
  check("P. detail title", (await page.locator("article h1").innerText()) === "개발자를 위한 Docker 기초");
  // #32 블록 본문: HTML처럼 보이는 글자도 텍스트 노드로만 그린다
  check("P. HTML-looking text stays text", (await page.locator("article b").count()) === 0 && (await page.locator("article").innerText()).includes("<b>raw html</b>은 렌더하지 않습니다."));
  check("P. no image loaded for a post without own images", (await page.locator("article img").count()) === 0);
  check("P. #32: migrated block body renders without a format error", (await page.locator("article [role=alert]").count()) === 0 && (await page.locator("article .prose h2").count()) === 1);
  check("P. tab title from post", (await page.title()).startsWith("개발자를 위한 Docker 기초"), await page.title());
  check("P. #80: never-republished post shows no revised date", (await page.locator('article header time[title^="최초 발행일 "]').count()) === 1 && !(await page.locator("article header").innerText()).includes("수정"));
  await page.goto(U("/posts/understanding-transformer-architecture/"));
  await page.locator("article table").first().waitFor();
  check("P. table block rendered (header row as th)", (await page.locator("article table").count()) === 1 && (await page.locator("article table th").count()) === 2);
  await page.getByRole("link", { name: "AI", exact: true }).first().click();
  await page.waitForURL(U("/tags/AI/"));
  check("P. tag page lists tagged post", await appears(page.getByRole("link", { name: /Transformer 아키텍처 이해하기/ })));
  check("P. tag page excludes others", !(await page.locator("main").innerText()).includes("개발자를 위한 Docker"));
  await page.goto(U("/tags/"));
  check("P. tags page shows counts", await appears(page.getByRole("link", { name: "Docker (1)" })));
  await page.goto(U(`/tags/${encodeURIComponent("논문리뷰")}/`));
  check("P. non-ASCII tag decoded", await appears(page.getByRole("link", { name: /Transformer 아키텍처/ })));
  check("P. non-ASCII tag heading", (await page.locator("main h1").innerText()).includes("논문리뷰"));
  await page.goto(U("/posts/not-built-slug/"));
  check("P. unknown slug -> not found notice", await appears(page.getByText("글을 찾을 수 없습니다")));
  await page.goto(U("/tags/NewTag/"));
  check("P. unknown tag -> empty list", await appears(page.getByText("아직 게시된 글이 없습니다")));
  page.off("request", onReq);
}

// K. 로그아웃과 me 조회 경쟁: 로그아웃 이후 늦게 도착한 authenticated 응답이 로그인 UI를 되살리면 안 된다.
// me 재조회는 상태 화면의 "다시 확인"으로 일으킨다. #94부터 상태 화면은 관리자만 보므로 승인된 관리자로 로그인한다
// (승인 계정 메뉴 "글 쓰기"는 관리자에게도 보이므로 아래 "되살아나지 않음" 단언은 그대로 유효하다).
async function loginApproved() {
  await setMock("me=normal&nextLogin=admin&logout=normal");
  await page.goto(U("/"));
  await header.getByRole("link", { name: "GitHub 로그인" }).first().click();
  await header.getByText("mock-user").first().waitFor();
  await page.goto(U("/status/"));
  await page.getByRole("button", { name: "다시 확인", exact: true }).waitFor();
  await page.waitForFunction(() => !document.body.innerText.includes("확인 중..."), null, { timeout: 10000 });
}
async function assertStaysLoggedOut(label) {
  await header.getByRole("link", { name: "GitHub 로그인" }).first().waitFor();
  await page.waitForTimeout(1500);
  check(`${label}: login link remains`, await header.getByRole("link", { name: "GitHub 로그인" }).first().isVisible());
  check(`${label}: user name not restored`, (await header.getByText("mock-user").count()) === 0);
  check(`${label}: approved menu not restored`, (await header.getByRole("link", { name: "글 쓰기" }).count()) === 0);
  check(`${label}: admin menus not restored`, (await header.getByRole("link", { name: /^(관리|서비스 상태|상태)$/ }).count()) === 0 && (await header.getByRole("button", { name: /계정 메뉴/ }).count()) === 0);
  const real = await context.request.get(`${ORIGIN}${BASE}/api/auth/me`);
  check(`${label}: backend me is 401`, real.status() === 401, `status ${real.status()}`);
}
{
  // K1. me 보류 → 로그아웃 204 → 보류 해제 (리뷰 재현 순서)
  await loginApproved();
  let release;
  let captured;
  const gate = new Promise((r) => (release = r));
  const seen = new Promise((r) => (captured = r));
  await page.route("**/api/auth/session", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    captured();
    await gate;
    await route.fulfill({ response, body });
  });
  await page.getByRole("button", { name: "다시 확인", exact: true }).click();
  await seen;
  { const m = header.getByRole("button", { name: /계정 메뉴/ }).first(); if ((await m.getAttribute("aria-expanded")) !== "true") await m.click(); }
  await header.getByRole("button", { name: "로그아웃", exact: true }).first().click();
  await header.getByRole("link", { name: "GitHub 로그인" }).first().waitFor();
  release();
  await assertStaysLoggedOut("K1 stale me after logout");
  await page.unroute("**/api/auth/session");
}
{
  // K2. 로그아웃 요청 보류 중에 보낸 me(아직 authenticated)가 먼저 도착
  await loginApproved();
  let releaseLogout;
  const gate = new Promise((r) => (releaseLogout = r));
  await page.route("**/api/auth/logout", async (route) => {
    await gate;
    await route.continue();
  });
  { const m = header.getByRole("button", { name: /계정 메뉴/ }).first(); if ((await m.getAttribute("aria-expanded")) !== "true") await m.click(); }
  await header.getByRole("button", { name: "로그아웃", exact: true }).first().click();
  const meDone = page.waitForResponse((r) => r.url().endsWith("/api/auth/session"));
  await page.getByRole("button", { name: "다시 확인", exact: true }).click();
  const meRes = await meDone;
  check("K2 me during logout returned 200 (still authenticated server-side)", meRes.status() === 200, `status ${meRes.status()}`);
  releaseLogout();
  await assertStaysLoggedOut("K2 me during pending logout");
  await page.unroute("**/api/auth/logout");
}

check("console has no errors", consoleErrors.length === 0, consoleErrors.join(" | "));
console.log(`INFO external hosts requested by browser: ${[...externalHosts].join(", ") || "(none)"}`);

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\nRESULT ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
