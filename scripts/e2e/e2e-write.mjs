// #28(+#31 W1–W3) 글 쓰기 화면 검증: 모의 글 API(mock-posts.mjs) 뒤의 Next standalone을 실제 브라우저로 확인한다.
// 실제 backend/DB가 아니다(계약 형태만 흉내 낸다). 실제 API 검증은 e2e-posts-live.mjs(IP*)에서 한다.
import { chromium, webkit } from "playwright";

const ORIGIN = process.env.ORIGIN ?? "http://127.0.0.1:8080";
const BASE = process.env.BASE_PATH ?? "";
const U = (p) => `${ORIGIN}${BASE}${p}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
async function appears(locator, timeout = 8000) {
  try {
    await locator.first().waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}
const setMock = (q) => fetch(`${ORIGIN}/__mock/set?${q}`).then((r) => r.json());
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const browser = await chromium.launch();
const pageErrors = [];
const context = await browser.newContext();
const page = await context.newPage();
page.on("pageerror", (e) => pageErrors.push(e.message));
// 대화상자는 기본으로 수락한다. dismissNext면 다음 하나만 취소한다(떠날 때 확인에서 "머무르기" 선택).
let dismissNext = false;
const dialogsSeen = [];
const dialogMessages = [];
page.on("dialog", (d) => {
  dialogsSeen.push(d.type());
  dialogMessages.push(d.message());
  if (dismissNext) {
    dismissNext = false;
    void d.dismiss();
  } else void d.accept();
});
const leaveGuarded = () =>
  page.evaluate(() => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });
const main = page.locator("main");

async function csrf() {
  return (await (await page.request.get(U("/api/auth/me"))).json()).csrfToken;
}
const api = {
  async get(path) {
    return (await page.request.get(U(`/api${path}`))).json();
  },
  async send(method, path, data) {
    const r = await page.request.fetch(U(`/api${path}`), {
      method,
      data,
      // #36 본문 쓰기는 계약 revision을 밝힌다(다른 요청에는 영향 없음)
      headers: { Origin: ORIGIN, "X-CSRF-Token": await csrf(), "Idempotency-Key": crypto.randomUUID(), "X-Post-Contract-Revision": "1.1" },
    });
    return { status: r.status(), body: await r.json() };
  },
};
// 자동 저장 뒤 주소가 그 초안으로 바뀔 때까지 기다린다(상태 문구가 주소 교체보다 먼저 보일 수 있다).
const draftParam = async () => {
  await page.waitForURL(/[?&]draft=/, { timeout: 10000 }).catch(() => {});
  return new URL(page.url()).searchParams.get("draft");
};
const idParam = () => /* #119 B2 경로형 */ new URL(page.url()).pathname.split("/").filter(Boolean).pop();
const saved = () => main.getByText("초안 자동 저장됨").first().waitFor({ timeout: 10000 });
// #153 임시저장은 편집기를 연 채로 둔다. 저장한 글 화면을 보려면 편집을 닫는다.
// 저장·발행 버튼은 1초 안에 이어 누른 것을 한 번으로 본다. 일부러 다시 누르는 것은 그 뒤에 한다.
let pressedAt = 0;
async function press(button) {
  await page.waitForTimeout(Math.max(0, 1100 - (Date.now() - pressedAt)));
  await button.click();
  pressedAt = Date.now();
}
const saveButton = () => main.getByRole("button", { name: "임시저장", exact: true });
async function saveAndClose() {
  await press(saveButton());
  await main.getByText(/^저장했습니다 · v\d+$/).waitFor({ timeout: 20000 });
  await main.getByRole("button", { name: /^편집 닫기/ }).click();
  await main.getByRole("button", { name: "내용 수정" }).waitFor({ timeout: 20000 });
}
// #32 본문은 블록 편집기다. 전부 지우고 줄마다 입력한다(입력 규칙: "# " 제목, **굵게**, `코드`). 줄 사이는 Enter(새 문단).
const bodyBox = () => main.locator(".ProseMirror");
async function writeBody(lines) {
  await bodyBox().waitFor({ timeout: 15000 });
  await bodyBox().click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Control+Alt+0");
  for (const [i, line] of lines.entries()) {
    if (i) await page.keyboard.press("Enter");
    await page.keyboard.type(line);
  }
}
async function pasteHtml(html) {
  await bodyBox().evaluate((el, h) => {
    const dt = new DataTransfer();
    dt.setData("text/html", h);
    dt.setData("text/plain", "");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, html);
}
const blockTypes = (content) => (content?.blocks ?? []).map((b) => b.type);
// #44: 이미지는 본문 도구 막대의 '이미지 올리기'로 넣는다(파일 선택 창 → 업로드 → 커서 위치). 버튼이 실제로 파일 선택을 여는지까지 본다.
async function uploadViaToolbar(file) {
  const button = main.getByRole("toolbar", { name: "서식", exact: true }).getByRole("button", { name: "이미지 올리기" });
  const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 10000 }), button.click()]);
  await chooser.setFiles(file);
}

await setMock("me=normal&health=normal&logout=normal&nextLogin=approved&access=approved");

// WP1. 비로그인
await page.goto(U("/write/"));
check("WP1. logged out /write/ asks login", await appears(main.getByText("로그인이 필요합니다")));

// WP2. 로그인 → 빈 목록
await page.goto(U("/"));
await page.locator("header").getByRole("link", { name: "GitHub 로그인" }).first().click();
await page.locator("header").getByText("mock-user").first().waitFor();
await page.locator("header").getByRole("link", { name: "글 쓰기" }).first().click();
await page.waitForURL(U("/write/"));
check("WP2. /write/ is the post index (not 준비 중)", (await appears(main.getByRole("heading", { name: "글 쓰기" }))) && !(await main.innerText()).includes("준비 중"));
check("WP2. empty list notice", await appears(main.getByText("아직 저장한 글이 없습니다")));

// 연결할 문서(비공개)와 그 문서가 가리키는 자료(#31 W3) 준비
const docA = (await api.send("POST", "/research/documents", { title: "바탕 문서 A", content: "문서 A 본문 비밀 문장" })).body;
check("WP3. setup: document", !!docA.id, JSON.stringify(docA).slice(0, 120));
const material = async (title, sourceUrl, content) =>
  (await api.send("POST", "/research/materials", { title, sourceUrl, collectedAt: "2026-10-18T00:00:00Z", contentKind: "excerpt", content })).body;
const relate = (docId, materialId) => api.send("POST", "/research/relations", { source: { type: "document", id: docId }, target: { type: "material", id: materialId }, kind: "supports", description: "e2e 근거" });
const matA = await material("문서 A의 자료", "https://example.com/source-a", "자료 A 본문 비밀 메모");
const matB = await material("직접 고른 자료", "https://example.com/source-b", "자료 B 본문 비밀 메모");
check("WP3. setup: materials + document->material relation", !!matA.id && !!matB.id && (await relate(docA.id, matA.id)).status === 201);

// WP3. 새 글: 주소 입력 없음(#31 W1), 요약 입력 없음(#44), 태그, 문서 연결·열람과 자료 자동 포함·직접 추가(W3), 자체 이미지 미리보기, 자동 저장·복구, 저장
await main.getByRole("link", { name: "새 글 쓰기" }).click();
await page.waitForURL(U("/write/new/"));
await main.getByLabel("제목").fill("첫 글");
check("WP3. #37: editor shows no public address (input or note)", (await main.getByLabel(/주소/).count()) === 0 && !(await main.innerText()).includes("공개 주소"));
check(
  "WP3. #44: no summary input and no image/cover panel",
  (await main.getByRole("button", { name: "요약 추가(선택)" }).count()) === 0 &&
    (await main.getByLabel("요약").count()) === 0 &&
    (await main.getByRole("region", { name: "이미지" }).count()) === 0 &&
    (await main.getByText("표지", { exact: false }).count()) === 0
);
const tagBox = main.getByLabel("태그", { exact: true });
await tagBox.fill("AI,");
await tagBox.fill("테스트");
await tagBox.press("Enter");
await tagBox.fill("AI");
await tagBox.press("Enter");
check("WP3. tags added, duplicate ignored", (await main.getByRole("button", { name: /^태그 .* 빼기$/ }).count()) === 2);
// 자료 찾기는 읽기 전용 POST: CSRF만 보내고 Idempotency-Key는 보내지 않는다
const resolveRequests = [];
page.on("request", (r) => {
  if (r.url().includes("/api/research/post-material-options/resolve")) resolveRequests.push({ headers: r.headers(), body: r.postDataJSON() });
});
await main.getByRole("button", { name: "문서 연결" }).click();
await main.getByLabel("연결할 문서 찾기").fill("바탕");
await main.getByRole("button", { name: "바탕 문서 A 연결" }).click();
const links = main.getByRole("region", { name: "연결 문서" });
check("WP3. linked document listed", await appears(links.getByText("바탕 문서 A")));
const mats = main.getByRole("region", { name: "바탕이 된 자료" });
check("WP3. W3: linking a document adds its material (auto)", await appears(mats.locator("li", { hasText: "문서 A의 자료" }).getByText("문서에서 자동 포함", { exact: false })));
check(
  "WP3. W3: resolve sent with CSRF, without Idempotency-Key",
  resolveRequests.length === 1 && !!resolveRequests[0].headers["x-csrf-token"] && !("idempotency-key" in resolveRequests[0].headers) && JSON.stringify(resolveRequests[0].body) === JSON.stringify({ documentIds: [docA.id] }),
  JSON.stringify(resolveRequests.map((r) => [Object.keys(r.headers), r.body]))
);
await mats.getByRole("button", { name: "자료 추가" }).click();
await mats.getByLabel("추가할 자료 찾기").fill("직접");
await mats.getByRole("button", { name: "직접 고른 자료 추가" }).click();
check("WP3. W3: material added directly", await appears(mats.locator("li", { hasText: "직접 고른 자료" }).getByText("직접 추가")));
check("WP3. W3: source URL shown", await appears(mats.getByRole("link", { name: "https://example.com/source-a" })));
await links.getByRole("button", { name: "열람" }).click();
check("WP3. linked document body readable", await appears(links.getByText("문서 A 본문 비밀 문장")));
await writeBody(["# 첫 글 본문"]);
await page.keyboard.press("Enter");
// 외부 이미지·iframe이 섞인 HTML을 붙여 넣어도 글자만 들어온다(이미지는 자체 업로드 imageId로만)
await pasteHtml('<p>붙인 글<img src="https://example.com/x.png"></p><iframe src="https://example.com/frame"></iframe>');
// 이미지 올리기(#44 도구 막대): 원본 바이트 POST → 본문 커서 위치에 이미지 블록(imageId) 삽입
await uploadViaToolbar({ name: "그림 (1).png", mimeType: "image/png", buffer: PNG });
check("WP3. #44: toolbar upload inserts an image block", await appears(bodyBox().locator("figure[data-type=post-image]")));
const uploads = await api.get("/research/post-images");
const IMG = uploads.items[0]?.id;
check("WP3. upload stored (raw bytes, own image)", uploads.items.length === 1 && uploads.items[0].url === `${BASE}/api/media/post-images/${IMG}`, JSON.stringify(uploads.items));
const figure = bodyBox().locator("figure[data-type=post-image]");
await figure.locator("img").first().waitFor();
const imgs = await bodyBox().locator("img").evaluateAll((els) => els.map((e) => [e.getAttribute("src"), e.naturalWidth]));
check("WP3. #32: image block inserted by imageId (own image loads for owner)", imgs.length === 1 && imgs[0][0] === `${BASE}/api/media/post-images/${IMG}` && imgs[0][1] > 0, JSON.stringify(imgs));
check("WP3. #32: alt text taken from the file name", (await figure.getByLabel("대체 텍스트").inputValue()) === "그림 (1)");
check("WP3. #32: pasted external image/iframe not inserted, text kept", (await bodyBox().locator("iframe").count()) === 0 && (await bodyBox().innerText()).includes("붙인 글"));
// 올릴 수 없는 형식은 보내기 전에 막는다
await uploadViaToolbar({ name: "a.gif", mimeType: "image/gif", buffer: Buffer.from("GIF89a") });
check("WP3. gif refused client-side", await appears(main.getByText("PNG, JPEG, WebP 이미지만", { exact: false })));
check("WP3. gif not uploaded", (await api.get("/research/post-images")).items.length === 1);
await saved();
const draftId = await draftParam();
check("WP3. autosave: address bound to draft", !!draftId);
const d1 = await api.get(`/research/post-drafts/${draftId}`);
check(
  "WP3. #32: draft content is a post-blocks document (heading, pasted text, image by id)",
  d1.content?.format === "post-blocks" &&
    blockTypes(d1.content).join(",") === "heading,paragraph,image" &&
    d1.content.blocks[2].imageId === IMG &&
    d1.textProjection.startsWith("첫 글 본문\n\n붙인 글"),
  JSON.stringify({ types: blockTypes(d1.content), projection: d1.textProjection })
);
check(
  "WP3. autosave: all post fields in draft (no slug, explicit materials)",
  d1.slug === "" &&
    d1.coverImageId === null &&
    JSON.stringify(d1.tags) === JSON.stringify(["AI", "테스트"]) &&
    JSON.stringify(d1.documentIds) === JSON.stringify([docA.id]) &&
    JSON.stringify(d1.materialIds) === JSON.stringify([matA.id, matB.id]) &&
    d1.description === "" &&
    d1.postId === null,
  JSON.stringify({ slug: d1.slug, tags: d1.tags, documentIds: d1.documentIds, materialIds: d1.materialIds })
);
await page.reload();
await main.getByLabel("제목").waitFor();
check(
  "WP3. reload restores draft (title, tags, documents, materials)",
  (await main.getByLabel("제목").inputValue()) === "첫 글" &&
    (await appears(bodyBox().getByRole("heading", { name: "첫 글 본문" }))) &&
    (await main.getByRole("button", { name: "태그 테스트 빼기" }).count()) === 1 &&
    (await appears(links.getByText("바탕 문서 A"))) &&
    (await appears(mats.locator("li", { hasText: "문서 A의 자료" }).getByText("문서에서 자동 포함", { exact: false }))) &&
    (await appears(mats.locator("li", { hasText: "직접 고른 자료" }).getByText("직접 추가")))
);
// 새 글을 임시저장해도 편집을 계속할 수 있고, 새로고침하면 만들어진 글로 간다
await press(saveButton());
check("WP3. #153: saved as v1, the editor stays open", (await appears(main.getByText("저장했습니다 · v1", { exact: true }))) && (await bodyBox().isVisible()) && (await main.getByLabel("제목").inputValue()) === "첫 글");
await page.reload();
await page.waitForURL(/\/write\/[0-9a-f-]{36}\//);
const postId = idParam();
check("WP3. reloading after the first save opens the post page", await appears(main.getByRole("heading", { name: "첫 글" })));
const p1 = await api.get(`/research/posts/${postId}`);
const slug1 = p1.latestVersion.slug;
check(
  "WP3. commit: v1, server-generated slug, material sources, draft closed",
  p1.latestVersion.number === 1 &&
    /^post-[0-9a-f]{32}$/.test(slug1) &&
    JSON.stringify(p1.latestVersion.materialSources) === JSON.stringify([{ materialId: matA.id, documentIds: [docA.id] }, { materialId: matB.id, documentIds: [] }]) &&
    (await api.get(`/research/post-drafts/${draftId}`)).state === "committed",
  JSON.stringify({ slug1, sources: p1.latestVersion.materialSources })
);
// #109: 제목 아래 줄은 `v{n} · 수정 {날짜}`만. 주소·작성 시각은 없고, 발행 전에는 공개 주소 링크도 없다.
{
  const meta = main.locator("article > header > p", { hasText: /^v1 · 수정 / });
  check("WP3. #109: meta line is version and updated time only", await appears(meta));
  // #109 리뷰 minor(이월): 메타 줄이 없으면 기본 30초를 기다려 던지지 않고 바로 빈 값으로 기록해, 뒤의 주소 단언이 계속 돌게 한다
  const metaText = (await meta.count()) > 0 ? ((await meta.first().textContent({ timeout: 2000 }).catch(() => "")) ?? "") : "";
  check("WP3. #109: meta line has no address or created time", !metaText.includes("주소") && !metaText.includes("작성"), metaText);
  // #119 O7(PM: #109의 예외): 발행 패널에만 발행할 때 나갈 주소를 글자로 보인다(링크 없음). 제목 아래 메타 줄·머리글에는 주소가 없다(#109).
  const publishRegion = main.getByRole("region", { name: "발행" });
  check("O7. publish panel shows the address it will publish to (text, no link)", (await appears(publishRegion.getByText(`/posts/${slug1}/`, { exact: true }))) && (await main.getByRole("link", { name: "공개 글 보기" }).count()) === 0);
  check("WP3. #109: header and meta line carry no address", !((await main.locator("article > header").innerText()).includes("/posts/")));
}

// WP3b. 리뷰 F1: 업로드를 기다리는 동안 바꾼 제목·본문·메타를 업로드 완료가 되돌리지 않는다. 그동안 저장·버리기는 잠긴다.
{
  await page.goto(U("/write/new/"));
  await main.getByLabel("제목").fill("업로드 전 제목");
  await writeBody(["업로드 전 본문"]);
  let release;
  const held = new Promise((r) => (release = r));
  const hold = async (route) => {
    if (route.request().method() === "POST") await held;
    return route.continue().catch(() => {});
  };
  await page.route("**/api/research/post-images", hold);
  await uploadViaToolbar({ name: "slow.png", mimeType: "image/png", buffer: PNG });
  await main.getByText("이미지를 올리는 중입니다", { exact: false }).waitFor();
  check("WP3b. save/discard locked during upload", (await saveButton().isDisabled()) && (await main.getByRole("button", { name: "초안 버리기…" }).isDisabled()));
  await main.getByLabel("제목").fill("업로드 중 바꾼 제목");
  // #44: 도구 막대 업로드는 올리기 시작한 자리(자리표시)에 넣는다. 그 자리는 두고 앞에 글을 더 쓴다(자리를 지우는 경우는 WP3b2)
  await bodyBox().click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("업로드 중 바꾼 ");
  await main.getByLabel("태그", { exact: true }).fill("업로드중");
  await main.getByLabel("태그", { exact: true }).press("Enter");
  release();
  await bodyBox().locator("figure[data-type=post-image]").waitFor({ timeout: 15000 });
  await page.unroute("**/api/research/post-images", hold);
  const body = await bodyBox().innerText();
  check(
    "WP3b. latest title/body/meta kept, image inserted",
    (await main.getByLabel("제목").inputValue()) === "업로드 중 바꾼 제목" &&
      body.startsWith("업로드 중 바꾼 업로드 전 본문") &&
      (await bodyBox().locator("figure[data-type=post-image]").getByLabel("대체 텍스트").inputValue()) === "slow" &&
      (await main.getByRole("button", { name: "태그 업로드중 빼기" }).count()) === 1,
    JSON.stringify(body)
  );
  check("WP3b. save unlocked after upload", !(await saveButton().isDisabled()));
  await saved();
  const d = await api.get(`/research/post-drafts/${await draftParam()}`);
  check(
    "WP3b. server draft has the latest input",
    d.title === "업로드 중 바꾼 제목" && d.description === "" && d.textProjection.startsWith("업로드 중 바꾼 업로드 전 본문") && blockTypes(d.content).includes("image"),
    JSON.stringify({ projection: d.textProjection, types: blockTypes(d.content) })
  );
  await main.getByRole("button", { name: "초안 버리기…" }).click();
  await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
  await main.getByText("초안을 버렸습니다").waitFor();
}

// WP3b2. #44: 업로드를 기다리는 동안 본문을 통째로 지워 넣을 자리가 없어지면 넣지 않고 다시 올리라고 안내한다(내 이미지 목록은 없다)
{
  await page.goto(U("/write/new/"));
  await main.getByLabel("제목").fill("자리 없어짐");
  await writeBody(["지울 본문"]);
  let release;
  const held = new Promise((r) => (release = r));
  const hold = async (route) => {
    if (route.request().method() === "POST") await held;
    return route.continue().catch(() => {});
  };
  await page.route("**/api/research/post-images", hold);
  await uploadViaToolbar({ name: "gone.png", mimeType: "image/png", buffer: PNG });
  await main.getByText("이미지를 올리는 중입니다", { exact: false }).waitFor();
  await writeBody(["새로 쓴 본문"]);
  release();
  const told = await appears(main.getByText("넣을 자리가 없어져 본문에 넣지 않았습니다. 이미지를 다시 올려 주세요."));
  await page.unroute("**/api/research/post-images", hold);
  check("WP3b2. upload whose place was deleted is not inserted, and asks to upload again", told && (await bodyBox().locator("figure[data-type=post-image]").count()) === 0 && !(await main.innerText()).includes("내 이미지"));
  // #141 이미 올린 파일을 다시 올리면 기존 이미지가 온다: 두 번 넣어도 저장된 이미지는 하나다
  const figures = bodyBox().locator("figure[data-type=post-image] img[src]");
  for (const n of [1, 2]) {
    await bodyBox().locator("p", { hasText: "새로 쓴 본문" }).click();
    await page.keyboard.press("End");
    await uploadViaToolbar({ name: `again-${n}.png`, mimeType: "image/png", buffer: PNG });
    await figures.nth(n - 1).waitFor();
  }
  const srcs = await figures.evaluateAll((els) => els.map((e) => e.getAttribute("src")));
  check("WP3b2. the same file again reuses the stored image", srcs.length === 2 && srcs.every((s) => s === `${BASE}/api/media/post-images/${IMG}`) && (await api.get("/research/post-images")).items.length === 1, JSON.stringify(srcs));
  await saved();
  await main.getByRole("button", { name: "초안 버리기…" }).click();
  await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
  await main.getByText("초안을 버렸습니다").waitFor();
}

// WP3c. 리뷰 M1: 상한을 넘은 본문(화면 입력 ≠ 저장 가능한 본문)은 고칠 때까지 새 글 저장을 막고, 떠날 때 확인한다.
//        서버 초안은 마지막 유효 본문이며, 고친 뒤 저장한 버전은 화면에 보이던 본문과 같다.
{
  await page.goto(U("/write/new/"));
  await main.getByLabel("제목").fill("상한 회귀");
  await writeBody(["kept-valid"]);
  await saved();
  const validDraft = await draftParam();
  // 본문에 표식 문장을 넣어 브라우저 저장소에 본문이 남지 않는지도 확인한다(리뷰 round3 M3)
  await page.keyboard.insertText("민감한표식" + "x".repeat(20001));
  const reason = main.getByText("저장할 수 있는 크기·개수 상한을 넘었습니다", { exact: false });
  check("WP3c. M1: over-limit body shows the reason", await appears(reason));
  check("WP3c. M1: save blocked while the body is invalid", await saveButton().isDisabled());
  check("WP3c. M1: explicit discard stays available", !(await main.getByRole("button", { name: "초안 버리기…" }).isDisabled()));
  const prevented = await page.evaluate(() => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });
  check("WP3c. M1: leaving the page asks for confirmation", prevented);
  const kept = await api.get(`/research/post-drafts/${validDraft}`);
  check("WP3c. M1: server draft keeps the last valid body (not the over-limit input)", kept.textProjection === "kept-valid", JSON.stringify(kept.textProjection?.slice(0, 40)));
  // round2: 실제 내부 Link 이동 → 뒤로가기, 그리고 새로고침 뒤에도 저장 못 한 본문을 경고와 함께 되살린다
  const restoredOk = async () =>
    (await appears(reason)) &&
    (await bodyBox().innerText()).includes("kept-valid민감한표식" + "x".repeat(100)) &&
    (await saveButton().isDisabled());
  // round3 M1: 브라우저 저장소가 가득 차 쓰기가 실패해도(QuotaExceededError) 내부 이동 뒤 입력을 잃지 않는다
  await page.evaluate(() => {
    window.__setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function () {
      throw new DOMException("quota", "QuotaExceededError");
    };
  });
  await main.getByRole("link", { name: "← 내 글" }).click();
  await page.waitForURL(U("/write/"));
  await page.goBack();
  await page.waitForURL(/\/write\/new\/\?draft=/);
  check("WP3c. M1: after an in-app Link and Back, the unsaved body is restored with the warning and save stays blocked", await restoredOk());
  check("WP3c. M1: restore notice shown", await appears(main.getByText("저장하지 못하고 떠났던 본문을 되살렸습니다", { exact: false })));
  await page.evaluate(() => {
    Storage.prototype.setItem = window.__setItem;
  });
  const atRest = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  check("WP3c. M3: the unsaved body is never written to browser storage", !atRest.includes("민감한표식"));
  check("WP3c. M1: server draft still the last valid body after leaving", (await api.get(`/research/post-drafts/${validDraft}`)).textProjection === "kept-valid");
  // round4: 편집기를 떠난 글 목록에서도(편집기 unmount) 버퍼가 남아 있는 동안 새로고침·닫기 전에 확인한다
  await main.getByRole("link", { name: "← 내 글" }).click();
  await page.waitForURL(U("/write/"));
  await bodyBox().waitFor({ state: "detached" });
  check("WP3c. round4: on the post list (editor gone) leaving still asks while the buffer exists", await leaveGuarded());
  // 실제 새로고침에서 "머무르기"를 고르면 이동하지 않고 버퍼가 남는다
  const before = dialogsSeen.length;
  dismissNext = true;
  await page.reload({ timeout: 5000 }).catch(() => {});
  dismissNext = false;
  check("WP3c. round4: real reload shows the leave dialog", dialogsSeen.slice(before).includes("beforeunload"), JSON.stringify(dialogsSeen.slice(before)));
  await page.goBack();
  await page.waitForURL(/\/write\/new\/\?draft=/);
  check("WP3c. round4: after cancelling the leave, the unsaved body is still restored", await restoredOk());
  await writeBody(["kept-valid 고침"]);
  check("WP3c. M1: fixing the body lifts the block", (await reason.count()) === 0 && !(await saveButton().isDisabled()));
  await saveAndClose();
  await page.waitForURL(/\/write\/[0-9a-f-]{36}\//);
  const fixed = await api.get(`/research/posts/${idParam()}`);
  check("WP3c. M1: saved version equals what the screen showed", fixed.latestVersion.textProjection === "kept-valid 고침", JSON.stringify(fixed.latestVersion.textProjection));
  check("WP3c. round4: after fixing and saving, leaving no longer asks", !(await leaveGuarded()));
}

// WP3d. round4: 저장 못 한 본문을 남긴 채 떠났다가 돌아와 초안을 버리면(명시적 폐기) 떠날 때 확인도 풀린다
{
  await page.goto(U("/write/new/"));
  await main.getByLabel("제목").fill("버릴 상한 초안");
  await writeBody(["discard-base"]);
  await saved();
  await page.keyboard.insertText("x".repeat(20001));
  await main.getByText("저장할 수 있는 크기·개수 상한을 넘었습니다", { exact: false }).waitFor();
  await main.getByRole("link", { name: "← 내 글" }).click();
  await page.waitForURL(U("/write/"));
  await page.goBack();
  await page.waitForURL(/\/write\/new\/\?draft=/);
  await main.getByText("저장할 수 있는 크기·개수 상한을 넘었습니다", { exact: false }).waitFor();
  await main.getByRole("button", { name: "초안 버리기…" }).click();
  await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
  await main.getByText("초안을 버렸습니다").waitFor();
  check("WP3d. round4: explicit discard releases the leave confirmation", !(await leaveGuarded()));
}

// WP3e. #36 리뷰 M1: 서버가 새 문서 계약을 요구해 저장을 거절한 동안의 입력(제목·본문·글 정보)은 앱 안 이동·뒤로가기 뒤에도
// 되살아나고, 새로고침·닫기는 확인으로 막는다. 서버가 다시 받으면 저장되고 확인이 풀린다. 새 글·기존 초안 모두.
{
  const upgrade = () => main.getByText("새 버전의 편집기가 있습니다", { exact: false });
  const notice = () => main.getByText("저장하지 못하고 떠났던 입력", { exact: false });
  const bodyText = async () => (await bodyBox().innerText()).replace(/\s+/g, " ").trim();
  const viaHome = async () => {
    const before = dialogsSeen.length;
    await page.locator("header").getByRole("link").first().click();
    await page.waitForURL(U("/"));
    const asked = dialogsSeen.length !== before;
    const guarded = await leaveGuarded();
    await page.goBack();
    await bodyBox().waitFor({ timeout: 15000 });
    return { asked, guarded };
  };
  await setMock("postRevision=1.2");
  try {
    // 새 글
    await page.goto(U("/write/new/"));
    await main.getByLabel("제목").fill("거절 제목");
    await writeBody(["거절 본문"]);
    await upgrade().waitFor({ timeout: 15000 });
    await main.getByLabel("제목").fill("거절 제목 고침");
    await main.getByLabel("태그", { exact: true }).fill("보존태그");
    await main.getByLabel("태그", { exact: true }).press("Enter");
    await bodyBox().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" 추가");
    await page.waitForTimeout(300);
    const nav = await viaHome();
    check("WP3e. new post: in-app link leaves without a dialog; leaving the site from there still asks", !nav.asked && nav.guarded, JSON.stringify(nav));
    check(
      "WP3e. new post: title, body and tags are restored after Back, with a notice",
      (await main.getByLabel("제목").inputValue()) === "거절 제목 고침" && (await bodyText()) === "거절 본문 추가" && (await main.getByText("보존태그").count()) > 0 && (await notice().count()) === 1,
      `${await main.getByLabel("제목").inputValue()} | ${await bodyText()}`
    );
    await upgrade().waitFor({ timeout: 15000 });
    const before = dialogsSeen.length;
    dismissNext = true;
    await page.reload({ timeout: 5000 }).catch(() => {});
    dismissNext = false;
    check("WP3e. new post: cancelling a reload asks and keeps the input", dialogsSeen.slice(before).includes("beforeunload") && (await main.getByLabel("제목").inputValue()) === "거절 제목 고침");
    // 서버가 다시 받으면: 다시 열 때 되살린 입력이 저장되고 버퍼·떠날 때 확인이 풀린다
    await setMock("postRevision=1.1");
    await viaHome();
    await page.waitForURL(/[?&]draft=/, { timeout: 15000 }).catch(() => {});
    await saved();
    const made = await api.get(`/research/post-drafts/${await draftParam()}`);
    check("WP3e. new post: once accepted, the restored input is what the server saved", made.title === "거절 제목 고침" && made.textProjection === "거절 본문 추가" && made.tags.includes("보존태그"), JSON.stringify({ t: made.title, p: made.textProjection, tags: made.tags }));
    check("WP3e. new post: after saving, leaving no longer asks", !(await leaveGuarded()));
    await main.getByRole("button", { name: "초안 버리기…" }).click();
    await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
    await main.getByText("초안을 버렸습니다").waitFor();

    // 기존 초안
    const content = { format: "post-blocks", version: 1, blocks: [{ id: crypto.randomUUID(), type: "paragraph", runs: [{ text: "초안 기준", marks: [] }], align: "left" }] };
    const base = await api.send("POST", "/research/post-drafts", { title: "기존 초안", content, description: "", tags: [], coverImageId: null, documentIds: [] });
    check("WP3e. existing draft: setup", base.status === 201, String(base.status));
    await page.goto(U(`/write/new/?draft=${base.body.id}`));
    await bodyBox().waitFor({ timeout: 15000 });
    await setMock("postRevision=1.2");
    await main.getByLabel("제목").fill("기존 초안 고침");
    await bodyBox().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" 거절됨");
    await upgrade().waitFor({ timeout: 15000 });
    const nav2 = await viaHome();
    check(
      "WP3e. existing draft: after an in-app link and Back, the rejected edits are restored over the saved draft",
      !nav2.asked && nav2.guarded && (await main.getByLabel("제목").inputValue()) === "기존 초안 고침" && (await bodyText()) === "초안 기준 거절됨",
      `${JSON.stringify(nav2)} ${await bodyText()}`
    );
    check("WP3e. existing draft: the server draft is unchanged while rejected", (await api.get(`/research/post-drafts/${base.body.id}`)).title === "기존 초안");
    await upgrade().waitFor({ timeout: 15000 });
    // 명시적으로 버리면 버퍼와 떠날 때 확인도 풀린다
    await main.getByRole("button", { name: "초안 버리기…" }).click();
    await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
    await main.getByText("초안을 버렸습니다").waitFor();
    check("WP3e. existing draft: discarding releases the leave confirmation", !(await leaveGuarded()));
  } finally {
    await setMock("postRevision=1.1");
  }
}

// WP3g. #141 r1 blocker: 이어 쓰던 초안을 원래 내용으로 되돌려 저장하면 초안이 닫힌다. 그 뒤 저장하지 못한 입력(상한 초과, 서버 거절)도
//        화면을 떠났다 돌아오면 되살아난다.
for (const kind of ["over the limit", "rejected"]) {
  const content = { format: "post-blocks", version: 1, blocks: [{ id: crypto.randomUUID(), type: "paragraph", runs: [{ text: "기준 본문", marks: [] }], align: "left" }] };
  const d = (await api.send("POST", "/research/post-drafts", { title: "되돌린 초안", content, description: "", tags: [], coverImageId: null, documentIds: [] })).body;
  const { post } = (await api.send("POST", `/research/post-drafts/${d.id}/commit`, { expectedDraftRevision: d.revision })).body;
  const title = main.getByLabel("제목", { exact: true });
  const draftNow = async () => (await api.get(`/research/posts/${post.id}/draft`)).draft;
  await page.goto(U(`/write/${post.id}/`));
  await main.getByRole("button", { name: "내용 수정" }).click();
  await bodyBox().waitFor({ timeout: 15000 });
  await title.fill("잠깐 고친 제목");
  await saved();
  await page.reload();
  await main.getByRole("button", { name: "초안 이어서 편집" }).click();
  await bodyBox().waitFor({ timeout: 15000 });
  await title.fill("되돌린 초안");
  await press(saveButton());
  const told = await appears(main.getByText("바뀐 내용이 없어 새 버전을 만들지 않았습니다."));
  check(`WP3g. ${kind}: resumed draft undone and saved: no draft left`, told && (await draftNow()) === null);
  try {
    if (kind === "rejected") {
      await setMock("postRevision=1.2");
      await title.fill("거절된 새 제목");
      await main.getByText("새 버전의 편집기가 있습니다", { exact: false }).waitFor({ timeout: 15000 });
    } else {
      await bodyBox().locator("p").first().click();
      await page.keyboard.press("End");
      await page.keyboard.insertText("되돌린뒤표식" + "x".repeat(20001));
      await main.getByText("저장할 수 있는 크기·개수 상한을 넘었습니다", { exact: false }).waitFor();
    }
    await main.getByRole("link", { name: "← 내 글" }).click();
    await page.waitForURL(U("/write/"));
    await page.goBack();
    await main.getByRole("button", { name: "내용 수정" }).click();
    await bodyBox().waitFor({ timeout: 15000 });
    const back = await appears(main.getByText("저장하지 못하고 떠났던", { exact: false }));
    const input = kind === "rejected" ? await title.inputValue() : await bodyBox().innerText();
    check(`WP3g. ${kind}: input typed after that is restored on return`, back && input.includes(kind === "rejected" ? "거절된 새 제목" : "기준 본문되돌린뒤표식"), input.slice(0, 60));
  } finally {
    await page.goto(U("/write/"));
    await setMock("postRevision=1.1");
  }
  await api.send("DELETE", `/research/posts/${post.id}`, { expectedVersion: post.version });
}

// WP3f. 리뷰 round2 M1: 되살린 입력을 다시 저장하는 요청이 끝나기 전에 또 떠나도 입력을 잃지 않는다.
// 그 요청이 409·네트워크 실패로 끝나면 버퍼(그 사이 고친 입력 포함)가 남아 다시 되살아나고, 늦게라도 성공하면 버퍼와 떠날 때 확인이 풀린다.
{
  const upgrade = () => main.getByText("새 버전의 편집기가 있습니다", { exact: false });
  const bodyText = async () => (await bodyBox().innerText()).replace(/\s+/g, " ").trim();
  const leave = async () => {
    await page.locator("header").getByRole("link").first().click();
    await page.waitForURL(U("/"));
  };
  const back = async () => {
    await page.goBack();
    await bodyBox().waitFor({ timeout: 15000 });
  };
  // 초안 저장(PUT)을 잡아 두었다가 원하는 결과로 돌려준다
  let held = [];
  // 네트워크 실패로 끝낸 요청은 닫힌 편집기가 같은 key로 다시 보낸다. 그 재시도는 바로 실패시켜 뒤 단계와 섞이지 않게 한다.
  const failedKeys = new Set();
  const hold = (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    if (failedKeys.has(route.request().headers()["idempotency-key"])) return route.abort("failed");
    held.push(route);
  };
  const waitHeld = async () => {
    for (let i = 0; i < 100 && !held.length; i++) await page.waitForTimeout(100);
    return held.length > 0;
  };
  const content = { format: "post-blocks", version: 1, blocks: [{ id: crypto.randomUUID(), type: "paragraph", runs: [{ text: "saved-base", marks: [] }], align: "left" }] };
  const base = await api.send("POST", "/research/post-drafts", { title: "느린 저장", content, description: "", tags: [], coverImageId: null, documentIds: [] });
  const draftUrl = /\/research\/post-drafts\/[^/]+$/;
  await page.goto(U(`/write/new/?draft=${base.body.id}`));
  await bodyBox().waitFor({ timeout: 15000 });
  await setMock("postRevision=1.2");
  try {
    await bodyBox().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" UNSAVED-NEW-TEXT");
    await upgrade().waitFor({ timeout: 15000 });
    await leave();
    await setMock("postRevision=1.1");
    // (1) 되살린 입력의 저장을 잡아 둔 채 고치고 다시 떠난다 → 409로 끝낸다 → 돌아오면 고친 것까지 남아 있다
    await page.route(draftUrl, hold);
    await back();
    const sent = await waitHeld();
    await bodyBox().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" MORE");
    await page.waitForTimeout(300);
    await leave();
    check("WP3f. leaving while the restored save is pending keeps the leave guard", sent && (await leaveGuarded()), `held=${held.length}`);
    for (const r of held.splice(0)) await r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "post_contract_upgrade_required", message: "x", details: { requiredRevision: "1.2" } } }) });
    await page.waitForTimeout(500);
    check("WP3f. after that save is refused (409), the guard is still on", await leaveGuarded());
    await back();
    check("WP3f. back again: the input including edits made during the pending save is restored", (await bodyText()) === "saved-base UNSAVED-NEW-TEXT MORE", await bodyText());
    // (2) 같은 상황에서 네트워크 실패
    await waitHeld();
    await leave();
    for (const r of held.splice(0)) {
      failedKeys.add(r.request().headers()["idempotency-key"]);
      await r.abort("failed");
    }
    await page.waitForTimeout(500);
    check("WP3f. after a network failure of the pending save, the guard is still on", await leaveGuarded());
    await back();
    check("WP3f. back again after the network failure: input restored", (await bodyText()) === "saved-base UNSAVED-NEW-TEXT MORE", await bodyText());
    // (4) 리뷰 round3: 잡아 둔 저장(A) 중에 더 고치고 떠난다 → A는 늦게 성공, 이어 보낸 최신 저장(B)은 409 → 돌아오면 더 고친 입력까지 남는다
    await waitHeld();
    await bodyBox().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" MORE2");
    await page.waitForTimeout(300);
    await leave();
    for (const r of held.splice(0)) await r.continue();
    const followUp = await waitHeld();
    for (const r of held.splice(0)) await r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "post_contract_upgrade_required", message: "x", details: { requiredRevision: "1.2" } } }) });
    await page.waitForTimeout(500);
    const mid = await api.get(`/research/post-drafts/${base.body.id}`);
    check("WP3f. earlier save succeeded late, the follow-up save was refused, the guard is still on", followUp && mid.textProjection === "saved-base UNSAVED-NEW-TEXT MORE" && (await leaveGuarded()), `${followUp} ${mid.textProjection}`);
    await back();
    check("WP3f. back again: the newer input (after the late success) is restored, not dropped as another tab's", (await bodyText()) === "saved-base UNSAVED-NEW-TEXT MORE MORE2", await bodyText());
    // (3) 늦게 성공: 떠난 뒤 저장이 끝나면 버퍼와 확인이 풀리고, 서버 초안에 그 입력이 있다
    await waitHeld();
    await leave();
    for (const r of held.splice(0)) await r.continue();
    await page.waitForTimeout(1000);
    const after = await api.get(`/research/post-drafts/${base.body.id}`);
    check("WP3f. a late successful save stores the input and releases the guard", after.textProjection === "saved-base UNSAVED-NEW-TEXT MORE MORE2" && !(await leaveGuarded()), `${after.textProjection} guard=${await leaveGuarded()}`);
    await page.unroute(draftUrl, hold);
    await back();
    check("WP3f. re-opened after the late save: the server draft is shown without a stale restore", (await bodyText()) === "saved-base UNSAVED-NEW-TEXT MORE MORE2" && (await main.getByText("저장하지 못하고 떠났던 입력", { exact: false }).count()) === 0, await bodyText());
    await main.getByRole("button", { name: "초안 버리기…" }).click();
    await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
    await main.getByText("초안을 버렸습니다").waitFor();
  } finally {
    await page.unroute(draftUrl, hold).catch(() => {});
    await setMock("postRevision=1.1");
  }
}

// WP4. #31: 자료만 바탕으로 한 글, 보관 자료 제외, 문서 해제 뒤에도 자료 유지, 요약 없는 글의 목록 발췌(W2)
{
  const docB = (await api.send("POST", "/research/documents", { title: "바탕 문서 B", content: "문서 B" })).body;
  const matOld = await material("보관할 자료", "https://example.com/old", "보관 자료 본문");
  await relate(docB.id, matOld.id);
  await relate(docB.id, matA.id);
  await api.send("DELETE", `/research/materials/${matOld.id}`, { expectedVersion: matOld.version });
  await page.goto(U("/write/new/"));
  await main.getByLabel("제목").fill("자료만 쓴 글");
  await writeBody(["## 소제목", "**굵은** 첫 문장과 링크 그리고 `코드`.", "둘째 문단"]);
  await main.getByRole("button", { name: "문서 연결" }).click();
  await main.getByLabel("연결할 문서 찾기").fill("바탕 문서 B");
  await main.getByRole("button", { name: "바탕 문서 B 연결" }).click();
  const box = main.getByRole("region", { name: "바탕이 된 자료" });
  check("WP4. W3: archived material excluded on auto add", (await appears(box.getByText("보관한 자료 1개는 담지 않았습니다"))) && !(await box.innerText()).includes("보관할 자료"));
  check("WP4. W3: active material from document added", await appears(box.locator("li", { hasText: "문서 A의 자료" })));
  // 문서 연결을 해제해도 담긴 자료는 남고 출처만 직접 추가로 보인다
  await main.getByRole("region", { name: "연결 문서" }).getByRole("button", { name: "연결 해제" }).click();
  check("WP4. W3: unlinking a document keeps its material", await appears(box.locator("li", { hasText: "문서 A의 자료" }).getByText("직접 추가")));
  await saved();
  const d4 = await api.get(`/research/post-drafts/${await draftParam()}`);
  check("WP4. W3: materials-only draft", d4.documentIds.length === 0 && JSON.stringify(d4.materialIds) === JSON.stringify([matA.id]), JSON.stringify(d4));
  await saveAndClose();
  await page.waitForURL(/\/write\/[0-9a-f-]{36}\//);
  const p4 = await api.get(`/research/posts/${idParam()}`);
  check("WP4. W3: materials-only post saved", p4.latestVersion.documentIds.length === 0 && JSON.stringify(p4.latestVersion.materialIds) === JSON.stringify([matA.id]));
  const pub4 = main.getByRole("region", { name: "발행" });
  await pub4.getByRole("button", { name: "미리보기", exact: true }).click();
  check("WP4. W3: preview lists public material title + URL", await appears(pub4.getByText("문서 A의 자료 — https://example.com/source-a")));
  await press(pub4.getByRole("button", { name: "발행", exact: true }));
  await pub4.getByText("발행했습니다", { exact: false }).waitFor();
  const anon = await (await browser.newContext()).newPage();
  await anon.goto(U("/posts/"));
  const card = anon.locator("main article", { hasText: "자료만 쓴 글" });
  await card.waitFor();
  // #119 C1/C2: 카드 요약은 서버 excerpt(문단만, 소제목 제외)다. 첫 문단 글이 있고 제목 블록 글은 없다.
  {
    const summary = card.locator("p.line-clamp-2").first();
    await summary.waitFor();
    const text = ((await summary.textContent()) ?? "").trim();
    check("WP4. W2/C1: card shows the plain first-paragraph excerpt", text.startsWith("굵은 첫 문장과 링크 그리고 코드.") && text.includes("둘째 문단"), text);
    check("WP4. C2: excerpt leaves out the heading block", !text.includes("소제목"), text);
  }
  const legacy = anon.locator("main article", { hasText: "Observatory에 오신 것을 환영합니다" });
  await legacy.waitFor();
  check("WP4. #44: a stored summary is not shown on the card", (await legacy.getByText("스터디 그룹의 관찰과 기록을 위한 공간", { exact: false }).count()) === 0);
  await anon.goto(U(`/posts/${p4.latestVersion.slug}/`));
  await anon.locator("article h1").first().waitFor();
  check("WP4. W2: article header has no summary line when empty", (await anon.locator("article header > p").count()) === 0);
  await anon.context().close();
}

// WP4b. 리뷰 F1: 자료 찾기 응답을 기다리는 동안(요청 2개가 겹쳐도) 사람이 뺀 자료는 늦은 응답이 다시 넣지 않는다.
//       뺀 뒤에 새로 연결한 문서는 그 자료를 다시 담을 수 있다.
{
  const doc = async (title) => (await api.send("POST", "/research/documents", { title, content: title })).body;
  const docC = await doc("경합 문서 C");
  const docD = await doc("경합 문서 D");
  const docE = await doc("경합 문서 E");
  for (const d of [docC, docD, docE]) await relate(d.id, matA.id);
  await page.goto(U("/write/new/"));
  await main.getByLabel("제목").fill("자료 제거 경합");
  await writeBody(["본문"]);
  const box = main.getByRole("region", { name: "바탕이 된 자료" });
  const row = box.locator("li", { hasText: "문서 A의 자료" });
  await box.getByRole("button", { name: "자료 추가" }).click();
  await box.getByLabel("추가할 자료 찾기").fill("문서 A의");
  await box.getByRole("button", { name: "문서 A의 자료 추가" }).click();
  await box.getByRole("button", { name: "찾기 닫기" }).click();
  await row.waitFor();
  let release;
  const held = new Promise((r) => (release = r));
  let holding = 0;
  const hold = async (route) => {
    holding++;
    await held;
    return route.continue().catch(() => {});
  };
  await page.route("**/api/research/post-material-options/resolve", hold);
  const link = async (title) => {
    await main.getByLabel("연결할 문서 찾기").fill(title);
    await main.getByRole("button", { name: `${title} 연결` }).click();
  };
  await main.getByRole("button", { name: "문서 연결" }).click();
  await link("경합 문서 C");
  await link("경합 문서 D");
  for (let i = 0; i < 50 && holding < 2; i++) await page.waitForTimeout(100);
  check("WP4b. setup: two resolve requests pending", holding === 2, String(holding));
  await row.getByRole("button", { name: "자료 빼기" }).click();
  check("WP4b. removed while resolving", (await row.count()) === 0);
  release();
  await main.getByText("연결한 문서의 자료를 찾는 중입니다").waitFor({ state: "detached" });
  await page.unroute("**/api/research/post-material-options/resolve", hold);
  check("WP4b. F1: late (overlapping) responses keep the removal", (await row.count()) === 0);
  let d = null;
  for (let i = 0; i < 30; i++) {
    const id = await draftParam();
    d = id ? await api.get(`/research/post-drafts/${id}`) : null;
    if (d && JSON.stringify(d.documentIds) === JSON.stringify([docC.id, docD.id])) break;
    await page.waitForTimeout(300);
  }
  check("WP4b. F1: saved draft keeps the removal", !!d && JSON.stringify(d.documentIds) === JSON.stringify([docC.id, docD.id]) && d.materialIds.length === 0, JSON.stringify(d && { documentIds: d.documentIds, materialIds: d.materialIds }));
  await link("경합 문서 E");
  check("WP4b. F1: a document linked after the removal adds it again", await appears(row.getByText("문서에서 자동 포함", { exact: false })));
  await main.getByRole("button", { name: "초안 버리기…" }).click();
  await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
  await main.getByText("초안을 버렸습니다").waitFor();
}

// #119 B2(D2)·#39: 예전 주소(/write/?id=)는 새 경로로 넘어가고(#조각 유지), 직접 연 글 화면에서 목록 링크(next/link)가 동작한다.
await page.goto(U(`/write/?id=${postId}&keep=two+words#version-history`));
await page.waitForURL(U(`/write/${postId}/?keep=two+words#version-history`), { timeout: 15000 });
check("WP4b. legacy /write/?id= redirects to /write/<id>/ keeping other params and #hash", new URL(page.url()).searchParams.get("keep") === "two words");
{
  // 글을 불러온 뒤의 탭 제목은 실제 글 제목 + "· 내 글"이다
  const postTitle = (await api.get(`/research/posts/${postId}`)).latestVersion.title;
  const want = `${postTitle} · 내 글 | 초조한 전망대`;
  const ok = await page.waitForFunction((t) => document.title === t, want, { timeout: 15000 }).then(() => true, () => false);
  check("WP4b. tab title is the post title (#119 A3)", ok, await page.title());
}
await page.reload();
await main.getByRole("link", { name: "← 내 글" }).click();
check("#39 direct-open post → list link navigates", await page.waitForURL(U("/write/"), { timeout: 10000 }).then(() => true, () => false), page.url());

