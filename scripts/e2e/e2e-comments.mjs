// #137 글 본문 댓글 화면 검증(api-contracts/issue137-post-comments-v1.md). 모의 API(mock-posts.mjs) 뒤의 Next standalone을 실제 브라우저로 본다.
// 위치 판정·소유권·멱등은 실제 서버 테스트가 맡는다. 여기서는 선택 → 저장 → 표시, 키보드·터치, 공개 화면에 새지 않는 것을 본다.
import { chromium } from "playwright";

const ORIGIN = process.env.ORIGIN ?? "http://127.0.0.1:8080";
const BASE = process.env.BASE_PATH ?? "";
const U = (p) => `${ORIGIN}${BASE}${p}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  — ${detail}` : ""}`);
}
async function appears(locator, timeout = 8000) {
  return locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
}
async function gone(locator, timeout = 8000) {
  return locator.first().waitFor({ state: "detached", timeout }).then(() => true, () => false);
}
async function until(fn, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const uuid = () => crypto.randomUUID();
const run = (text, extra = {}) => ({ text, marks: [], ...extra });
const para = (...runs) => ({ id: uuid(), type: "paragraph", runs, align: "left" });
const cellPara = (text) => ({ id: uuid(), type: "paragraph", runs: [run(text)] });
const LINK = `${BASE}/tags/`;
const P1 = para(run("첫 문단 😀 이모지와 "), run("굵은 글자", { marks: ["bold"] }), run("가\n줄바꿈 뒤에 있다."));
const P2 = para(run("둘째 문단은 "), run("링크 글자", { link: `https://example.com${LINK}` }), run("를 담는다."));
const P3 = para(run("셋째 문단은 나중에 고친다."));
const LIST = { id: uuid(), type: "list", ordered: false, items: [{ id: uuid(), blocks: [para(run("목록 항목"))] }] };
const CODE = { id: uuid(), type: "code", text: "const a = 1;\nconst b = 2;", language: "javascript" };
const TABLE = { id: uuid(), type: "table", rows: [{ id: uuid(), header: false, cells: [{ id: uuid(), align: "left", blocks: [cellPara("왼쪽 칸")] }, { id: uuid(), align: "left", blocks: [cellPara("오른쪽 칸")] }] }] };
const content = (blocks) => ({ format: "post-blocks", version: 1, blocks });
// r1: 긴 원문. 공백 두 개와 줄바꿈도 그대로 보여야 한다
const LONG_TEXT = `${"서울 예산  부산 예산 ".repeat(50)}\n마지막`;
const LONG = para(run(LONG_TEXT));
const FIRST = [P1, P2, P3, LIST, CODE, TABLE, LONG];

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const dialogs = [];
page.on("dialog", (d) => {
  dialogs.push(d.message());
  void d.accept();
});
const main = page.locator("main");

const api = {
  async get(path) {
    return (await page.request.get(U(`/api${path}`))).json();
  },
  async send(method, path, data) {
    const { csrfToken } = await api.get("/auth/me");
    const r = await page.request.fetch(U(`/api${path}`), {
      method, data,
      headers: { Origin: ORIGIN, "X-CSRF-Token": csrfToken, "Idempotency-Key": uuid(), "X-Post-Contract-Revision": "1.1" },
    });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  },
};
async function save(blocks, post) {
  const text = { title: "본문 표시 확인", content: content(blocks), description: "", tags: [], coverImageId: null, documentIds: [], materialIds: [] };
  const base = post ? { postId: post.id, basePostVersion: post.version, baseVersionId: post.latestVersion.id } : {};
  const d = await api.send("POST", "/research/post-drafts", { ...text, ...base });
  return (await api.send("POST", `/research/post-drafts/${d.id}/commit`, { expectedDraftRevision: d.revision, ...(post ? { expectedVersion: post.version } : {}) })).post;
}
const listed = async (id) => (await api.get(`/research/posts/${id}/comments`)).items;

const composer = page.getByRole("region", { name: "새 댓글" });
const panel = page.getByRole("region", { name: "댓글", exact: true });
const pick = main.getByRole("button", { name: "댓글 달기", exact: true });
const card = (text, root = panel) => root.locator(".comment-card", { hasText: text });
// #139 버전 기록에서 펼친 v1의 댓글 모음과 본문
const oldPanel = page.getByRole("region", { name: "v1 댓글", exact: true });
const old = main.locator("#version-history .post-body");
const v1Row = main.getByRole("button", { name: /^v1 / });
const body = main.locator(".post-body").first();
const leaf = (id, root = body) => root.locator(`[data-leaf="${id}"]`);
const markText = (id, root = body) => root.locator(`mark[data-comments~="${id}"]`).evaluateAll((els) => els.map((e) => e.innerText).join("|"));

/** leaf 안 글자 위치(UTF-16, <br> 제외)의 화면 좌표. 마우스로 실제 드래그할 때 쓴다. */
const edge = (id, offset, side, scroll = true) =>
  leaf(id).evaluate((el, [offset, side, scroll]) => {
    if (scroll) el.scrollIntoView({ block: "center" });
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let left = offset;
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (left < n.length || (side === "end" && left === n.length)) {
        const r = document.createRange();
        const at = side === "end" ? left - 1 : left;
        r.setStart(n, at);
        r.setEnd(n, at + 1);
        const b = r.getBoundingClientRect();
        return { x: side === "end" ? b.right - 1 : b.left + 1, y: b.top + b.height / 2 };
      }
      left -= n.length;
    }
    throw new Error("offset outside leaf");
  }, [offset, side, scroll]);
async function drag(fromId, from, toId, to) {
  const b = await edge(toId, to, "end");
  const a = await edge(fromId, from, "start", false);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 5 });
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
}
/** 작성 창에 입력하고 저장한 뒤, 새 댓글을 API에서 읽어 돌려준다. */
async function write(postId, text, root = panel) {
  await composer.getByLabel("댓글").fill(text);
  await composer.getByRole("button", { name: "댓글 달기" }).click();
  await card(text, root).waitFor({ timeout: 8000 });
  return (await listed(postId)).find((c) => c.body === text);
}

