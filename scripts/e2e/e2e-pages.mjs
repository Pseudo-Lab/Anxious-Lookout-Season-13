// Pages 정적 산출물 검증: API 없는 배포에서 화면이 깨지지 않고 /api 요청을 하지 않는지 확인한다.
import { chromium } from "playwright";

const ORIGIN = process.env.ORIGIN ?? "http://127.0.0.1:8080";
const BASE = process.env.BASE_PATH ?? "";
const U = (p) => `${ORIGIN}${BASE}${p}`;

// 클라이언트에서 늦게 그려지는 요소: 나타날 때까지 기다린 뒤 판정한다(즉시 isVisible()은 hydration과 경쟁).
async function appears(locator, timeout = 5000) {
  try {
    await locator.first().waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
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

// #28: 글·태그는 API(DB 발행본)에서 오므로 export에는 동적 경로 자리표시(_)만 있다. /view는 제거됐다.
for (const p of ["/", "/posts/", "/posts/_/", "/tags/", "/tags/_/", "/status/", "/write/", "/admin/", "/auth/login/", "/research/", "/research/material/", "/research/document/", "/research/material/new/", "/research/document/new/", "/public/", "/public/document/"]) {
  const r = await fetch(U(p));
  check(`GET ${p} -> 200`, r.status === 200, `status ${r.status}`);
}
{
  // #124: 대화 화면은 지워졌다. 예전 ?id= 링크도 404다.
  for (const p of ["/nope/", "/view/", "/research/session/", "/research/session/?id=x"]) {
    const r = await fetch(U(p));
    check(`GET ${p} -> 404`, r.status === 404, `status ${r.status}`);
  }
  const html = await (await fetch(U("/"))).text();
  const asset = /(?:src|href)="([^"]*\/_next\/static\/[^"]+\.(?:js|css))"/.exec(html)?.[1];
  check(`asset path uses base '${BASE}'`, asset?.startsWith(`${BASE}/_next/static/`), asset);
  check("static asset 200", (await fetch(`${ORIGIN}${asset}`)).status === 200);
}

const browser = await chromium.launch();
const page = await browser.newPage();
const apiRequests = [];
const consoleErrors = [];
page.on("request", (r) => { if (new URL(r.url()).pathname.includes("/api/")) apiRequests.push(r.url()); });
page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text()); });
const header = page.locator("header").first();
if (process.env.EXPECT_INSECURE === "1") {
  await page.goto(U("/"));
  check("origin is not a secure context (public IP HTTP 조건)", (await page.evaluate(() => window.isSecureContext)) === false);
}

await checkSiteIcons(page);

await page.goto(U("/"));
await page.waitForLoadState("networkidle");
check("header has no login link", (await header.getByRole("link", { name: "GitHub 로그인" }).count()) === 0);
check("header has no 확인 실패 button", (await header.getByRole("button", { name: /로그인 상태 확인 실패/ }).count()) === 0);
check("home shows no-API posts notice", await appears(page.getByText("API 서버가 없어 글을 제공하지 않습니다")));

await page.goto(U("/auth/login/"));
await page.waitForLoadState("networkidle");
check("login page shows no-API notice", await appears(page.getByText("API 서버가 없어 로그인을 제공하지 않습니다")));
check("login page has no GitHub login link", (await page.getByRole("link", { name: /GitHub로 계속하기/ }).count()) === 0);

// #94: 서비스 상태는 관리자만 본다. 정적 배포에는 로그인이 없으므로 메뉴가 없고, 주소로 들어오면 안내만 보인다.
check("header has no status link (admin only)", (await header.getByRole("link", { name: "상태" }).count()) === 0);
await page.goto(U("/status/"));
check("status page shows admin-only notice", await appears(page.getByText("서비스 상태는 관리자만 볼 수 있습니다.")));
check("status page shows no API details", !(await page.locator("main").innerText()).includes("API 상태"));

// M3 개인/공개 화면: API 없는 배포 안내만 표시하고 조회하지 않는다.
// #119 B2: 경로형 상세(자리표시 _ 하나)와 예전 ?id= 주소 모두 같은 안내
for (const p of ["/research/", "/research/material/?id=x", "/research/material/_/", "/research/document/_/", "/write/_/"]) {
  await page.goto(U(p));
  check(`${p} shows no-API notice`, await appears(page.getByText("API 서버가 없어 개인 자료 기능을 제공하지 않습니다")));
}
for (const p of ["/public/", "/public/document/?id=x", "/public/document/_/"]) {
  await page.goto(U(p));
  check(`${p} shows no-API notice`, await appears(page.getByText("API 서버가 없어 공개 문서를 제공하지 않습니다")));
}
check("header has no 내 연구/공개 문서 nav", (await header.getByRole("link", { name: /내 연구|공개 문서/ }).count()) === 0);

for (const p of ["/posts/", "/posts/_/", "/tags/", "/tags/_/"]) {
  await page.goto(U(p));
  check(`${p} shows no-API posts notice`, await appears(page.getByText("API 서버가 없어 글을 제공하지 않습니다")));
}

check("browser made no /api requests", apiRequests.length === 0, apiRequests.join(", "));
check("console has no errors", consoleErrors.length === 0, consoleErrors.join(" | "));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\nRESULT ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