// WP5. 기존 글 수정: 편집기에 주소 없음(#37), 새 버전, 버전 비교에 글 정보 변경
await page.goto(U(`/write/${postId}/`));
await main.getByRole("button", { name: "내용 수정" }).click();
await bodyBox().waitFor({ timeout: 15000 });
check("WP5. #37: editor of a saved post shows no public address", (await main.getByLabel(/주소/).count()) === 0 && !(await main.innerText()).includes("공개 주소"));
// 직접 추가한 자료를 빼면 다음 버전에서 빠진다(자동 포함 자료도 같은 방식으로 뺄 수 있다)
await main.getByRole("region", { name: "바탕이 된 자료" }).locator("li", { hasText: "직접 고른 자료" }).getByRole("button", { name: "자료 빼기" }).click();
await writeBody(["# 첫 글 본문", "두 번째 버전 문장"]);
await main.getByLabel("태그", { exact: true }).fill("v2");
await main.getByLabel("태그", { exact: true }).press("Enter");
await saved();
await saveAndClose();
{
  const v2 = (await api.get(`/research/posts/${postId}`)).latestVersion;
  check("WP5. new version saved, slug kept, removed material gone", v2.number === 2 && v2.slug === slug1 && JSON.stringify(v2.materialIds) === JSON.stringify([matA.id]), JSON.stringify(v2));
}
await main.getByRole("button", { name: "버전 비교" }).click();
const cmp = main.getByRole("region", { name: "버전 비교" });
check("WP5. version compare shows body diff", await appears(cmp.locator('[data-diff="add"]', { hasText: "두 번째 버전 문장" })));
check("WP5. version compare shows meta diff (+tag)", await appears(cmp.getByLabel("글 정보 변경").getByText("+v2")));
check("WP5. version compare shows removed material", await appears(cmp.getByLabel("글 정보 변경").locator("del", { hasText: "직접 고른 자료" })));
await cmp.getByRole("button", { name: "비교 닫기" }).click();