await fetch(`${ORIGIN}/__mock/set?me=normal&health=normal&logout=normal&nextLogin=approved&access=approved`);
await page.goto(U("/"));
await page.locator("header").getByRole("link", { name: "GitHub 로그인" }).first().click();
await page.locator("header").getByText("mock-user").first().waitFor();

let post = await save(FIRST);
const open = async () => {
  await page.goto(U(`/write/${post.id}/`));
  await leaf(P1.id).waitFor();
};

try {
  // C1. 한 블록 안: 이모지·굵은 글자·줄바꿈에 걸친 드래그(발행 전)
  await open();
  check("C1. no comment panel or button before anything is selected", (await panel.count()) === 0 && (await pick.count()) === 0);
  // "😀 이모지와 굵은 글자가\n줄바": 화면 좌표는 <br>을 세지 않으므로 끝이 하나 작다
  await drag(P1.id, 5, P1.id, 21);
  const c1Quote = P1.runs.map((r) => r.text).join("").slice(5, 22);
  check("C1. a button appears for the selection", await appears(pick));
  await pick.click();
  check("C1. the composer shows the selected text", (await composer.locator("blockquote").innerText()).replace(/\s+/g, " ").trim() === c1Quote.replace(/\s+/g, " ").trim(), await composer.innerText());
  const c1 = await write(post.id, "이모지 댓글");
  check("C1. saved with code point offsets and the exact quote", c1.anchor.start.offset === 5 && c1.anchor.quote === c1Quote && c1.anchor.end.offset === 5 + [...c1Quote].length, JSON.stringify(c1.anchor));
  const clean = (s) => s.replace(/[|\s]/g, "");
  check("C1. the text is marked", clean(await markText(c1.id)) === clean(c1Quote), await markText(c1.id));
  await open();
  await card("이모지 댓글").waitFor();
  check("C1. same place after reload", clean(await markText(c1.id)) === clean(c1Quote));

  // C2. 여러 블록: 셋째 문단 → 목록 → 코드
  await drag(P3.id, 3, CODE.id, 5);
  await pick.click();
  const c2 = await write(post.id, "여러 블록 댓글");
  check("C2. quote joins blocks with one line break", c2.anchor.quote === "문단은 나중에 고친다.\n목록 항목\nconst", JSON.stringify(c2.anchor.quote));
  check("C2. every block in the range is marked", (await markText(c2.id)) === "문단은 나중에 고친다.|목록 항목|const", await markText(c2.id));
  await drag(TABLE.rows[0].cells[0].blocks[0].id, 0, TABLE.rows[0].cells[1].blocks[0].id, 3);
  await pick.click();
  const table = await write(post.id, "표 댓글");
  check("C2. table cells", table.anchor.quote === "왼쪽 칸\n오른쪽", JSON.stringify(table.anchor.quote));
  await leaf(LONG.id).selectText();
  await pick.click();
  const long = await write(post.id, "긴 원문 댓글");
  check("C2. long quote saved whole", long.anchor.quote === LONG_TEXT);

  // C3. 표시된 글자 안에서 드래그: 기존 댓글이 열리지 않고, 겹친 댓글을 각각 연다
  await page.reload();
  await card("이모지 댓글").waitFor();
  await drag(P1.id, 11, P1.id, 14);
  await page.waitForTimeout(400);
  check("C3. dragging inside a mark does not open the old comment", (await panel.locator("[data-active]").count()) === 0 && (await pick.isVisible()));
  await pick.click();
  const over = await write(post.id, "겹치는 댓글");
  await body.locator(`mark[data-comments~="${c1.id}"][data-comments~="${over.id}"]`).first().click();
  check("C3. clicking the overlap opens both", (await appears(panel.locator(`#comment-${c1.id}[data-active]`))) && (await appears(panel.locator(`#comment-${over.id}[data-active]`))));
  await body.locator(`mark[data-comments="${c1.id}"]`).first().click();
  check("C3. clicking outside the overlap opens one", await until(async () => (await panel.locator("[data-active]").count()) === 1));

  // C4. 링크 글자의 댓글: 링크는 링크만, 버튼은 댓글만
  await context.route("https://example.com/**", (r) => r.fulfill({ contentType: "text/html", body: "ok" }));
  const linkEnd = P2.runs[0].text.length + 5;
  await drag(P2.id, P2.runs[0].text.length - 4, P2.id, linkEnd);
  await pick.click();
  const linked = await write(post.id, "링크 댓글");
  await page.reload();
  await card("링크 댓글").waitFor();
  const [popup] = await Promise.all([page.waitForEvent("popup"), leaf(P2.id).locator("a mark").first().click()]);
  await popup.waitForURL("https://example.com/**").catch(() => {});
  check("C4. clicking marked link text follows the link only", popup.url().startsWith("https://example.com/") && (await panel.locator("[data-active]").count()) === 0);
  await popup.close();
  await body.locator(`[data-comment-end~="${linked.id}"]`).click();
  check("C4. the button after the link opens the comment", (await appears(panel.locator(`#comment-${linked.id}[data-active]`))) && context.pages().length === 1);

  // C5. 키보드: 선택 넓히기 → 단축키, 본문 버튼 ↔ 댓글
  const word = await edge(P3.id, 0, "start");
  await page.mouse.dblclick(word.x + 4, word.y);
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  const chosen = await page.evaluate(() => getSelection().toString());
  await page.keyboard.press("Control+Alt+m");
  check("C5. the shortcut opens the composer with focus in the text box", (await appears(composer)) && (await composer.getByLabel("댓글").evaluate((el) => el === document.activeElement)));
  await page.keyboard.type("키보드 댓글");
  await page.keyboard.press("Control+Enter");
  await card("키보드 댓글").waitFor();
  const typed = (await listed(post.id)).find((c) => c.body === "키보드 댓글");
  check("C5. keyboard selection is saved as chosen", typed.anchor.quote === chosen && chosen.length > 0, `${typed.anchor.quote} / ${chosen}`);
  const end = body.locator(`[data-comment-end~="${typed.id}"]`);
  await end.focus();
  await page.keyboard.press("Enter");
  check("C5. Enter on the body button moves focus to the comment", await until(() => page.evaluate((id) => document.activeElement?.id === `comment-${id}`, typed.id)));
  check("C5. the body button has a name", /댓글.*열기/.test(await end.getAttribute("aria-label")));
  await card("키보드 댓글").getByTitle("본문에서 보기").focus();
  await page.keyboard.press("Enter");
  check("C5. Enter on the quote moves focus to the body", await until(() => end.evaluate((el) => el === document.activeElement)));

  // C6. 수정·답글·해결·다시 열기·삭제
  const fixed = panel.locator(`#comment-${typed.id}`);
  await fixed.getByRole("button", { name: "수정", exact: true }).click();
  await fixed.getByLabel("댓글 수정").fill("고친 댓글");
  await fixed.getByRole("button", { name: "저장" }).click();
  check("C6. edited", await appears(card("고친 댓글")));
  await fixed.getByRole("button", { name: "답글", exact: true }).click();
  await fixed.getByLabel("답글", { exact: true }).last().fill("내 답글");
  await fixed.getByRole("button", { name: "답글 달기" }).click();
  check("C6. replied, own reply has no author label", (await appears(fixed.getByText("내 답글"))) && (await fixed.getByText("에이전트").count()) === 0);
  await fixed.getByRole("button", { name: "해결", exact: true }).click();
  check("C6. resolved comments leave the open list and the body", (await gone(fixed)) && (await body.locator(`[data-comments~="${typed.id}"]`).count()) === 0);
  await panel.getByRole("button", { name: /^해결됨/ }).click();
  check("C6. resolved list", await appears(card("고친 댓글")));
  await card("고친 댓글").getByRole("button", { name: "다시 열기" }).click();
  await panel.getByRole("button", { name: /^열림/ }).click();
  check("C6. reopened and marked again", (await appears(card("고친 댓글"))) && (await body.locator(`mark[data-comments~="${typed.id}"]`).count()) > 0);
  await card("고친 댓글").getByRole("button", { name: "삭제", exact: true }).click();
  check("C6. deleted after a confirmation that counts replies", (await gone(card("고친 댓글"))) && dialogs.at(-1)?.includes("답글 1개"), dialogs.at(-1));

  // C7. 에이전트 답글·해결, 화면이 모르는 사이 바뀐 댓글
  await fetch(`${ORIGIN}/__mock/agent-comment?id=${c1.id}&reply=${encodeURIComponent("에이전트가 고쳤습니다")}`);
  const first = panel.locator(`#comment-${c1.id}`);
  await first.getByRole("button", { name: "수정", exact: true }).click();
  await first.getByLabel("댓글 수정").fill("보존할 입력");
  await first.getByRole("button", { name: "저장" }).click();
  check("C7. a stale edit is refused, input kept, new reply loaded", (await appears(first.getByText("댓글이 그사이 바뀌었습니다", { exact: false }))) && (await first.getByLabel("댓글 수정").inputValue()) === "보존할 입력" && (await appears(first.getByText("에이전트가 고쳤습니다"))));
  check("C7. saving waits until the change is seen", await first.getByRole("button", { name: "저장" }).isDisabled());
  await first.getByRole("button", { name: "이어서 수정" }).click();
  check("C7. going on keeps the input and focuses it", await until(() => first.getByLabel("댓글 수정").evaluate((el) => el === document.activeElement && el.value === "보존할 입력")));
  await first.getByRole("button", { name: "저장" }).click();
  check("C7. saving again works", await until(async () => (await listed(post.id)).find((c) => c.id === c1.id).body === "보존할 입력"));
  const reply = first.getByRole("list", { name: "답글" }).locator("li", { hasText: "에이전트가 고쳤습니다" });
  check("C7. agent reply: labelled 에이전트, can be deleted but not edited", (await appears(reply.getByText("에이전트", { exact: true }))) && (await reply.getByRole("button", { name: "답글 수정" }).count()) === 0 && (await reply.getByRole("button", { name: "답글 삭제" }).count()) === 1);

  // C7b. r1 blocker: 다른 카드의 409로 목록을 다시 읽어도, 수정 중이던 카드가 다른 탭의 변경을 덮어쓰지 않는다
  const cardOf = (c) => panel.locator(`#comment-${c.id}`);
  const stored = async (c) => (await listed(post.id)).find((x) => x.id === c.id);
  const elsewhere = async (c, method, action, data = {}) => api.send(method, `/research/posts/${post.id}/comments/${c.id}${action}`, { expectedVersion: (await stored(c)).version, ...data });
  const stale = (c) => cardOf(c).getByText("댓글이 그사이 바뀌었습니다", { exact: false });
  const [a, b] = [over, linked];
  const patches = [];
  page.on("request", (r) => r.method() === "PATCH" && patches.push(r.postDataJSON()));
  const input = cardOf(a).getByLabel("댓글 수정");
  await cardOf(a).getByRole("button", { name: "수정", exact: true }).click();
  await input.fill("이 탭의 입력");
  const startedAt = (await stored(a)).version;
  await elsewhere(a, "PATCH", "", { body: "다른 탭의 내용" });
  await elsewhere(b, "POST", "/resolve");
  await cardOf(b).getByRole("button", { name: "해결", exact: true }).click();
  check("C7b. the other tab's text is shown and the input kept", (await appears(cardOf(a).getByText("다른 탭의 내용", { exact: true }))) && (await appears(stale(a))) && (await input.inputValue()) === "이 탭의 입력");
  await input.press("Control+Enter");
  await page.waitForTimeout(300);
  check("C7b. nothing is overwritten before it is seen", patches.length === 0 && (await cardOf(a).getByRole("button", { name: "저장" }).isDisabled()) && (await stored(a)).body === "다른 탭의 내용", JSON.stringify(patches));
  await cardOf(a).getByRole("button", { name: "이어서 수정" }).click();
  await cardOf(a).getByRole("button", { name: "저장" }).click();
  check("C7b. saved on the version that was seen", (await until(async () => (await stored(a)).body === "이 탭의 입력")) && patches.length === 1 && patches[0].expectedVersion === startedAt + 1, JSON.stringify(patches));

  // 답글 수정도 같다: 시작한 버전으로 보내 거절되고, 확인한 뒤 저장된다. 삭제된 답글은 입력만 남는다
  await cardOf(a).getByRole("button", { name: "답글", exact: true }).click();
  await cardOf(a).getByRole("textbox", { name: "답글", exact: true }).fill("처음 답글");
  await cardOf(a).getByRole("button", { name: "답글 달기" }).click();
  await cardOf(a).getByRole("button", { name: "답글 수정" }).click();
  const replyInput = cardOf(a).getByRole("textbox", { name: "답글 수정" });
  await replyInput.fill("이 탭의 답글");
  const { version: replyAt, replies: [mineReply] } = await stored(a);
  await elsewhere(a, "PATCH", `/replies/${mineReply.id}`, { body: "다른 탭의 답글" });
  await cardOf(a).getByRole("button", { name: "저장" }).click();
  check("C7b. a stale reply edit is refused, both texts shown", (await appears(stale(a))) && (await appears(cardOf(a).getByText("다른 탭의 답글", { exact: true }))) && (await replyInput.inputValue()) === "이 탭의 답글" && patches.at(-1).expectedVersion === replyAt && (await stored(a)).replies[0].body === "다른 탭의 답글");
  await cardOf(a).getByRole("button", { name: "이어서 수정" }).click();
  await cardOf(a).getByRole("button", { name: "저장" }).click();
  check("C7b. the reply is saved after it is seen", await until(async () => (await stored(a)).replies[0].body === "이 탭의 답글"));
  await cardOf(a).getByRole("button", { name: "답글 수정" }).click();
  await replyInput.fill("남길 답글");
  await elsewhere(a, "DELETE", `/replies/${mineReply.id}`);
  await cardOf(a).getByRole("button", { name: "저장" }).click();
  check("C7b. reply deleted elsewhere: input kept, cannot be saved", (await appears(cardOf(a).getByText("삭제된 답글입니다."))) && (await replyInput.inputValue()) === "남길 답글" && (await cardOf(a).getByRole("button", { name: "저장" }).isDisabled()));
  await cardOf(a).getByRole("button", { name: "취소" }).click();

  // 다른 탭에서 해결·삭제: 입력하던 카드가 사라지지 않는다
  await cardOf(a).getByRole("button", { name: "수정", exact: true }).click();
  await input.fill("남길 입력");
  await elsewhere(a, "POST", "/resolve");
  await cardOf(a).getByRole("button", { name: "저장" }).click();
  check("C7b. resolved elsewhere: the card and input stay", (await appears(stale(a))) && (await input.inputValue()) === "남길 입력");
  await panel.getByRole("button", { name: /^해결됨/ }).click();
  await panel.getByRole("button", { name: /^열림/ }).click();
  check("C7b. input survives switching lists", (await input.inputValue()) === "남길 입력");
  await elsewhere(a, "DELETE", "");
  await cardOf(a).getByRole("button", { name: "이어서 수정" }).click();
  await cardOf(a).getByRole("button", { name: "저장" }).click();
  check("C7b. deleted elsewhere: input kept, cannot be saved", (await appears(cardOf(a).getByText("삭제된 댓글입니다."))) && (await input.inputValue()) === "남길 입력" && (await cardOf(a).getByRole("button", { name: "저장" }).isDisabled()));
  await cardOf(a).getByRole("button", { name: "취소" }).click();
  check("C7b. the deleted card goes away on cancel", await gone(cardOf(a)));

  // C7c. r2 blocker: 보내는 중이거나 응답을 잃은 뒤 목록을 오가도 같은 답글·댓글이 두 번 저장되지 않는다
  const toggleTabs = async () => {
    await panel.getByRole("button", { name: /^해결됨/ }).click();
    await gone(first);
    await panel.getByRole("button", { name: /^열림/ }).click();
    await first.waitFor();
  };
  const keys = [];
  page.on("request", (r) => r.method() === "POST" && /\/(replies|comments)$/.test(r.url()) && keys.push(r.headers()["idempotency-key"]));
  const newReply = first.getByRole("textbox", { name: "답글", exact: true });
  const submitReply = first.getByRole("button", { name: "답글 달기" });
  const repliesOf = async (text) => (await stored(c1)).replies.filter((r) => r.body === text).length;

  let release;
  const held = new Promise((r) => (release = r));
  const hold = async (r) => {
    await held;
    await r.continue();
  };
  await page.route("**/replies", hold);
  await first.getByRole("button", { name: "답글", exact: true }).click();
  await newReply.fill("보류 답글");
  await submitReply.click();
  await toggleTabs();
  check("C7c. still sending after switching lists: no second submit, edit or cancel", (await newReply.inputValue()) === "보류 답글" && (await submitReply.isDisabled()) && !(await newReply.isEditable()) && (await first.getByRole("button", { name: "취소" }).isDisabled()));
  await newReply.press("Control+Enter");
  const other = cardOf(c2).getByLabel("댓글 수정");
  await cardOf(c2).getByRole("button", { name: "수정", exact: true }).click();
  await other.fill("그 사이 시작한 입력");
  release();
  check("C7c. the late response closes only its own form", (await gone(newReply)) && (await other.inputValue()) === "그 사이 시작한 입력");
  await page.waitForTimeout(300);
  check("C7c. sent once, stored once", keys.length === 1 && (await repliesOf("보류 답글")) === 1, `${keys.length} requests, ${await repliesOf("보류 답글")} stored`);
  await cardOf(c2).getByRole("button", { name: "취소" }).click();
  await page.unroute("**/replies", hold);

  // 서버는 저장했지만 응답을 잃음
  const lose = async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    await r.fetch();
    await r.abort();
  };
  keys.length = 0;
  await page.route("**/replies", lose);
  await first.getByRole("button", { name: "답글", exact: true }).click();
  await newReply.fill("유실 답글");
  await submitReply.click();
  check("C7c. a lost response is reported and the input kept", (await appears(first.getByRole("alert"))) && (await repliesOf("유실 답글")) === 1);
  await page.unroute("**/replies", lose);
  await toggleTabs();
  check("C7c. the failure and input are still there after switching lists", (await first.getByRole("alert").count()) === 1 && (await newReply.inputValue()) === "유실 답글");
  await submitReply.click();
  check("C7c. the retry uses the same key and stores nothing twice", (await gone(newReply)) && keys.length === 2 && keys[0] === keys[1] && (await repliesOf("유실 답글")) === 1, `${keys.join(" ")}, ${await repliesOf("유실 답글")} stored`);

  keys.length = 0;
  await page.route("**/comments", lose);
  const lost = async () => {
    await leaf(P1.id).selectText();
    await pick.click();
    await composer.getByLabel("댓글").fill("유실 댓글");
    await composer.getByRole("button", { name: "댓글 달기" }).click();
  };
  await lost();
  await composer.getByRole("alert").waitFor();
  await page.unroute("**/comments", lose);
  await composer.getByRole("button", { name: "취소" }).click();
  await gone(composer);
  await lost();
  check("C7c. a lost new comment written again after cancelling is stored once", (await appears(card("유실 댓글"))) && keys.length === 2 && keys[0] === keys[1] && (await listed(post.id)).filter((c) => c.body === "유실 댓글").length === 1, keys.join(" "));

  // C8. 새 버전(#139): 댓글은 단 버전에만 보인다. 쓰던 입력은 남아 원래 버전에 저장된다
  const v1 = post.latestVersion;
  await first.getByRole("button", { name: "답글", exact: true }).click();
  await newReply.fill("v1에 쓰던 답글");
  await leaf(P3.id).selectText();
  await pick.click();
  await composer.getByLabel("댓글").fill("v1에 쓰던 댓글");
  post = await save([para(run("앞에 넣은 문단.")), P1, P2, { ...P3, runs: [run("완전히 다른 내용.")] }], post);
  // 작성 창이 화면 아래를 덮으므로 키보드로 누른다. 이 응답으로 화면이 v2를 알게 된다
  await cardOf(c2).getByRole("button", { name: "해결", exact: true }).press("Enter");
  const toV2 = main.getByRole("button", { name: "v2 보기" });
  const openOnV1 = async () => (await listed(post.id)).filter((c) => c.state === "open" && c.anchor.versionId === v1.id).length;
  const counted = (n) => until(async () => (await v1Row.innerText()).includes(`열린 댓글 ${n}`));
  check("C8. a new version is announced, the one being read stays", (await appears(toV2)) && (await body.innerText()).includes("셋째 문단은") && (await card("표 댓글").count()) === 1);
  // 그 사이 다른 탭: v1 댓글에 답글·해결, v2에 새 댓글. 넘어갈 때 다시 읽는 응답은 답글을 저장한 뒤에 오게 붙잡는다
  const away = (await listed(post.id)).find((c) => c.body === "유실 댓글");
  await api.send("POST", `/research/posts/${post.id}/comments/${away.id}/replies`, { body: "다른 탭의 v1 답글" });
  await elsewhere(away, "POST", "/resolve");
  await api.send("POST", `/research/posts/${post.id}/comments`, { versionId: post.latestVersion.id, start: { blockId: P2.id, offset: 0 }, end: { blockId: P2.id, offset: 2 }, quote: "둘째", body: "다른 탭의 v2 댓글" });
  let reads = 0;
  let releaseRead;
  const heldRead = new Promise((r) => (releaseRead = r));
  const holdRead = async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    reads++;
    const response = await r.fetch();
    await heldRead;
    await r.fulfill({ response });
  };
  await page.route("**/comments", holdRead);
  await toV2.press("Enter");
  check("C8. v2 has no v1 comments in the body", (await appears(body.getByText("앞에 넣은 문단."))) && (await body.locator("mark, .comment-button").count()) === 0);
  check("C8. v2 lists only the card being written in, with its version", (await panel.locator(".comment-card").count()) === 1 && (await first.getByText("v1", { exact: true }).count()) === 1 && (await panel.getByRole("button", { name: "열림 0" }).count()) === 1, await panel.innerText().catch(() => "no panel"));
  check("C8. both inputs survive the new version", (await newReply.inputValue()) === "v1에 쓰던 답글" && (await composer.getByLabel("댓글").inputValue()) === "v1에 쓰던 댓글");
  await newReply.press("Control+Enter");
  const focusedCard = (c) => until(() => page.evaluate((id) => document.activeElement?.id === `comment-${id}`, c.id));
  check("C8. the reply is saved on the v1 comment and shown there", (await focusedCard(c1)) && (await appears(card("v1에 쓰던 답글", oldPanel))) && (await repliesOf("v1에 쓰던 답글")) === 1);
  check("C8. nothing of v1 is left beside v2", await gone(panel));
  check("C8. the list is being read again", await until(async () => reads === 1), `${reads} reads`);
  releaseRead();
  const onV2 = card("다른 탭의 v2 댓글");
  check("C8. comments written on v2 elsewhere appear without a page reload", (await appears(onV2)) && (await appears(body.locator("mark"))));
  check("C8. v1 changes made elsewhere are read too, own reply kept", (await counted(await openOnV1())) && (await gone(card("유실 댓글", oldPanel))) && (await appears(card("v1에 쓰던 답글", oldPanel))), await v1Row.innerText());
  await oldPanel.getByRole("button", { name: /^해결됨/ }).click();
  check("C8. the comment resolved elsewhere has its reply", await appears(card("유실 댓글", oldPanel).getByText("다른 탭의 v1 답글")));
  await oldPanel.getByRole("button", { name: /^열림/ }).click();
  await page.unroute("**/comments", holdRead);
  check("C8. the new comment being written is still there", (await composer.getByLabel("댓글").inputValue()) === "v1에 쓰던 댓글");
  await onV2.getByRole("button", { name: "삭제", exact: true }).press("Enter");
  await gone(panel);
  const late = await write(post.id, "v1에 쓰던 댓글", oldPanel);
  check("C8. the comment is saved on v1", late.anchor.versionId === v1.id && late.anchor.quote === "셋째 문단은 나중에 고친다." && (await focusedCard(late)) && (await panel.count()) === 0, JSON.stringify(late.anchor));

  await open();
  const n = await openOnV1();
  check("C8. v2 after reload: no comments, v1 row shows its open count", (await counted(n)) && (await panel.count()) === 0 && (await body.locator("mark").count()) === 0 && (await main.getByRole("button", { name: /^v2 / }).getByText("열린 댓글").count()) === 0, await v1Row.innerText());
  await v1Row.click();
  await oldPanel.waitFor();
  check("C8. v1 shows its comments where they were written", (await oldPanel.locator(".comment-card").count()) === n && (await markText(table.id, old)) === "왼쪽 칸|오른쪽" && clean(await markText(c1.id, old)) === clean(c1Quote), await markText(table.id, old));
  check("C8. v1 keeps replies", (await appears(card("v1에 쓰던 답글", oldPanel).getByText("에이전트가 고쳤습니다"))));
  const boxes = [await old.boundingBox(), await oldPanel.boundingBox()];
  check("C8. wide screen: v1 comments beside the v1 body", boxes[1].x >= boxes[0].x + boxes[0].width, JSON.stringify(boxes));
  await card("표 댓글", oldPanel).getByTitle("본문에서 보기").click();
  check("C8. the quote leads to the v1 body", await until(() => old.locator(`[data-comment-end~="${table.id}"]`).evaluate((el) => el === document.activeElement)));
  await old.locator(`mark[data-comments~="${table.id}"]`).first().click();
  check("C8. a v1 mark opens the v1 card", (await focusedCard(table)) && (await oldPanel.locator(`#comment-${table.id}[data-active]`).count()) === 1);
  await oldPanel.getByRole("button", { name: /^해결됨/ }).click();
  check("C8. v1 keeps the resolved state", await appears(card("여러 블록 댓글", oldPanel).getByText(/^해결 · /)));
  await card("여러 블록 댓글", oldPanel).getByRole("button", { name: "다시 열기" }).click();
  check("C8. reopening counts it again", await counted(n + 1));
  await oldPanel.getByRole("button", { name: /^열림/ }).click();
  await card("여러 블록 댓글", oldPanel).getByRole("button", { name: "해결", exact: true }).click();
  check("C8. resolving takes it off the count and the v1 body", (await counted(n)) && (await until(async () => (await old.locator(`mark[data-comments~="${c2.id}"]`).count()) === 0)));

  // v1을 접어도 쓰던 입력은 보이는 곳에 남고, 다시 펼치면 돌아간다
  const kept = "접어도 남을 입력";
  await card("표 댓글", oldPanel).getByRole("button", { name: "답글", exact: true }).click();
  await card("표 댓글", oldPanel).getByRole("textbox", { name: "답글", exact: true }).fill(kept);
  await v1Row.click();
  check("C8. closing v1 keeps the input in sight", (await appears(cardOf(table))) && (await cardOf(table).getByRole("textbox", { name: "답글", exact: true }).inputValue()) === kept && (await oldPanel.count()) === 0);
  await v1Row.click();
  check("C8. opening v1 takes it back, once", (await appears(card("표 댓글", oldPanel))) && (await card("표 댓글", oldPanel).getByRole("textbox", { name: "답글", exact: true }).inputValue()) === kept && (await gone(panel)) && (await page.locator(`#comment-${table.id}`).count()) === 1);
  await card("표 댓글", oldPanel).getByRole("button", { name: "취소" }).click();

  // r1 major: 긴 원문을 마지막 글자까지 볼 수 있다
  const longCard = card("긴 원문 댓글", oldPanel);
  const quote = longCard.locator("[data-quote]");
  const cut = () => quote.evaluate((el) => el.scrollHeight > el.clientHeight + 1);
  const toggle = longCard.getByRole("button", { name: "펼치기" });
  check("C8. a long quote starts folded", (await appears(toggle)) && (await cut()));
  check("C8. a short quote has nothing to unfold", (await card("표 댓글", oldPanel).getByRole("button", { name: "펼치기" }).count()) === 0);
  await toggle.click();
  const whole = await quote.evaluate((el) => {
    const r = document.createRange();
    r.setStart(el.firstChild, el.firstChild.length - 1);
    r.setEnd(el.firstChild, el.firstChild.length);
    const [last, box] = [r.getBoundingClientRect(), el.getBoundingClientRect()];
    return { text: el.innerText, inside: last.height > 0 && last.bottom <= box.bottom + 1 };
  });
  check("C8. unfolded: every character with its spaces and line break", !(await cut()) && whole.inside && whole.text === LONG_TEXT, JSON.stringify({ inside: whole.inside, length: whole.text.length, want: LONG_TEXT.length }));
  await longCard.getByRole("button", { name: "접기" }).click();
  check("C8. folded again", (await appears(toggle)) && (await cut()));

  await leaf(LIST.items[0].blocks[0].id, old).selectText();
  await pick.click();
  const onOld = await write(post.id, "이전 버전 댓글", oldPanel);
  check("C8. commenting on the old version: only there", onOld.anchor.versionId === v1.id && onOld.anchor.quote === "목록 항목" && (await counted(n + 1)) && (await panel.count()) === 0, JSON.stringify(onOld.anchor));

  // C8b. 쓰기 응답이 오는 사이 다른 탭에서 그 댓글을 삭제하면, 늦은 응답이 댓글을 되살리지 않는다
  const holdAnswer = (pattern) => {
    let free;
    const answered = new Promise((r) => (free = r));
    const handler = async (r) => {
      if (r.request().method() !== "POST") return r.continue();
      const response = await r.fetch();
      await answered;
      await r.fulfill({ response });
    };
    return { hold: () => page.route(pattern, handler), free, stop: () => page.unroute(pattern, handler) };
  };
  const slowReply = holdAnswer("**/replies");
  await slowReply.hold();
  const lateCard = oldPanel.locator(`#comment-${late.id}`);
  await lateCard.getByRole("button", { name: "답글", exact: true }).click();
  await lateCard.getByRole("textbox", { name: "답글", exact: true }).fill("늦은 답글");
  await lateCard.getByRole("button", { name: "답글 달기" }).click();
  await until(async () => (await stored(late)).replies.length === 1);
  await elsewhere(late, "DELETE", "");
  await elsewhere(onOld, "POST", "/resolve");
  await oldPanel.locator(`#comment-${onOld.id}`).getByRole("button", { name: "해결", exact: true }).click();
  check("C8b. the deletion is seen while the reply is on its way", (await appears(lateCard.getByText("삭제된 댓글입니다."))) && (await counted(await openOnV1())));
  slowReply.free();
  await gone(lateCard);
  await page.waitForTimeout(500);
  check("C8b. the late reply does not bring the deleted comment back", (await lateCard.count()) === 0 && (await old.locator(`mark[data-comments~="${late.id}"]`).count()) === 0 && (await counted(await openOnV1())), await v1Row.innerText());
  await slowReply.stop();

  const slowNew = holdAnswer("**/comments");
  await slowNew.hold();
  await leaf(LIST.items[0].blocks[0].id, old).selectText();
  await pick.click();
  await composer.getByLabel("댓글").fill("늦은 새 댓글");
  await composer.getByRole("button", { name: "댓글 달기" }).click();
  const made = async () => (await listed(post.id)).find((c) => c.body === "늦은 새 댓글");
  await until(made);
  await elsewhere(await made(), "DELETE", "");
  // 다른 카드의 409로 목록을 다시 읽는다(그 목록에는 방금 만든 댓글이 없다)
  await api.send("POST", `/research/posts/${post.id}/comments/${table.id}/replies`, { body: "버전을 올리는 답글" });
  await oldPanel.locator(`#comment-${table.id}`).getByRole("button", { name: "해결", exact: true }).press("Enter");
  await card("표 댓글", oldPanel).getByText("버전을 올리는 답글").waitFor();
  await page.evaluate((text) => {
    window.__ghosts = 0;
    window.__watch = new MutationObserver(() => (window.__ghosts += [...document.querySelectorAll(".comment-card")].filter((e) => e.textContent.includes(text)).length));
    window.__watch.observe(document.body, { childList: true, subtree: true });
  }, "늦은 새 댓글");
  slowNew.free();
  await gone(composer);
  await page.waitForTimeout(500);
  const ghosts = await page.evaluate(() => (window.__watch.disconnect(), window.__ghosts));
  check("C8b. a new comment deleted before its answer arrives never shows", ghosts === 0 && (await card("늦은 새 댓글", oldPanel).count()) === 0 && (await counted(await openOnV1())), `${ghosts} ghosts, ${await v1Row.innerText()}`);
  await slowNew.stop();

  // C9. 발행 중·발행 취소 뒤에도 달 수 있고 공개 화면·미리보기에는 없다. 댓글은 글 버전을 올리지 않는다
  const before = (await api.get(`/research/posts/${post.id}`)).version;
  await main.getByRole("button", { name: "발행 미리보기" }).click();
  await main.getByRole("button", { name: "이 버전 발행" }).waitFor();
  const publish = main.getByRole("region", { name: "발행" });
  check("C9. publish preview has no comment traces", (await publish.locator(".post-body").count()) === 1 && (await publish.locator("[data-leaf], mark, .comment-button").count()) === 0);
  await main.getByRole("button", { name: "이 버전 발행" }).click();
  await until(async () => (await api.get(`/research/posts/${post.id}`)).publication);
  await open();
  await leaf(P2.id).selectText();
  await pick.click();
  const live = await write(post.id, "발행 중 댓글");
  check("C9. comment while published: v2 lists only its own", live.anchor.versionNumber === 2 && (await panel.locator(".comment-card").count()) === 1);
  check("C9. comments do not change the post version", (await api.get(`/research/posts/${post.id}`)).version === before + 1);
  const slug = (await api.get(`/research/posts/${post.id}`)).publication.slug;
  const visitor = await (await browser.newContext()).newPage();
  for (const [who, p] of [["visitor", visitor], ["author", await context.newPage()]]) {
    await p.goto(U(`/posts/${slug}/`));
    await p.locator(".post-body").waitFor();
    check(`C9. public page has no comment traces (${who})`, (await p.locator("[data-leaf], mark, .comment-button, .comment-card").count()) === 0 && !(await p.locator("main").innerText()).includes("댓글"));
    await p.locator(".post-body p").first().selectText();
    await p.waitForTimeout(400);
    check(`C9. selecting on the public page offers nothing (${who})`, (await p.getByRole("button", { name: "댓글 달기" }).count()) === 0);
    await p.close();
  }
  const publicJson = JSON.stringify([await api.get("/public/posts"), await api.get(`/public/posts/${slug}`), await api.get(`/research/posts/${post.id}`)]);
  check("C9. post and public responses carry no comments", !publicJson.includes("발행 중 댓글") && !publicJson.includes("보존할 입력"));
  await api.send("DELETE", `/research/posts/${post.id}/publication`, { expectedVersion: (await api.get(`/research/posts/${post.id}`)).version });
  await open();
  await leaf(P1.id).selectText();
  await pick.click();
  check("C9. comment after unpublishing", !!(await write(post.id, "발행 취소 뒤 댓글")));

  // C10. 에이전트 해결: 반영한 버전
  await fetch(`${ORIGIN}/__mock/agent-comment?id=${c1.id}&resolve=1&reply=done`);
  await page.reload();
  await v1Row.click();
  await oldPanel.getByRole("button", { name: /^해결됨/ }).click();
  check("C10. resolved on v1 by the agent, with the version that applied it", await appears(oldPanel.locator(`#comment-${c1.id}`).getByText(/해결 · 에이전트 · v2/)));
  check("C10. each version has its own list", (await panel.getByRole("button", { name: /^열림/ }).getAttribute("aria-pressed")) === "true" && (await card("발행 중 댓글").count()) === 1);

  // C11. 상한, 저장 실패
  await leaf(P1.id).selectText();
  await pick.click();
  await composer.getByLabel("댓글").fill("가".repeat(2001));
  check("C11. over 2,000 characters cannot be sent", (await composer.getByRole("button", { name: "댓글 달기" }).isDisabled()) && (await appears(composer.getByText("2,001 / 2,000"))));
  await composer.getByLabel("댓글").fill("실패할 댓글");
  const failPost = (r) => (r.request().method() === "POST" ? r.abort() : r.continue());
  await page.route("**/comments", failPost);
  await composer.getByRole("button", { name: "댓글 달기" }).click();
  check("C11. a failed save keeps the input", (await appears(composer.getByText("댓글을 저장하지 못했습니다."))) && (await composer.getByLabel("댓글").inputValue()) === "실패할 댓글");
  await page.unroute("**/comments", failPost);
  await composer.getByRole("button", { name: "취소" }).click();
  check("C11. cancel closes the composer", await gone(composer));

  // C12. 댓글 API 503(적용 전): 글 화면은 그대로
  const notReady = (r) => r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "not_ready", message: "x" } }) });
  await page.route("**/comments", notReady);
  await open();
  check("C12. the post stays readable when comments are not ready", (await appears(main.getByText("댓글을 불러오지 못했습니다.", { exact: false }))) && (await leaf(P1.id).innerText()).includes("첫 문단") && (await appears(main.getByRole("button", { name: "내용 수정" }))));
  await page.unroute("**/comments", notReady);

  // C13. 터치, 좁은 화면
  const phone = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true, storageState: await context.storageState() });
  const touch = await phone.newPage();
  await touch.goto(U(`/write/${post.id}/`));
  await touch.locator(`[data-leaf="${P1.id}"]`).first().selectText();
  const touchPick = touch.getByRole("button", { name: "댓글 달기", exact: true });
  await touchPick.tap();
  const touchComposer = touch.getByRole("region", { name: "새 댓글" });
  await touchComposer.getByLabel("댓글").fill("터치 댓글");
  await touchComposer.getByRole("button", { name: "댓글 달기" }).tap();
  check("C13. touch: tap the button, write, saved", await appears(touch.locator(".comment-card", { hasText: "터치 댓글" })));
  await touch.getByRole("button", { name: /^v1 / }).tap();
  const touchOld = [touch.locator("#version-history .post-body"), touch.getByRole("region", { name: "v1 댓글", exact: true })];
  await touchOld[1].waitFor();
  const [above, below] = await Promise.all(touchOld.map((l) => l.boundingBox()));
  check("C13. narrow screen: v1 comments under the v1 body", below.y >= above.y + above.height, JSON.stringify([above, below]));
  check("C13. narrow screen does not scroll sideways", await touch.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
  await phone.close();

  // C14. 삭제한 글: 읽기만
  await api.send("DELETE", `/research/posts/${post.id}`, { expectedVersion: (await api.get(`/research/posts/${post.id}`)).version });
  await open();
  await card("발행 중 댓글").waitFor();
  await leaf(P1.id).selectText();
  await page.waitForTimeout(400);
  check("C14. deleted post: comments readable, nothing to write with", (await pick.count()) === 0 && (await panel.getByRole("button", { name: /^(답글|해결|수정|삭제)$/ }).count()) === 0);

  // C15. #141 고쳤다가 되돌린 초안을 저장: 버전도 댓글도 그대로, 초안은 남지 않는다. 제목만 바꾸면 새 버전이다
  {
    const note = main.getByText("바뀐 내용이 없어 새 버전을 만들지 않았습니다.");
    const saveButton = main.getByRole("button", { name: "새 버전으로 저장" });
    const now = () => api.get(`/research/posts/${post.id}`);
    const draftNow = async () => (await api.get(`/research/posts/${post.id}/draft`)).draft;
    const title = main.getByLabel("제목", { exact: true });
    post = await save([P3, P1, P2]);
    await open();
    await leaf(P1.id).selectText();
    await pick.click();
    await write(post.id, "남아 있을 댓글");
    const before = await now();
    await main.getByRole("button", { name: "내용 수정" }).click();
    const editable = main.locator(".pb-editor");
    await editable.locator("p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("Z");
    check("C15. setup: the edit is kept as a draft", await until(async () => JSON.stringify((await draftNow())?.content ?? "").includes("Z")));
    await page.keyboard.press("Backspace");
    await saveButton.click();
    check("C15. post: undone edit saved: the known note, the editor stays open", (await appears(note)) && (await until(() => saveButton.isEnabled())) && (await title.inputValue()) === before.latestVersion.title);
    const after = await now();
    check("C15. post: no new version, no draft left", after.latestVersion.id === before.latestVersion.id && after.version === before.version && (await draftNow()) === null, JSON.stringify([before.version, after.version]));
    // 닫힌 초안에 이어 쓰지 않고 새 초안으로 저장된다
    await title.fill("제목만 고침");
    check("C15. post: typing again starts a new draft", await until(async () => (await draftNow())?.title === "제목만 고침"));
    await title.fill(before.latestVersion.title);
    await saveButton.click();
    await until(async () => (await draftNow()) === null);
    await main.getByRole("button", { name: /^편집 닫기/ }).click();
    check("C15. post: closed without a draft, comments still on the version", (await appears(main.getByRole("button", { name: "내용 수정" }))) && (await appears(card("남아 있을 댓글"))) && (await now()).version === before.version);
    await main.getByRole("button", { name: "내용 수정" }).click();
    await title.fill("제목만 고침");
    await saveButton.click();
    await main.getByRole("button", { name: "내용 수정" }).waitFor();
    check("C15. post: a new title alone makes a version", (await now()).latestVersion.number === before.latestVersion.number + 1);
  }
} catch (e) {
  check("scenario finished", false, e.stack ?? String(e));
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/comments-failure.png`, fullPage: true }).catch(() => {});
}

check("no page errors", errors.length === 0, errors.join(" | "));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\nRESULT ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