// WP6. 발행: v1 미리보기 → 문서 제목 공개 안내 → 발행 → 비로그인 공개 화면
const pub = main.getByRole("region", { name: "발행" });
check("WP6. not published yet", await appears(pub.getByText("미발행", { exact: true })));
const v1Id = p1.latestVersion.id;
// #153 이전 버전 발행은 접혀 있다
check("WP6. #153: publishing an older version is folded away", !(await pub.getByLabel("발행할 버전").isVisible()));
await pub.getByText("이전 버전 발행", { exact: true }).click();
await pub.getByLabel("발행할 버전").selectOption(v1Id);
await pub.getByRole("button", { name: "이 버전 미리보기" }).click();
check("WP6. preview lists based-on documents (#119 F4)", await appears(pub.getByText("바탕이 된 참고 문서 (1)")));
check("WP6. preview marks private document hidden from readers", await appears(pub.getByText(/바탕 문서 A — 숨김/)));
check("WP6. W3: preview lists 2 public materials (title + URL only)", await appears(pub.getByText("함께 공개되는 자료 (2)")));
check("WP6. page preview renders the article", await appears(pub.locator("article h1", { hasText: "첫 글" })));
await press(pub.getByRole("button", { name: "이 버전 발행", exact: true }));
check("WP6. published note", await appears(pub.getByText("발행했습니다", { exact: false })));
{
  // #109: 발행된 글의 공개 주소는 발행 패널 링크로 한 번만 보인다.
  const links = main.getByRole("link", { name: "공개 글 보기" });
  const href = (await links.first().getAttribute("href")) ?? "";
  check("WP6. #109: published post shows the public address link once", (await links.count()) === 1 && href.endsWith(`/posts/${slug1}/`), href);
}
check("WP6. status shows published v1 not latest", await appears(pub.getByText("최신 v2 미발행", { exact: false })));
{
  const anon = await (await browser.newContext()).newPage();
  await anon.goto(U(`/posts/${slug1}/`));
  await anon.locator("article h1").first().waitFor();
  const text = await anon.locator("main").innerText();
  check("WP6. public page shows v1 (not v2)", text.includes("첫 글 본문") && !text.includes("두 번째 버전 문장"));
  check(
    "WP6. W3: public page lists based-on materials (title linked + domain, no body; #119 F3)",
    text.includes("바탕이 된 자료") &&
      text.includes("문서 A의 자료") &&
      text.includes("직접 고른 자료") &&
      text.includes("example.com") &&
      !text.includes("https://example.com/source-b") &&
      (await anon.getByRole("link", { name: /^직접 고른 자료/ }).getAttribute("href")) === "https://example.com/source-b" &&
      !text.includes("비밀 메모")
  );
  // #119 F4: 공개되지 않은 바탕 문서는 독자에게 보이지 않는다(제목도)
  check("WP6. public page hides private based-on document (#119 F4)", !text.includes("바탕 문서 A") && !text.includes("문서 A 본문 비밀 문장") && (await anon.getByRole("link", { name: "바탕 문서 A" }).count()) === 0);
  // #119 F4: 바탕 문서를 나중에 공개하면 공개 글에 링크로 나타나고, 공개를 철회하면 다시 숨는다(공개 응답도 같다).
  {
    const pubDocsOf = async () => (await (await anon.request.get(U(`/api/public/posts/${slug1}`))).json()).documents.map((d) => d.title);
    check("WP6f. private: public API omits document", JSON.stringify(await pubDocsOf()) === "[]");
    const pvA = await api.get(`/research/documents/${docA.id}/publication-preview`);
    const pubA = await api.send("POST", `/research/documents/${docA.id}/publications`, { versionId: pvA.versionId, expectedVersion: pvA.expectedVersion, previewToken: pvA.previewToken });
    check("WP6f. setup: document published", pubA.status === 201, String(pubA.status));
    await anon.reload();
    await anon.locator("article h1").first().waitFor();
    const link = anon.locator("main").getByRole("link", { name: "바탕 문서 A" });
    check("WP6f. published: reader sees link to path-style public document", (await appears(link)) && (await link.getAttribute("href")) === `${BASE}/public/document/${docA.id}/`);
    check("WP6f. published: public API lists document", JSON.stringify(await pubDocsOf()) === JSON.stringify(["바탕 문서 A"]));
    const docNow = await api.get(`/research/documents/${docA.id}`);
    const revoke = await api.send("DELETE", `/research/documents/${docA.id}/publication`, { expectedVersion: docNow.version });
    check("WP6f. setup: document withdrawn", revoke.status === 200, String(revoke.status));
    await anon.reload();
    await anon.locator("article h1").first().waitFor();
    check("WP6f. withdrawn: reader no longer sees document", !(await anon.locator("main").innerText()).includes("바탕 문서 A"));
    check("WP6f. withdrawn: public API omits document", JSON.stringify(await pubDocsOf()) === "[]");
  }
  await anon.locator("article .prose img").first().waitFor().catch(() => {});
  const pubImgs = await anon.locator("article img").evaluateAll((els) => els.map((e) => [e.getAttribute("src"), e.naturalWidth]));
  check("WP6. public page: one own body image (no cover, #44), loads anonymously", pubImgs.length === 1 && pubImgs.every(([src, w]) => src === `${BASE}/api/media/post-images/${IMG}` && w > 0), JSON.stringify(pubImgs));
  const media = await anon.request.get(U(`/api/media/post-images/${IMG}`));
  check("WP6. published image public (revalidate cache)", media.status() === 200 && (media.headers()["cache-control"] ?? "").includes("must-revalidate"), `${media.status()} ${media.headers()["cache-control"]}`);
  await anon.goto(U("/"));
  check("WP6. home lists new post first", await appears(anon.locator("main article").first().getByText("첫 글")));
  await anon.goto(U(`/tags/${encodeURIComponent("테스트")}/`));
  check("WP6. tag page lists new post", await appears(anon.getByRole("link", { name: /첫 글/ })));
  await anon.context().close();
}

// WP7. 미리보기 뒤에 글이 바뀌면 발행하지 않고 다시 확인하게 한다
await pub.getByRole("button", { name: "미리보기", exact: true }).click();
await pub.getByRole("button", { name: "현재 공개본과 비교" }).click();
check("WP7. republish preview diffs against current publication", await appears(pub.locator('[data-diff="add"]', { hasText: "두 번째 버전 문장" })));
{
  // 다른 탭에서 발행 취소(글 version 증가)
  const cur = await api.get(`/research/posts/${postId}`);
  await api.send("DELETE", `/research/posts/${postId}/publication`, { expectedVersion: cur.version });
  await press(pub.getByRole("button", { name: "다시 발행", exact: true }));
  check("WP7. stale state not published (told, no automatic retry)", await appears(pub.getByText("바뀌어 발행하지 않았습니다", { exact: false })));
  check("WP7. stale preview: still unpublished on server", (await api.get(`/research/posts/${postId}`)).publication === null);
}
// 충돌 뒤에는 새 상태(발행 취소됨)를 보인다. 다시 눌러야 발행한다.
await press(pub.getByRole("button", { name: "발행", exact: true }));
check("WP7. publish v2 by pressing again", await appears(pub.getByText("발행했습니다", { exact: false })));
check("WP7. server publication is v2", (await api.get(`/research/posts/${postId}`)).publication?.versionId === (await api.get(`/research/posts/${postId}`)).latestVersion.id);

// WP12b. 기존 글 편집 중 도구 막대 업로드(#44): 응답을 기다리는 동안 '편집 닫기'·저장도 잠긴다(F1 terminal action).
// 이미지 목록·지우기 화면은 없다(#44). 쓰는 이미지 보호는 서버(409 image_in_use)에 남는다.
await page.goto(U(`/write/${postId}/`));
await main.getByRole("button", { name: "내용 수정" }).click();
await bodyBox().waitFor({ timeout: 15000 });
check("WP12b. #44: editing an existing post shows no summary input or image/cover panel", (await main.getByRole("region", { name: "이미지" }).count()) === 0 && (await main.getByLabel("요약").count()) === 0);
let releaseSpare;
const heldSpare = new Promise((r) => (releaseSpare = r));
const holdSpare = async (route) => {
  if (route.request().method() === "POST") await heldSpare;
  return route.continue().catch(() => {});
};
await page.route("**/api/research/post-images", holdSpare);
await bodyBox().click();
await page.keyboard.press("Control+End");
await uploadViaToolbar({ name: "spare.webp", mimeType: "image/webp", buffer: Buffer.from("RIFF0000WEBPVP8 ") });
await main.getByText("이미지를 올리는 중입니다", { exact: false }).waitFor();
check(
  "WP12b. close/save locked while uploading in an existing post",
  (await main.getByRole("button", { name: "편집 닫기(초안 유지)" }).isDisabled()) && (await saveButton().isDisabled())
);
releaseSpare();
await main.getByText("이미지를 올리는 중입니다", { exact: false }).waitFor({ state: "detached", timeout: 15000 });
await page.unroute("**/api/research/post-images", holdSpare);
check("WP12b. close unlocked after upload", !(await main.getByRole("button", { name: "편집 닫기(초안 유지)" }).isDisabled()));
check("WP12b. uploaded image block inserted in the existing post", (await bodyBox().locator("figure[data-type=post-image]").count()) === 1);
{
  const del = await api.send("DELETE", `/research/post-images/${IMG}`, {});
  check("WP12b. in-use image delete still refused by the server", del.status === 409 && del.body?.error?.details?.reason === "image_in_use", JSON.stringify(del));
}
await saved();
await main.getByRole("button", { name: "초안 버리기…" }).click();
await main.getByRole("button", { name: "초안 버리기", exact: true }).click();
await main.getByRole("button", { name: "내용 수정" }).waitFor();

// WP13. 발행 취소, 다시 발행한 글 삭제(#37: 확인 → 목록에서 사라짐 → 공개 404)
await page.goto(U(`/write/${postId}/`));
await pub.getByRole("button", { name: "발행 취소…" }).click();
await pub.getByRole("button", { name: "발행 취소", exact: true }).click();
check("WP13. unpublished note", await appears(pub.getByText("발행을 취소했습니다", { exact: false })));
{
  const anon = await (await browser.newContext()).newPage();
  await anon.goto(U(`/posts/${slug1}/`));
  check("WP13. unpublished post not found publicly", await appears(anon.getByText("글을 찾을 수 없습니다")));
  check("WP13. unpublished image no longer public", (await anon.request.get(U(`/api/media/post-images/${IMG}`))).status() === 404);
  await anon.context().close();
}
await press(pub.getByRole("button", { name: "발행", exact: true }));
check("WP13. #37 setup: published again", await appears(pub.getByText("발행했습니다", { exact: false })));
// 발행 뒤 글을 다시 불러온 상태(새 version)에서 지운다
await pub.getByText("발행 중", { exact: true }).waitFor({ timeout: 10000 }).catch(() => {});
check("WP13. #37: no '보관' wording on the post page", (await main.getByRole("button", { name: "보관", exact: true }).count()) === 0);
{
  const before = dialogMessages.length;
  await main.getByRole("button", { name: "삭제", exact: true }).click();
  await main.getByText("글을 삭제했습니다", { exact: false }).waitFor({ timeout: 10000 }).catch(() => {});
  const asked = dialogMessages.slice(before).join(" | ");
  check("WP13. #37: delete asks first and says publishing is cancelled too", asked.includes("삭제할까요") && asked.includes("발행도 함께 취소됩니다"), asked);
}
check("WP13. #37: done notice and the post now reads as deleted", (await appears(main.getByText("글을 삭제했습니다", { exact: false }))) && (await appears(main.getByText("삭제한 글입니다", { exact: false }))));
await main.getByRole("link", { name: "내 글 목록으로" }).click();
await main.getByRole("heading", { name: "내 글" }).waitFor();
await main.getByText("불러오는 중...").waitFor({ state: "detached" }).catch(() => {});
check("WP13. #37: deleted post leaves the list", !(await main.innerText()).includes("첫 글"));
{
  const anon = await (await browser.newContext()).newPage();
  await anon.goto(U(`/posts/${slug1}/`));
  check("WP13. #37: deleted post not found publicly", await appears(anon.getByText("글을 찾을 수 없습니다")));
  await anon.context().close();
}
await page.goto(U(`/write/${postId}/`));
check("WP13. #37: a deleted post opened by address says it was deleted", await appears(main.getByText("삭제한 글입니다", { exact: false })));
// 주소로 바로 연 글 화면에서도 "← 내 글"이 목록으로 간다(Next 16.2 정적 경로의 client 이동이 주소를 바꾸지 않던 문제)
await main.getByRole("link", { name: "← 내 글" }).click();
check("WP13. #37: back link from a directly opened post reaches the list", await appears(main.getByRole("heading", { name: "내 글" }), 15000), page.url());

// WP14. #153 편집기에서 한 번에 발행
{
  const publishButton = (name = "발행") => main.getByRole("button", { name, exact: true });
  const done = (text) => main.getByRole("status").filter({ hasText: text });
  const now = (id) => api.get(`/research/posts/${id}`);
  const releases = [];
  const onPublish = (r) => {
    if (r.method() === "POST" && /\/publications$/.test(new URL(r.url()).pathname)) releases.push(r.url());
  };
  page.on("request", onPublish);
  /** 다른 탭·에이전트의 저장 */
  const saveElsewhere = async (id, text) => {
    const cur = await now(id);
    const content = { format: "post-blocks", version: 1, blocks: [{ id: crypto.randomUUID(), type: "paragraph", runs: [{ text, marks: [] }], align: "left" }] };
    const { title, description, tags, coverImageId, documentIds, materialIds } = cur.latestVersion;
    const d = (await api.send("POST", "/research/post-drafts", { title, description, tags, coverImageId, documentIds, materialIds, content, postId: id, basePostVersion: cur.version, baseVersionId: cur.latestVersion.id })).body;
    return (await api.send("POST", `/research/post-drafts/${d.id}/commit`, { expectedDraftRevision: d.revision, expectedVersion: cur.version })).body.post;
  };

  // 새 글: 한 번 누르면 공개된다. 두 번 눌러도 발행은 하나다
  await page.goto(U("/write/new/"));
  await main.getByLabel("제목").fill("한 번에 발행");
  await writeBody(["처음 공개한 문장"]);
  await main.getByRole("button", { name: "문서 연결" }).click();
  await main.getByLabel("연결할 문서 찾기").fill("바탕 문서 A");
  await main.getByRole("button", { name: "바탕 문서 A 연결" }).click();
  check("WP14. linked list tells what readers will see", (await appears(main.getByRole("region", { name: "연결 문서" }).getByText("비공개", { exact: true }))) && (await appears(main.getByText("글과 함께 공개", { exact: true }))));
  await main.getByRole("button", { name: "미리보기", exact: true }).click();
  const preview = main.getByRole("region", { name: "미리보기" });
  check("WP14. optional preview: unsaved input as readers see it, nothing to compare yet", (await appears(preview.locator("article").getByText("처음 공개한 문장"))) && (await appears(preview.getByText(/바탕 문서 A — 숨김/))) && (await preview.getByRole("button", { name: "현재 공개본과 비교" }).count()) === 0 && releases.length === 0);
  await main.getByRole("button", { name: "미리보기 닫기" }).click();
  await publishButton().dblclick();
  check("WP14. new post: one press publishes", await appears(done("발행했습니다 · v1")));
  const href = await main.getByRole("link", { name: "공개 글 보기" }).getAttribute("href");
  const slug = href?.split("/").filter(Boolean).pop();
  const pubNow = await api.get(`/public/posts/${slug}`);
  check("WP14. new post: public with the text on the screen, one release for a double click", pubNow.textProjection === "처음 공개한 문장" && releases.length === 1, JSON.stringify([pubNow.textProjection, releases.length]));
  const id = pubNow.postId;

  // 이어서 고친다: 임시저장은 공개본을 바꾸지 않고, 다시 발행은 최초 발행일과 목록 자리를 지킨다
  check("WP14. the button now says publish again", await appears(publishButton("다시 발행")));
  await writeBody(["고친 문장"]);
  await press(saveButton());
  check("WP14. saving keeps the public text", (await appears(done("저장했습니다 · v2"))) && (await api.get(`/public/posts/${slug}`)).textProjection === "처음 공개한 문장");
  const later = async () => {
    const text = { title: "나중에 발행한 글", description: "", tags: [], coverImageId: null, documentIds: [], materialIds: [], content: { format: "post-blocks", version: 1, blocks: [{ id: crypto.randomUUID(), type: "paragraph", runs: [{ text: "나중 글", marks: [] }], align: "left" }] } };
    const d = (await api.send("POST", "/research/post-drafts", text)).body;
    const { post } = (await api.send("POST", `/research/post-drafts/${d.id}/commit`, { expectedDraftRevision: d.revision })).body;
    const pv = await api.get(`/research/posts/${post.id}/publication-preview?versionId=${post.latestVersion.id}`);
    return (await api.send("POST", `/research/posts/${post.id}/publications`, { versionId: pv.versionId, expectedVersion: pv.expectedVersion, previewToken: pv.previewToken })).body;
  };
  const newer = await later();
  await main.getByRole("button", { name: "미리보기", exact: true }).click();
  await preview.getByRole("button", { name: "현재 공개본과 비교" }).click();
  check("WP14. preview compares with the public text", await appears(preview.locator('[data-diff="add"]', { hasText: "고친 문장" })));
  await main.getByRole("button", { name: "미리보기 닫기" }).click();
  await press(publishButton("다시 발행"));
  check("WP14. published again without another version", (await appears(done("발행했습니다 · v2"))) && (await now(id)).latestVersion.number === 2);
  const again = await api.get(`/public/posts/${slug}`);
  check("WP14. first publication time kept", again.textProjection === "고친 문장" && again.publishedAt === pubNow.publishedAt && again.updatedAt !== pubNow.updatedAt, JSON.stringify([again.publishedAt, again.updatedAt]));
  const listed = (await api.get("/public/posts")).items.map((p) => p.id && p.postId);
  check("WP14. a republished post keeps its place in the list", listed.indexOf(newer.postId) === 0 && listed.indexOf(id) === 1, JSON.stringify(listed.slice(0, 3)));

  // 저장은 됐는데 발행만 실패: 그렇게 알리고, 다시 누르면 버전이 늘지 않는다
  await writeBody(["세 번째 문장"]);
  const refuse = (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "not_ready", message: "x" } }) });
  await page.route("**/publication-preview?*", refuse);
  await press(publishButton("다시 발행"));
  check("WP14. saved but not published: told apart", (await appears(main.getByRole("alert").filter({ hasText: "저장은 했습니다(v3). 발행하지 못했습니다." }))) && (await now(id)).latestVersion.number === 3 && (await api.get(`/public/posts/${slug}`)).textProjection === "고친 문장");
  await page.unroute("**/publication-preview?*", refuse);
  await press(publishButton("다시 발행"));
  check("WP14. pressing again publishes that version", (await appears(done("발행했습니다 · v3"))) && (await now(id)).latestVersion.number === 3 && (await api.get(`/public/posts/${slug}`)).textProjection === "세 번째 문장");

  // 발행됐는데 응답만 잃음: 다시 읽은 글에서 확인하고 발행된 것으로 보인다
  await writeBody(["네 번째 문장"]);
  const lose = async (route) => {
    await route.fetch();
    await route.abort();
  };
  await page.route("**/publications", lose);
  await press(publishButton("다시 발행"));
  check("WP14. lost answer: the release is found, not published twice", (await appears(done("발행했습니다 · v4"))) && (await api.get(`/public/posts/${slug}`)).textProjection === "네 번째 문장");
  await page.unroute("**/publications", lose);

  // 다른 곳에서 글이 바뀜: (1) 입력 없이 (2) 입력하고 발행 → 공개하지 않고 비교를 보인다. 비교한 뒤에는 화면의 내용으로 발행한다
  const confirmPublish = main.getByRole("button", { name: "비교했고 이 내용으로 발행" });
  await page.goto(U(`/write/${id}/`));
  await main.getByRole("button", { name: "내용 수정" }).click();
  await bodyBox().waitFor({ timeout: 15000 });
  check("WP14. only the editor publishes while editing", (await main.getByRole("region", { name: "발행" }).count()) === 0);
  await saveElsewhere(id, "에이전트가 저장한 문장");
  let sent = releases.length;
  await press(publishButton("다시 발행"));
  check("WP14. changed elsewhere, no input: compared, not published", (await appears(confirmPublish)) && (await appears(main.locator('[data-diff="del"]', { hasText: "에이전트가 저장한 문장" }))) && releases.length === sent && (await api.get(`/public/posts/${slug}`)).textProjection === "네 번째 문장");
  await press(confirmPublish);
  check("WP14. after comparing, the text on the screen is what is published", (await appears(done("발행했습니다 · v6"))) && (await api.get(`/public/posts/${slug}`)).textProjection === "네 번째 문장" && (await now(id)).latestVersion.number === 6);
  await saveElsewhere(id, "에이전트가 또 저장한 문장");
  sent = releases.length;
  await writeBody(["내가 쓴 문장"]);
  await press(publishButton("다시 발행"));
  check("WP14. changed elsewhere, with input: compared, not published", (await appears(confirmPublish)) && (await bodyBox().innerText()).trim() === "내가 쓴 문장" && releases.length === sent);
  await main.getByText("초안 자동 저장됨").first().waitFor({ timeout: 15000 });
  await press(confirmPublish);
  check("WP14. then published", (await appears(done("발행했습니다 · v8"))) && (await api.get(`/public/posts/${slug}`)).textProjection === "내가 쓴 문장");

  // 글 화면: 화면에 보이는 버전만 발행한다
  await main.getByRole("button", { name: /^편집 닫기/ }).click();
  const panel = main.getByRole("region", { name: "발행" });
  await panel.waitFor();
  await saveElsewhere(id, "화면에 없던 문장");
  sent = releases.length;
  await press(panel.getByRole("button", { name: "다시 발행", exact: true }));
  check("WP14. post page: a version not on the screen is not published", (await appears(panel.getByText("바뀌어 발행하지 않았습니다", { exact: false }))) && (await appears(panel.locator('[data-diff="add"]', { hasText: "화면에 없던 문장" }))) && releases.length === sent);
  await press(panel.getByRole("button", { name: "다시 발행", exact: true }));
  check("WP14. post page: pressing again publishes what is now shown", (await appears(panel.getByText("발행했습니다 · v9", { exact: true }))) && (await api.get(`/public/posts/${slug}`)).textProjection === "화면에 없던 문장");

  // 보관한 문서: 무엇을 고칠지 알린다(글 화면, 편집기). 연결을 빼면 발행된다
  const docZ = (await api.send("POST", "/research/documents", { title: "보관할 문서 Z", content: "Z" })).body;
  await main.getByRole("button", { name: "내용 수정" }).click();
  await bodyBox().waitFor({ timeout: 15000 });
  await main.getByRole("button", { name: "문서 연결" }).click();
  await main.getByLabel("연결할 문서 찾기").fill("보관할 문서 Z");
  await main.getByRole("button", { name: "보관할 문서 Z 연결" }).click();
  await saveAndClose();
  await api.send("DELETE", `/research/documents/${docZ.id}`, { expectedVersion: docZ.version });
  sent = releases.length;
  const archived = (root) => root.getByRole("alert").filter({ hasText: "보관한 문서·자료가 연결되어 있어" }).getByRole("link", { name: "보관할 문서 Z" });
  await press(panel.getByRole("button", { name: "다시 발행", exact: true }));
  check("WP14. post page: names the archived document", (await appears(archived(panel))) && releases.length === sent);
  await main.getByRole("button", { name: "내용 수정" }).click();
  await bodyBox().waitFor({ timeout: 15000 });
  await press(publishButton("다시 발행"));
  check("WP14. editor: names the archived document", (await appears(archived(main))) && releases.length === sent);
  // 저장 전에 거절된 경우: 저장했다고 하지 않는다
  await writeBody(["보관한 문서가 연결된 채 고친 문장"]);
  await press(publishButton("다시 발행"));
  const notSaved = main.getByRole("alert").filter({ hasText: "연결되어 있어 저장하지 못했습니다" });
  check("WP14. editor: refused before saving, told as not saved", (await appears(notSaved.getByRole("link", { name: "보관할 문서 Z" }))) && (await main.getByText("저장은 했습니다", { exact: false }).count()) === 0 && (await now(id)).latestVersion.number === 10 && releases.length === sent);
  await main.getByRole("region", { name: "연결 문서" }).locator("li", { hasText: "보관할 문서 Z" }).getByRole("button", { name: "연결 해제" }).click();
  await press(publishButton("다시 발행"));
  check("WP14. editor: published after unlinking", (await appears(done("발행했습니다 · v11"))) && (await now(id)).publication.versionId === (await now(id)).latestVersion.id);

  // 리뷰 F3-1: 펼친 미리보기에 보인 자료와 다른 것은 발행하지 않는다. 새 상태를 보인 뒤 다시 눌러야 발행한다
  const changeMaterial = async (title, sourceUrl) => {
    const m = await api.get(`/research/materials/${matA.id}`);
    return (await api.send("PATCH", `/research/materials/${matA.id}`, { title, sourceUrl, collectedAt: "2026-10-18T00:00:00Z", contentKind: "excerpt", content: "메모", expectedVersion: m.version })).status;
  };
  const publicMaterials = async () => (await api.get(`/public/posts/${slug}`)).materials.map((m) => `${m.title} — ${m.sourceUrl}`).join();
  await main.getByRole("button", { name: "미리보기", exact: true }).click();
  const seenBefore = await appears(preview.getByText("문서 A의 자료 — https://example.com/source-a"));
  const changed = await changeMaterial("바뀐 자료", "https://example.com/changed");
  sent = releases.length;
  await press(publishButton("다시 발행"));
  check("WP14. F3-1: open preview differs from what would be public: not published, new state shown", seenBefore && changed === 200 && (await appears(main.getByText("바뀌어 발행하지 않았습니다", { exact: false }))) && (await appears(preview.getByText("바뀐 자료 — https://example.com/changed"))) && releases.length === sent && (await publicMaterials()) === "문서 A의 자료 — https://example.com/source-a");
  await press(publishButton("다시 발행"));
  check("WP14. F3-1: pressing again publishes what the preview shows", (await appears(done("발행했습니다 · v11"))) && releases.length === sent + 1 && (await publicMaterials()) === "바뀐 자료 — https://example.com/changed");
  await main.getByRole("button", { name: "미리보기 닫기" }).click();
  await changeMaterial("또 바뀐 자료", "https://example.com/latest");
  sent = releases.length;
  const answered = page.waitForResponse((r) => /\/publications$/.test(new URL(r.url()).pathname), { timeout: 15000 }).catch(() => null);
  await press(publishButton("다시 발행"));
  await answered;
  check("WP14. F3-1: preview closed: one press publishes the latest material", (await appears(done("발행했습니다 · v11"))) && releases.length === sent + 1 && (await publicMaterials()) === "또 바뀐 자료 — https://example.com/latest");

  // 리뷰 2차 F3-1: 미리보기에 공개될 자료가 보인 뒤에만 발행한다. 현재 공개본이 늦거나 실패해도 막지 않는다(비교만 없다)
  const publishOnce = async () => {
    const sentBack = page.waitForResponse((r) => /\/publications$/.test(new URL(r.url()).pathname), { timeout: 15000 }).catch(() => null);
    await press(publishButton("다시 발행"));
    await sentBack;
    return appears(done("발행했습니다 · v11"));
  };
  const openPreview = () => main.getByRole("button", { name: "미리보기", exact: true }).click();
  const closePreview = () => main.getByRole("button", { name: "미리보기 닫기" }).click();
  const compare = preview.getByRole("button", { name: "현재 공개본과 비교" });
  const currentPublic = (url) => url.pathname.endsWith(`/api/public/posts/${slug}`);
  const held = () => {
    let release;
    const wait = new Promise((r) => (release = r));
    return {
      release,
      handler: async (route) => {
        await wait;
        // 기다리다 그만둔 요청이면 이어 보낼 수 없다
        await route.continue().catch(() => {});
      },
    };
  };
  // 발행할 수 있게 된 첫 순간의 화면을 찍는다. 자료가 보일 때까지 기다리면, 버튼이 먼저 눌리게 된 것과 조회가 시간 초과된 뒤에야 보인 것을 놓친다
  const whenPublishable = () =>
    page
      .waitForFunction(
        () => {
          const button = (name) => [...document.querySelectorAll("main button")].find((b) => b.textContent.trim() === name);
          const publish = button("다시 발행");
          if (!button("미리보기 닫기") || !publish || publish.disabled) return null;
          const region = document.querySelector('main section[aria-label="미리보기"]');
          return { all: region?.innerText ?? "", article: region?.querySelector("article")?.innerText ?? "" };
        },
        null,
        { timeout: 15000 }
      )
      .then((h) => h.jsonValue());
  const slowPublic = held();
  // 잡아 둔 공개본 조회: 시작한 수와, 화면이 기다리다 그만둔 수(시간 초과)
  const reads = { started: 0, dropped: 0 };
  const isRead = (r) => r.method() === "GET" && currentPublic(new URL(r.url()));
  const onRead = (r) => void (isRead(r) && reads.started++);
  const onDrop = (r) => void (isRead(r) && reads.dropped++);
  page.on("request", onRead);
  page.on("requestfailed", onDrop);
  await page.route(currentPublic, slowPublic.handler);
  await changeMaterial("공개본보다 먼저 보인 자료", "https://example.com/first");
  sent = releases.length;
  await openPreview();
  const atOnce = await whenPublishable();
  const during = { ...reads };
  check(
    "WP14. F3-1: current publication slow: when publishing becomes possible, what will be public is already shown",
    atOnce.all.includes("공개본보다 먼저 보인 자료 — https://example.com/first") &&
      atOnce.article.includes("보관한 문서가 연결된 채 고친 문장") &&
      !atOnce.all.includes("불러오는 중") &&
      !atOnce.all.includes("비교를 보일 수 없습니다") &&
      during.started > 0 &&
      during.dropped === 0,
    JSON.stringify([during, atOnce.all.slice(0, 200)])
  );
  check("WP14. F3-1: published while the current publication is still being read", (await publishOnce()) && releases.length === sent + 1 && (await publicMaterials()) === "공개본보다 먼저 보인 자료 — https://example.com/first");
  const noCompareYet = (await compare.count()) === 0;
  slowPublic.release();
  check("WP14. F3-1: the comparison follows once it arrives", noCompareYet && (await appears(compare)));
  page.off("request", onRead);
  page.off("requestfailed", onDrop);
  await page.unroute(currentPublic, slowPublic.handler);
  await closePreview();

  await page.route(currentPublic, refuse);
  await changeMaterial("비교 없이 보인 자료", "https://example.com/no-compare");
  await page.goto(U(`/write/${id}/`));
  await main.getByRole("button", { name: "내용 수정" }).click();
  await bodyBox().waitFor({ timeout: 15000 });
  sent = releases.length;
  await openPreview();
  const shownAlone = (await appears(preview.getByText("비교를 보일 수 없습니다", { exact: false }))) && (await appears(preview.getByText("비교 없이 보인 자료 — https://example.com/no-compare"))) && (await compare.count()) === 0;
  check("WP14. F3-1: current publication fails: still published, only the comparison is missing", shownAlone && (await publishOnce()) && releases.length === sent + 1 && (await publicMaterials()) === "비교 없이 보인 자료 — https://example.com/no-compare");
  await page.unroute(currentPublic, refuse);
  await closePreview();

  const slowMaterial = held();
  await page.route("**/api/research/materials/*", slowMaterial.handler);
  await openPreview();
  await preview.getByText("미리보기 불러오는 중", { exact: false }).waitFor();
  const waits = await publishButton("다시 발행").isDisabled();
  slowMaterial.release();
  check("WP14. F3-1: materials slow: no publishing before they are shown", waits && (await appears(preview.getByText("비교 없이 보인 자료 — https://example.com/no-compare"))) && (await publishButton("다시 발행").isEnabled()));
  await page.unroute("**/api/research/materials/*", slowMaterial.handler);
  await closePreview();

  // 리뷰 F3-2: 첫 요청이 끝난 뒤에 두 번째 클릭이 와도 한 번이다. 네 버튼 모두. 일부러 다시 누르면 발행한다
  const slowDouble = async (button) => {
    await button.scrollIntoViewIfNeeded();
    const b = await button.boundingBox();
    await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2, { delay: 120 });
    // 두 번째 클릭이 또 발행했다면 그 요청까지 나갈 시간
    await page.waitForTimeout(1200);
  };
  const address = page.url();
  sent = releases.length;
  await slowDouble(publishButton("다시 발행"));
  check("WP14. F3-2: editor publish: one release for a slow double click, still in the editor", releases.length === sent + 1 && (await appears(done("발행했습니다 · v11"))) && page.url() === address && (await bodyBox().isVisible()), String(releases.length - sent));
  await press(publishButton("다시 발행"));
  await page.waitForTimeout(600);
  check("WP14. F3-2: a deliberate second press publishes again", releases.length === sent + 2, String(releases.length - sent));
  await writeBody(["두 번 눌러 저장한 문장"]);
  await slowDouble(saveButton());
  check("WP14. F3-2: editor save: one version, the result stays", (await appears(done("저장했습니다 · v12"))) && (await now(id)).latestVersion.number === 12, String((await now(id)).latestVersion.number));
  await main.getByRole("button", { name: /^편집 닫기/ }).click();
  await panel.waitFor();
  sent = releases.length;
  await slowDouble(panel.getByRole("button", { name: "다시 발행", exact: true }));
  check("WP14. F3-2: post page, latest version: one release", releases.length === sent + 1 && (await now(id)).publication.versionId === (await now(id)).latestVersion.id, String(releases.length - sent));
  await panel.getByText("이전 버전 발행", { exact: true }).click();
  sent = releases.length;
  await slowDouble(panel.getByRole("button", { name: "이 버전 발행", exact: true }));
  check("WP14. F3-2: post page, older version: one release", releases.length === sent + 1 && (await now(id)).publication.versionId !== (await now(id)).latestVersion.id, String(releases.length - sent));

  // 리뷰 M1: 저장은 됐는데 그 직후 연결 문서가 보관되어 발행하지 못한 새 글
  {
    const docY = (await api.send("POST", "/research/documents", { title: "그사이 보관할 문서 Y", content: "Y" })).body;
    await page.goto(U("/write/new/"));
    await main.getByLabel("제목").fill("저장만 된 글");
    await writeBody(["저장된 문장"]);
    await main.getByRole("button", { name: "문서 연결" }).click();
    await main.getByLabel("연결할 문서 찾기").fill("그사이 보관할 문서 Y");
    await main.getByRole("button", { name: "그사이 보관할 문서 Y 연결" }).click();
    const archiveFirst = async (route) => {
      await api.send("DELETE", `/research/documents/${docY.id}`, { expectedVersion: docY.version });
      await route.continue();
    };
    await page.route("**/publication-preview?*", archiveFirst, { times: 1 });
    sent = releases.length;
    await press(publishButton());
    const savedOnly = main.getByRole("alert").filter({ hasText: "저장은 했습니다(v1). 보관한 문서·자료가 연결되어 있어 발행하지 못했습니다." });
    check("WP14. M1: saved but blocked: says both and names the document", (await appears(savedOnly.getByRole("link", { name: "그사이 보관할 문서 Y" }))) && releases.length === sent);
    await main.getByRole("region", { name: "연결 문서" }).locator("li", { hasText: "그사이 보관할 문서 Y" }).getByRole("button", { name: "연결 해제" }).click();
    await press(publishButton());
    check("WP14. M1: published after unlinking", (await appears(done("발행했습니다 · v2"))) && releases.length === sent + 1);
  }

  // 375px와 키보드
  await page.goto(U(`/write/${id}/`));
  await main.getByRole("button", { name: "내용 수정" }).click();
  await bodyBox().waitFor({ timeout: 15000 });
  await page.setViewportSize({ width: 375, height: 740 });
  const three = [saveButton(), publishButton("다시 발행"), main.getByRole("button", { name: "미리보기", exact: true })];
  const boxes = await Promise.all(three.map((b) => b.boundingBox()));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("WP14. 375px: the three buttons fit", boxes.every((b) => b && b.x >= 0 && b.x + b.width <= 375) && overflow <= 0, JSON.stringify([boxes, overflow]));
  await three[0].focus();
  await page.keyboard.press("Tab");
  const second = await three[1].evaluate((el) => el === document.activeElement);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  check("WP14. keyboard: Tab order and Enter", second && (await appears(main.getByRole("region", { name: "미리보기" }))));
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/write-publish-375.png`, fullPage: true }).catch(() => {});
  await page.setViewportSize({ width: 1280, height: 720 });
  page.off("request", onPublish);

  // 리뷰 2차 F3-2: WebKit 터치의 더블탭은 click이 mouse·횟수 1로 두 번 온다. 네 버튼 모두 한 번이고, 1초 뒤에 다시 누르면 발행한다
  const phone = await webkit.launch();
  try {
    const p = await (await phone.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true, storageState: await context.storageState() })).newPage();
    const m = p.locator("main");
    let posts = 0;
    p.on("request", (r) => {
      if (r.method() === "POST" && /\/publications$/.test(new URL(r.url()).pathname)) posts++;
    });
    await p.addInitScript(() => {
      window.__clicks = [];
      window.addEventListener("click", (e) => window.__clicks.push(`${e.pointerType}/${e.detail}`), true);
    });
    const tapTwice = async (button, gap) => {
      await button.scrollIntoViewIfNeeded();
      const b = await button.boundingBox();
      const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
      posts = 0;
      await p.touchscreen.tap(x, y);
      await p.waitForTimeout(gap);
      await p.touchscreen.tap(x, y);
      await p.waitForTimeout(1200);
    };
    const seen = async () => `${posts} / ${await p.evaluate(() => window.__clicks.slice(-2).join())}`;
    await p.goto(U(`/write/${id}/`));
    const box = m.getByRole("region", { name: "발행" });
    await box.getByText("이전 버전 발행", { exact: true }).waitFor({ timeout: 15000 });
    await tapTwice(box.getByRole("button", { name: "다시 발행", exact: true }), 240);
    check("WP14. F3-2 (webkit touch): post page, latest version: one release", posts === 1, await seen());
    await box.getByText("이전 버전 발행", { exact: true }).click();
    await tapTwice(box.getByRole("button", { name: "이 버전 발행", exact: true }), 310);
    check("WP14. F3-2 (webkit touch): post page, older version: one release", posts === 1, await seen());
    await m.getByRole("button", { name: "내용 수정" }).click();
    await m.locator(".ProseMirror").waitFor({ timeout: 15000 });
    const republish = m.getByRole("button", { name: "다시 발행", exact: true });
    await tapTwice(republish, 240);
    check("WP14. F3-2 (webkit touch): editor publish: one release, still in the editor", posts === 1 && p.url() === U(`/write/${id}/`) && (await m.locator(".ProseMirror").isVisible()), await seen());
    await republish.click();
    await p.waitForTimeout(600);
    check("WP14. F3-2 (webkit touch): a press a second later publishes again", posts === 2, await seen());
    const number = (await now(id)).latestVersion.number;
    await m.getByLabel("제목").fill("두 번 탭해 저장한 글");
    await tapTwice(m.getByRole("button", { name: "임시저장", exact: true }), 310);
    check("WP14. F3-2 (webkit touch): editor save: one version, the result stays", (await appears(m.getByText(`저장했습니다 · v${number + 1}`, { exact: true }))) && (await now(id)).latestVersion.number === number + 1, await seen());
  } catch (e) {
    check("WP14. F3-2 (webkit touch): finished", false, e.stack ?? String(e));
  } finally {
    await phone.close();
  }
}

// WP15. #157 내 글의 읽는 화면은 발행된 글과 같은 단에, 화면 가운데 놓인다: 같은 글을 두 화면에 열어 폭, 왼쪽 위치, 줄을 견준다.
// 댓글이 없는 글과 있는 글을 함께 본다. 편집 화면은 #155 이전 배치다.
try {
  const uid = () => crypto.randomUUID();
  const run = (text, marks = []) => ({ text, marks });
  const para = (...runs) => ({ id: uid(), type: "paragraph", align: "left", runs: runs.map((r) => (typeof r === "string" ? run(r) : r)) });
  const heading = (level, text) => ({ id: uid(), type: "heading", level, align: "left", runs: [run(text)] });
  const item = (text, sub) => ({ id: uid(), blocks: [para(text), ...(sub ? [sub] : [])] });
  const list = (ordered, ...items) => ({ id: uid(), type: "list", ordered, ...(ordered ? { start: 1 } : {}), items });
  const image = (widthPercent, align) => ({ id: uid(), type: "image", imageId: IMG, alt: "", caption: [run("그림 설명도 길면 줄이 바뀌므로 두 화면에서 같은 자리에서 바뀌어야 합니다")], widthPercent, align });
  const table = (rows, columnWidths) => ({
    id: uid(),
    type: "table",
    ...(columnWidths ? { columnWidths } : {}),
    rows: rows.map((cells, r) => ({ id: uid(), header: r === 0, cells: cells.map((t) => ({ id: uid(), align: "left", blocks: [{ id: uid(), type: "paragraph", runs: [run(t)] }] })) })),
  });
  const LONG = "초조한 전망대에서 넉 달 동안 한 주제의 소식을 따라가며 기록한 문장이 화면의 어느 자리에서 줄이 바뀌는지 확인하려고 충분히 길게 쓴 문단입니다. The quick brown fox -> jumps over 12:30 the lazy dog.";
  const title = "발행된 글과 편집 화면에서 같은 자리에서 줄이 바뀌어야 하는 아주 긴 제목을 하나 써 둡니다";
  const content = {
    format: "post-blocks",
    version: 1,
    blocks: [
      para(LONG, run(" 굵은 글자", ["bold"]), run(" inline_code()", ["code"]), run(" 큰 코드", ["code", { fontSize: 24 }]), run(" 큰 글자로 이어 쓴 문장", [{ fontSize: 24 }])),
      // 코드 안의 줄바꿈과, 서식이 다른 코드가 이어진 곳
      para("코드 ", run("first line()\nsecond line() 다음 줄까지 이어지는 긴 코드 글자입니다", ["code"]), run("bold()", ["bold", "code"]), run("color()", ["code", { color: "#DC2626" }]), run(" 뒤에 이어 쓴 문장도 같은 자리에서 줄이 바뀝니다")),
      ...[2, 3, 4].map((level) => heading(level, `소제목 ${level}도 한 줄을 넘기면 같은 자리에서 바뀌어야 하므로 조금 길게 적어 둡니다`)),
      list(false, item(LONG, list(true, item(LONG)))),
      { id: uid(), type: "quote", blocks: [para(LONG)] },
      { id: uid(), type: "code", language: "javascript", text: `const long = "${"0123456789 ".repeat(20)}";\nconst short = 1;` },
      { id: uid(), type: "divider" },
      image(50, "center"),
      image(100, "left"),
      image(10, "right"),
      image(10, "left"),
      { id: uid(), type: "embed", provider: "youtube", resourceId: "dQw4w9WgXcQ", caption: [run("영상 설명")] },
      table([["짧은 열", "긴 열"], ["가", "이 칸은 내용이 길어 열이 넓어집니다"]]),
      table([["하나", "둘", "셋", "넷", "다섯"], [...Array(4).fill("칸마다 내용이 길어 표가 본문보다 넓어지면 가로로 스크롤합니다"), "짧은 칸"]]),
      table([["좁게", "넓게"], [LONG, LONG]], [1, 3]),
      { id: uid(), type: "columns", columns: [{ id: uid(), width: 1, blocks: [para(LONG)] }, { id: uid(), width: 2, blocks: [para(LONG), image(80, "right")] }] },
    ],
  };
  const text = { title, description: "", tags: [], coverImageId: null, documentIds: [], materialIds: [], content };
  const create = async () => {
    const draft = (await api.send("POST", "/research/post-drafts", text)).body;
    return (await api.send("POST", `/research/post-drafts/${draft.id}/commit`, { expectedDraftRevision: draft.revision })).body.post;
  };
  const post = await create();
  const noted = await create();
  // 첫 문단, 목록, 칸에 하나씩. 첫 문단의 것은 답글과 긴 글자로 카드가 좁은 자리에서도 넘치지 않는지 본다
  const cell = content.blocks.find((b) => b.columnWidths).rows[1].cells[0].blocks[0];
  for (const [i, blockId] of [content.blocks[0].id, content.blocks.find((b) => b.type === "list").items[0].blocks[0].id, cell.id].entries()) {
    const c = (await api.send("POST", `/research/posts/${noted.id}/comments`, { versionId: noted.latestVersion.id, start: { blockId, offset: 0 }, end: { blockId, offset: 12 }, quote: LONG.slice(0, 12), body: `댓글 ${i} https://example.com/${"long".repeat(20)}` })).body;
    if (i === 0) await api.send("POST", `/research/posts/${noted.id}/comments/${c.id}/replies`, { body: "답글도 좁은 자리에서 줄이 바뀐다" });
  }
  const pv = await api.get(`/research/posts/${post.id}/publication-preview?versionId=${post.latestVersion.id}`);
  const release = (await api.send("POST", `/research/posts/${post.id}/publications`, { expectedVersion: pv.expectedVersion, versionId: pv.versionId, previewToken: pv.previewToken })).body;

  /** 본문의 줄과 상자 */
  const measure = (rootSelector, titleSelector) =>
    page.evaluate(
      async ([rootSel, titleSel]) => {
        await document.fonts.ready;
        const root = document.querySelector(rootSel);
        const round = (n) => Math.round(n * 10) / 10;
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { left: round(r.left), width: round(r.width), height: round(r.height) };
        };
        // 다음 글자가 앞 글자보다 왼쪽에서 시작하면 줄이 바뀐 것이다(글자 크기가 섞여도 된다)
        const lines = (el) => {
          const out = [""];
          let right = -Infinity;
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            for (let i = 0; i < n.length; i++) {
              const range = document.createRange();
              range.setStart(n, i);
              range.setEnd(n, i + 1);
              // WebKit은 줄의 첫 글자에 앞줄 끝의 폭 0 상자도 준다. 글자가 실제로 그려진 마지막 상자만 본다
              const r = [...range.getClientRects()].filter((b) => b.width).at(-1);
              if (!r || !n.data[i].trim()) {
                out[out.length - 1] += n.data[i];
                continue;
              }
              if (r.left < right - 2) out.push("");
              out[out.length - 1] += n.data[i];
              right = r.right;
            }
          }
          return out.map((l) => l.trim());
        };
        const all = (sel) => [...root.querySelectorAll(sel)];
        const t = document.querySelector(titleSel);
        const style = getComputedStyle(t);
        const pad = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
        const rootStyle = getComputedStyle(root);
        return {
          column: { left: round(root.getBoundingClientRect().left + parseFloat(rootStyle.paddingLeft)), width: round(root.clientWidth - parseFloat(rootStyle.paddingLeft) - parseFloat(rootStyle.paddingRight)) },
          title: {
            left: round(t.getBoundingClientRect().left + parseFloat(style.paddingLeft)),
            width: round(t.clientWidth - pad),
            height: round(t.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)),
            font: [style.fontFamily, style.fontSize, style.fontWeight, style.letterSpacing, style.lineHeight, style.wordBreak].join("/"),
          },
          lines: all("p, h2, h3, h4, figcaption, pre").map(lines),
          boxes: all("p, h2, h3, h4, li, blockquote, pre, hr, td, th, table").map((el) => ({ tag: el.tagName, ...box(el) })),
          wide: all("img, figure, figcaption, .aspect-video, .pb-column, .table-scroll").map((el) => ({ tag: el.tagName, ...box(el), height: 0 })), // 화면 밖 이미지는 나중에 불러와 높이가 다를 수 있다
          scroll: all(".table-scroll, pre").map((el) => el.scrollWidth - el.clientWidth),
          sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          // 발행 패널과 버전 기록
          others: [...document.querySelectorAll("main article h2")].filter((h) => ["발행", "버전 기록"].includes(h.textContent.trim())).map((h) => box(h.closest("section") ?? h)),
        };
      },
      [rootSelector, titleSelector]
    );
  const near = (a, b) => ["left", "width", "height"].every((k) => a[k] === undefined || Math.abs(a[k] - b[k]) <= 1);
  /** 처음으로 다른 것. 같으면 "" */
  const firstDiff = (a, b, same) => {
    if (a.length !== b.length) return `count ${a.length} / ${b.length}`;
    const i = a.findIndex((x, k) => !same(x, b[k]));
    return i < 0 ? "" : `#${i} ${JSON.stringify(a[i])} / ${JSON.stringify(b[i])}`;
  };
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const shoot = async (name) => {
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/157-${name}.png`, fullPage: true }).catch(() => {});
  };
  const newComment = page.getByRole("region", { name: "새 댓글" });
  const panel = main.getByRole("region", { name: "댓글", exact: true });
  /** 댓글 자리와 그 안에서 옆으로 넘치거나 잘린 것 */
  const margin = () =>
    page.evaluate(() => {
      const aside = document.querySelector("main article > aside");
      const bodyRight = document.querySelector("main article [data-version] .prose").getBoundingClientRect().right;
      const r = aside.getBoundingClientRect();
      const cut = [...aside.querySelectorAll("button, textarea, p, time, .comment-card, form, section")].filter((el) => {
        const b = el.getBoundingClientRect();
        return b.width > 0 && (b.left < r.left - 1 || b.right > r.right + 1 || el.scrollWidth > el.clientWidth + 1) && getComputedStyle(el).display !== "inline";
      });
      // 버튼의 글자는 한 줄이다
      const broken = [...aside.querySelectorAll("button")].filter((el) => el.innerText && el.getBoundingClientRect().height > 40).map((el) => el.innerText);
      return { gap: r.left - bodyRight, width: r.width, right: r.right, client: document.documentElement.clientWidth, cut: cut.map((el) => el.outerHTML.slice(0, 80)), broken };
    });
  for (const [width, colorScheme] of [[1920, "light"], [1440, "dark"], [1280, "light"], [1180, "light"], [1024, "dark"], [375, "light"]]) {
    const wide = width >= 1280;
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme });
    await page.goto(U(`/posts/${encodeURIComponent(release.slug)}/`));
    await main.locator("article .prose .pb-columns").waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    const published = await measure("main article .prose", "main article h1");
    await shoot(`published-${width}-${colorScheme}`);
    console.log(`WP15 ${width}px published column=${JSON.stringify(published.column)} title=${JSON.stringify(published.title)}`);
    check(`WP15. ${width}px published: in the middle, no sideways scroll`, published.sideways <= 0 && Math.abs(2 * published.column.left + published.column.width - width) <= 2, JSON.stringify([published.column, published.sideways]));
    for (const [name, on] of [["no comments", post], ["comments", noted]]) {
      const tag = `WP15. ${width}px reading, ${name}`;
      await page.goto(U(`/write/${on.id}/`));
      await main.locator("[data-version] .pb-columns").waitFor({ timeout: 15000 });
      if (on === noted) await panel.locator(".comment-card").nth(2).waitFor({ timeout: 15000 });
      await main.getByRole("heading", { name: "버전 기록" }).waitFor({ timeout: 15000 });
      await page.waitForTimeout(300);
      const m = await measure("main article [data-version] .prose", "main article h1");
      await shoot(`reading-${on === noted ? "comments" : "plain"}-${width}-${colorScheme}`);
      console.log(`WP15 ${width}px reading (${name}) column=${JSON.stringify(m.column)} title=${JSON.stringify(m.title)}`);
      check(`${tag}: body has the place and width of the published post`, near(m.column, published.column), JSON.stringify([m.column, published.column]));
      check(`${tag}: title font, place and height = published`, near(m.title, published.title) && m.title.font === published.title.font && published.title.height > 30, JSON.stringify([m.title, published.title]));
      check(`${tag}: publish panel and version history in the same column`, m.others.length === 2 && m.others.every((o) => Math.abs(o.left - published.column.left) <= 1 && o.width <= published.column.width + 1), JSON.stringify(m.others));
      check(`${tag}: page does not scroll sideways`, m.sideways <= 0, String(m.sideways));
      // 좁은 화면에서는 댓글 버튼이 글자 사이에 자리를 차지한다(#137). 줄은 댓글이 없는 글로 견준다
      if (wide || on === post) {
        let d = firstDiff(m.lines, published.lines, equal);
        check(`${tag}: every line breaks where the published post does`, published.lines.some((l) => l.length > 1) && !d, d);
        d = firstDiff(m.boxes, published.boxes, near) || firstDiff(m.wide, published.wide, near) || firstDiff(m.scroll, published.scroll, (x, y) => Math.abs(x - y) <= 1);
        check(`${tag}: every block has the same place and size`, !d, d);
      }
      if (!wide) {
        if (on === noted) {
          const [text, cards] = [await main.locator("[data-version] .prose").first().boundingBox(), await panel.boundingBox()];
          check(`${tag}: comments are below the body, in its column`, cards.y >= text.y + text.height && Math.abs(cards.x - published.column.left) <= 1 && cards.width <= published.column.width + 1, JSON.stringify([text, cards]));
        }
        continue;
      }
      // 고르면 옆에서 바로 쓰고, 본문은 그대로다
      await main.locator(`[data-leaf="${content.blocks[1].id}"]`).first().selectText();
      check(`${tag}: selecting text opens the box beside it`, await appears(newComment));
      await newComment.getByLabel("댓글").fill("옆에서 쓰는 댓글");
      const writing = await measure("main article [data-version] .prose", "main article h1");
      const d = firstDiff(writing.boxes, m.boxes, near) || firstDiff(writing.lines, m.lines, equal);
      check(`${tag}: the body stays while writing`, near(writing.column, m.column) && near(writing.title, m.title) && !d && writing.sideways <= 0, d || JSON.stringify([writing.column, m.column, writing.sideways]));
      const side = await margin();
      console.log(`WP15 ${width}px comments (${name}) ${JSON.stringify(side)}`);
      check(`${tag}: comments fit beside the body, nothing cut`, side.gap >= 15 && side.width >= 235 && side.width <= 321 && side.right <= side.client && side.cut.length === 0 && side.broken.length === 0, JSON.stringify(side));
      if (on === noted) {
        await panel.locator(".comment-card").first().getByRole("button", { name: "답글", exact: true }).click();
        const replying = await margin();
        check(`${tag}: the reply box fits too`, replying.cut.length === 0 && replying.broken.length === 0, JSON.stringify(replying));
      }
      if (width === 1280) {
        // 자리를 차지하는 세로 스크롤 막대(15px)가 있는 창: 폭 조건은 막대를 뺀 폭이 아니라 창 폭으로 정해진다
        await page.evaluate(() => (document.documentElement.style.paddingRight = "15px"));
        const barred = await margin();
        check(`${tag}: a 15px scrollbar still leaves the comments beside`, barred.gap >= 15 && barred.right <= 1265, JSON.stringify(barred));
      }
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ colorScheme: null });

  // 편집 화면은 #155 이전 배치다: 넓은 틀, 한 줄 제목 칸, 저장된 제목
  const editBox = () =>
    bodyBox().evaluate((el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return [r.left + parseFloat(s.paddingLeft), el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight)];
    });
  const isWide = ([left, width]) => Math.abs(left - 80) <= 1 && Math.abs(width - 1120) <= 1;
  await page.goto(U("/write/new/"));
  await bodyBox().waitFor({ timeout: 15000 });
  const fresh = await editBox();
  await page.goto(U(`/write/${post.id}/`));
  await main.getByRole("button", { name: "내용 수정" }).click();
  await bodyBox().waitFor({ timeout: 15000 });
  const editing = await editBox();
  check("WP15. new post and edit screens use the wide layout", isWide(fresh) && isWide(editing), JSON.stringify([fresh, editing]));
  const field = await main.getByLabel("제목", { exact: true }).evaluate((el) => [el.tagName, Math.round(parseFloat(getComputedStyle(el).fontSize))]);
  const heading1 = await main.locator("h1").first().evaluate((el) => [el.innerText, Math.round(parseFloat(getComputedStyle(el).fontSize))]);
  check("WP15. edit screen: one-line title field under the saved title", equal(field, ["INPUT", 16]) && equal(heading1, [title, 28]), JSON.stringify([field, heading1]));
  await shoot("edit-1280");

  // 고쳤다가 되돌린 글을 저장해도 새 버전이 없다(#141)
  await bodyBox().locator("p").first().click();
  await page.keyboard.type("가");
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(300);
  await press(saveButton());
  check("WP15. an undone edit makes no version", (await appears(main.getByText("바뀐 내용이 없어 새 버전을 만들지 않았습니다."))) && (await api.get(`/research/posts/${post.id}`)).latestVersion.number === 1);

  // 표 테두리 끌기: 옆으로 움직이지 않으면 저장하지 않고, 끈 만큼 바뀌며, 실행 취소 한 번으로 돌아간다
  const grid = bodyBox().locator("table").first();
  const look = () => grid.evaluate((el) => ({ fixed: el.classList.contains("pb-weighted"), widths: [...el.rows[0].cells].map((c) => c.getBoundingClientRect().width) }));
  await grid.locator("th").first().click();
  await grid.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const edge = await grid.locator("th").first().boundingBox();
  const at = { x: edge.x + edge.width - 2, y: edge.y + edge.height / 2 };
  const w0 = await look();
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x, at.y + 3, { steps: 3 });
  await page.mouse.up();
  const still = await look();
  check("WP15. a border released without moving sideways stores nothing", !w0.fixed && equal(still, w0), JSON.stringify([w0, still]));
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 60, at.y, { steps: 6 });
  const guide = await page.getByTestId("column-resize-guide").boundingBox();
  await page.mouse.up();
  const dragged = await look();
  check("WP15. dragging a border moves it by that much, to where the guide was", dragged.fixed && Math.abs(dragged.widths[0] - w0.widths[0] - 60) <= 2 && Math.abs(guide.x + 1 - edge.x - dragged.widths[0]) <= 2, JSON.stringify([w0, dragged, guide]));
  await page.keyboard.press("Control+z");
  check("WP15. one undo brings back the table without set widths", equal(await look(), w0), JSON.stringify(await look()));
} catch (e) {
  check("WP15. finished", false, e.stack ?? String(e));
}

check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\nRESULT ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
