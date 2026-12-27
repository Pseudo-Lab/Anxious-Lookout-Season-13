// #137 글 본문 댓글 화면 검증(api-contracts/issue137-post-comments-v1.md). 모의 API(mock-posts.mjs) 뒤의 Next standalone을 실제 브라우저로 본다.
// 위치 판정·소유권·멱등은 실제 서버 테스트가 맡는다. 여기서는 선택 → 저장 → 표시, 키보드·터치, 공개 화면에 새지 않는 것을 본다.
import { chromium, firefox, webkit } from "playwright";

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
// 좁은 화면에서만 나오는 버튼. 작성 창의 저장 버튼과 이름이 같다
const pick = main.locator("[data-version] > button");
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
/** 글꼴을 다 읽어 글자의 자리가 더 바뀌지 않을 때까지 기다린다. */
const settled = (p) => p.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))).then(() => document.fonts.ready).then(() => true));
/**
 * 브라우저가 실제로 고른 글자(selected)나 칠한 글자(painted)를 본문에서 하나씩 세어 저장 형식으로 돌려준다.
 * 화면 코드와 따로 세므로, 저장된 위치·인용과 공백까지 그대로 견줄 수 있다. 페이지 안에서 실행한다.
 * Firefox는 댓글 버튼에서 선택을 여러 조각으로 나눈다. 첫 글자부터 마지막 글자까지 세고, 그 사이에 고르지 않은 글자는 missed로 센다.
 */
const readExact = (kind) => {
  const s = getSelection();
  const ranges = kind === "selected" ? Array.from({ length: s.rangeCount }, (_, i) => s.getRangeAt(i)) : [...(CSS.highlights?.get("comment-target") ?? [])];
  const all = [];
  for (const el of document.querySelector(".post-body").querySelectorAll("[data-leaf]")) {
    let index = 0;
    const add = (node, from, to, text) => {
      const on = ranges.some((r) => r.comparePoint(node, from) === 0 && r.comparePoint(node, to) === 0);
      all.push({ id: el.dataset.leaf, index: index++, node, from, to, text, on });
    };
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.nodeName === "BR") {
        const at = [...n.parentNode.childNodes].indexOf(n);
        add(n.parentNode, at, at + 1, "\n");
      } else if (n.nodeType === 3) {
        let at = 0;
        for (const c of n.data) add(n, at, (at += c.length), c);
      }
    }
  }
  const span = all.slice(Math.max(0, all.findIndex((c) => c.on)), all.findLastIndex((c) => c.on) + 1);
  if (span.length === 0) return null;
  const [first, last] = [span[0], span[span.length - 1]];
  const r = document.createRange();
  r.setStart(last.node, last.from);
  r.setEnd(last.node, last.to);
  const { top, bottom } = r.getBoundingClientRect();
  return {
    start: { blockId: first.id, offset: first.index },
    end: { blockId: last.id, offset: last.index + 1 },
    quote: span.map((c, i) => (i > 0 && c.id !== span[i - 1].id ? "\n" : "") + c.text).join(""),
    text: kind === "selected" ? s.toString() : undefined,
    missed: span.filter((c) => !c.on && c.text !== "\n").length,
    top,
    bottom,
    pieces: ranges.length,
  };
};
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
  check("C1. the text box appears beside the selection, without a button", (await appears(composer)) && (await pick.count()) === 0);
  const c1 = await write(post.id, "이모지 댓글");
  check("C1. saved with code point offsets and the exact quote", c1.anchor.start.offset === 5 && c1.anchor.quote === c1Quote && c1.anchor.end.offset === 5 + [...c1Quote].length, JSON.stringify(c1.anchor));
  const clean = (s) => s.replace(/[|\s]/g, "");
  check("C1. the text is marked", clean(await markText(c1.id)) === clean(c1Quote), await markText(c1.id));
  await open();
  await card("이모지 댓글").waitFor();
  check("C1. same place after reload", clean(await markText(c1.id)) === clean(c1Quote));

  // C2. 여러 블록: 셋째 문단 → 목록 → 코드
  await drag(P3.id, 3, CODE.id, 5);
  const c2 = await write(post.id, "여러 블록 댓글");
  check("C2. quote joins blocks with one line break", c2.anchor.quote === "문단은 나중에 고친다.\n목록 항목\nconst", JSON.stringify(c2.anchor.quote));
  check("C2. every block in the range is marked", (await markText(c2.id)) === "문단은 나중에 고친다.|목록 항목|const", await markText(c2.id));
  await drag(TABLE.rows[0].cells[0].blocks[0].id, 0, TABLE.rows[0].cells[1].blocks[0].id, 3);
  const table = await write(post.id, "표 댓글");
  check("C2. table cells", table.anchor.quote === "왼쪽 칸\n오른쪽", JSON.stringify(table.anchor.quote));
  await leaf(LONG.id).selectText();
  const long = await write(post.id, "긴 원문 댓글");
  check("C2. long quote saved whole", long.anchor.quote === LONG_TEXT);

  // C3. 표시된 글자 안에서 드래그: 기존 댓글이 열리지 않고, 겹친 댓글을 각각 연다
  await page.reload();
  await card("이모지 댓글").waitFor();
  await drag(P1.id, 11, P1.id, 14);
  await page.waitForTimeout(400);
  check("C3. dragging inside a mark does not open the old comment", (await panel.locator("[data-active]").count()) === 0 && (await composer.isVisible()));
  const over = await write(post.id, "겹치는 댓글");
  await body.locator(`mark[data-comments~="${c1.id}"][data-comments~="${over.id}"]`).first().click();
  check("C3. clicking the overlap opens both", (await appears(panel.locator(`#comment-${c1.id}[data-active]`))) && (await appears(panel.locator(`#comment-${over.id}[data-active]`))));
  await body.locator(`mark[data-comments="${c1.id}"]`).first().click();
  check("C3. clicking outside the overlap opens one", await until(async () => (await panel.locator("[data-active]").count()) === 1));

  // C4. 링크 글자의 댓글: 링크는 링크만, 버튼은 댓글만
  await context.route("https://example.com/**", (r) => r.fulfill({ contentType: "text/html", body: "ok" }));
  const linkEnd = P2.runs[0].text.length + 5;
  await drag(P2.id, P2.runs[0].text.length - 4, P2.id, linkEnd);
  const linked = await write(post.id, "링크 댓글");
  await page.reload();
  await card("링크 댓글").waitFor();
  const [popup] = await Promise.all([page.waitForEvent("popup"), leaf(P2.id).locator("a mark").first().click()]);
  await popup.waitForURL("https://example.com/**").catch(() => {});
  check("C4. clicking marked link text follows the link only", popup.url().startsWith("https://example.com/") && (await panel.locator("[data-active]").count()) === 0);
  await popup.close();
  await body.locator(`[data-comment-end~="${linked.id}"]`).press("Enter");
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
  // 답글을 쓰던 입력칸에서 본문으로 초점이 옮겨 가도록 실제로 끈다
  await drag(P3.id, 0, P3.id, P3.runs[0].text.length);
  await composer.getByLabel("댓글").fill("v1에 쓰던 댓글");
  post = await save([para(run("앞에 넣은 문단.")), P1, P2, { ...P3, runs: [run("완전히 다른 내용.")] }], post);
  // 이 응답으로 화면이 v2를 알게 된다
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

  // r1 major: 긴 원문을 마지막 글자까지 볼 수 있다. 넓은 화면은 바로 옆에 원문이 있어 한 줄만 보인다(#148)
  const oneLine = await card("긴 원문 댓글", oldPanel).locator("[data-quote]").evaluate((el) => el.clientHeight < 2 * parseFloat(getComputedStyle(el).lineHeight));
  check("C8. wide screen: the quote is one line with nothing to unfold", oneLine && (await oldPanel.getByRole("button", { name: "펼치기" }).count()) === 0);
  await page.setViewportSize({ width: 800, height: 900 });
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
  await page.setViewportSize({ width: 1280, height: 900 });

  await leaf(LIST.items[0].blocks[0].id, old).selectText();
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
  const publish = main.getByRole("region", { name: "발행" });
  await publish.getByRole("button", { name: "미리보기", exact: true }).click();
  await publish.locator(".post-body").waitFor();
  check("C9. publish preview has no comment traces", (await publish.locator(".post-body").count()) === 1 && (await publish.locator("[data-leaf], mark, .comment-button").count()) === 0);
  await publish.getByRole("button", { name: "발행", exact: true }).click();
  await until(async () => (await api.get(`/research/posts/${post.id}`)).publication);
  await open();
  await leaf(P2.id).selectText();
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
  const phone = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true, storageState: await context.storageState() });
  const touch = await phone.newPage();
  await touch.goto(U(`/write/${post.id}/`));
  await touch.locator(`[data-leaf="${P1.id}"]`).first().selectText();
  const touchPick = touch.locator("[data-version] > button");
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
  check("C14. deleted post: comments readable, nothing to write with", (await pick.count()) === 0 && (await composer.count()) === 0 && (await panel.getByRole("button", { name: /^(답글|해결|수정|삭제)$/ }).count()) === 0);

  // M. #148 본문 옆 댓글: 고르는 대로 마지막 글자 옆에 입력칸, 저장해도 그 자리, 누르면 범위를 칠한다
  {
    const words = (k) => Array.from({ length: 60 }, (_, i) => `${k}번 낱말${i}`).join(" ");
    const [A, B, C, D] = [para(run(words(1))), para(run("색 글자", { marks: [{ color: "#FEF3C7" }] }), run(" 뒤 "), run("코드", { marks: ["code"] }), run(" 끝.")), para(run(words(3))), para(run(words(4)))];
    const WIDE = { id: uuid(), type: "table", rows: [{ id: uuid(), header: false, cells: Array.from({ length: 14 }, (_, i) => ({ id: uuid(), align: "left", blocks: [cellPara(`넓은 칸 ${i}`)] })) }] };
    post = await save([A, B, C, WIDE, D]);
    await open2();
    // D는 두 버전에 모두 있다
    async function open2() {
      await page.goto(U(`/write/${post.id}/`));
      await leaf(D.id).waitFor();
      await main.getByRole("button", { name: /^v1 / }).waitFor();
      await settled(page);
    }
    const near = (a, b, by = 3) => Math.abs(a - b) <= by;
    /** 범위의 마지막 글자가 있는 줄의 위쪽 */
    const lineOf = (id, end) => leaf(id).evaluate((el, end) => {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let left = end - 1;
      for (let n = walk.nextNode(); n; left -= n.length, n = walk.nextNode()) {
        if (left >= n.length) continue;
        const r = document.createRange();
        r.setStart(n, left);
        r.setEnd(n, left + 1);
        return r.getBoundingClientRect().top;
      }
    }, end);
    const topOf = (l) => l.evaluate((el) => el.getBoundingClientRect().top);
    // 저장하면 카드가 보이도록 화면이 조금 움직일 수 있어, 앞뒤를 견줄 때는 문서에서의 위치로 본다
    const pageTop = (l) => l.evaluate((el) => el.getBoundingClientRect().top + scrollY);
    /** 문단마다 줄이 시작하는 글자와 그 글자의 문서 좌표. 버튼은 글자가 없어 들어가지 않는다 */
    const layout = () => body.evaluate((el) => [...el.querySelectorAll("[data-leaf]")].flatMap((l) => {
      const lines = [];
      const walk = document.createTreeWalker(l, NodeFilter.SHOW_TEXT);
      let index = 0;
      let bottom = -Infinity;
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        for (let i = 0; i < n.length; i++, index++) {
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + 1);
          const b = r.getBoundingClientRect();
          // 글꼴이 다른 글자(코드)는 같은 줄에서도 위쪽이 조금 다르다
          if (b.width === 0 || b.top + b.height / 2 < bottom) continue;
          bottom = b.bottom;
          lines.push([index, b.left, b.top + scrollY]);
        }
      }
      return lines;
    }));
    const still = (a, b) => a.length === b.length && a.every(([i, x, y], k) => i === b[k][0] && near(x, b[k][1], 1) && near(y, b[k][2], 1));
    const shifted = (a, b) => JSON.stringify(a.map((l, k) => [l, b[k]]).filter(([l, m]) => !m || !still([l], [m])).slice(0, 5));
    const selected = () => page.evaluate(() => getSelection().toString());
    const painted = () => page.evaluate(() => [...(CSS.highlights.get("comment-target") ?? [])].map((r) => r.toString()).join("|"));
    const clear = async () => {
      await main.locator("h1").click();
      await gone(composer);
    };

    // M1. 자리, 초점, 선택
    const before = await layout();
    await drag(A.id, 0, A.id, 200);
    check("M1. the text box appears without a button", (await appears(composer)) && (await pick.count()) === 0);
    check("M1. it is beside the line of the last character", near(await topOf(composer), await lineOf(A.id, 200)), `${await topOf(composer)} / ${await lineOf(A.id, 200)}`);
    const [bodyBox, newBox] = [await body.boundingBox(), await composer.boundingBox()];
    check("M1. it does not cover the text", newBox.x >= bodyBox.x + bodyBox.width);
    check("M1. it takes neither focus nor selection", (await selected()).length > 100 && !(await composer.evaluate((el) => el.contains(document.activeElement))));
    const was = (await selected()).length;
    await page.keyboard.press("Shift+ArrowRight");
    await page.waitForTimeout(400);
    check("M1. the selection can still be extended, the box stays", (await selected()).length === was + 1 && (await composer.isVisible()));
    check("M1. selecting does not move the text", still(before, await layout()), shifted(before, await layout()));
    const copied = await selected();
    await page.keyboard.press("Control+c");
    await page.keyboard.press("Control+Alt+m");
    await page.keyboard.press("Control+v");
    check("M1. the selection can be copied", await until(async () => (await composer.getByLabel("댓글").inputValue()) === copied), await composer.getByLabel("댓글").inputValue());
    await composer.getByRole("button", { name: "취소" }).click();
    await drag(C.id, 20, C.id, 60);
    check("M1. another selection moves the box there", await until(async () => near(await topOf(composer), await lineOf(C.id, 60))));
    await clear();
    check("M1. an empty box goes away with the selection", (await composer.count()) === 0);

    // M2. 아래에서 위로, 여러 블록, 본문 오른쪽 밖에서 끝난 드래그
    const [from, to] = [await edge(C.id, 40, "end"), await edge(A.id, 30, "start", false)];
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.up();
    check("M2. dragged upwards over blocks: beside the last character", (await appears(composer)) && near(await topOf(composer), await lineOf(C.id, 40)), `${await topOf(composer)} / ${await lineOf(C.id, 40)}`);
    await clear();
    const start = await edge(C.id, 5, "start");
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(bodyBox.x + bodyBox.width + 120, start.y, { steps: 10 });
    await page.mouse.up();
    await appears(composer);
    check("M2. dragging past the right edge selects to the end of the line only", (await selected()).length > 0 && (await selected()).length < words(3).length && near(await topOf(composer), await lineOf(C.id, 5)), await selected());
    await clear();

    // M3. 쓰는 동안: 대상이 칠해지고, 다른 곳을 골라도 남는다
    await drag(A.id, 0, A.id, 60);
    await composer.getByLabel("댓글").click();
    await page.keyboard.type("쓰던 글");
    const target = await painted();
    check("M3. the text being commented on is painted", target.length > 50 && words(1).startsWith(target.slice(0, 20)), target);
    const place = await pageTop(composer);
    await drag(C.id, 0, C.id, 30);
    await page.waitForTimeout(400);
    check("M3. selecting elsewhere keeps the input, its place and its target", (await composer.getByLabel("댓글").inputValue()) === "쓰던 글" && near(await pageTop(composer), place) && (await painted()) === target);
    check("M3. writing does not move the text", still(before, await layout()), shifted(before, await layout()));
    await composer.getByRole("button", { name: "댓글 달기" }).click();
    await card("쓰던 글").waitFor();
    const m1 = (await listed(post.id)).find((c) => c.body === "쓰던 글");
    const cardAt = (c, root = panel) => root.locator(`#comment-${c.id}`);
    check("M3. saved where it was written", near(await pageTop(cardAt(m1)), place), `${await pageTop(cardAt(m1))} / ${place}`);
    check("M3. the first comment does not move the text or its line breaks", still(before, await layout()), shifted(before, await layout()));
    check("M3. nothing stays painted by the box", (await painted()) === "" && (await composer.count()) === 0);

    // M4. 여러 댓글: 자기 줄 옆, 겹치지 않음, 누른 것이 제자리
    const add = (from, to, text) => api.send("POST", `/research/posts/${post.id}/comments`, { versionId: post.latestVersion.id, start: { blockId: from[0].id, offset: from[1] }, end: { blockId: to[0].id, offset: to[1] }, quote: from[2], body: text });
    const slice = (x, a, b) => words(x).slice(a, b);
    const c3 = await add([C, 0, slice(3, 0, 10)], [C, 10], "셋째 문단 첫째");
    const c4 = await add([C, 4, slice(3, 4, 12)], [C, 12], "셋째 문단 둘째");
    const c5 = await add([D, 0, slice(4, 0, 9)], [D, 9], "마지막 문단");
    const c6 = await add([WIDE.rows[0].cells[13].blocks[0], 0, "넓은"], [WIDE.rows[0].cells[13].blocks[0], 2], "표의 끝 칸");
    const c7 = await add([B, 0, "색 글자 뒤 코드"], [B, 9], "색과 코드");
    await open2();
    await cardAt(c7).waitFor();
    check("M4. comments start beside their own last character", near(await topOf(cardAt(m1)), await lineOf(A.id, 60)));
    const boxes = async () => (await panel.locator(".comment-card").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => [r.top, r.bottom]))).sort((a, b) => a[0] - b[0]);
    const apart = async () => (await boxes()).every((b, i, all) => i === 0 || b[0] >= all[i - 1][1]);
    check("M4. they do not overlap", await apart(), JSON.stringify(await boxes()));
    for (const [c, id, end] of [[c4, C.id, 12], [c3, C.id, 10], [c7, B.id, 9], [c5, D.id, 9]]) {
      await cardAt(c).locator("p", { hasText: c.body }).click();
      check(`M4. the clicked comment goes to its own line (${c.body})`, (await until(async () => near(await topOf(cardAt(c)), await lineOf(id, end)))) && (await apart()), `${await topOf(cardAt(c))} / ${await lineOf(id, end)}`);
    }
    check("M4. reading order follows the text", JSON.stringify(await panel.locator(".comment-card").evaluateAll((els) => els.map((e) => e.id.slice(8)))) === JSON.stringify([m1, c7, c3, c4, c6, c5].map((c) => c.id)));
    await cardAt(c6).locator("p", { hasText: c6.body }).click();
    check("M4. clicking a comment on a hidden table cell brings its text into view", await until(() => body.locator(`mark[data-comments~="${c6.id}"]`).evaluate((el) => {
      const [m, box] = [el.getBoundingClientRect(), el.closest(".table-scroll").getBoundingClientRect()];
      return m.left >= box.left - 1 && m.right <= box.right + 1 && m.top >= 0 && m.bottom <= innerHeight;
    })));
    check("M4. a comment in a wide table does not widen the page", await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));

    // M5. 강조: 범위 전체, 대비, 옮겨 가기, 풀기
    const lum = (rgb) => rgb.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const contrast = async (c) => {
      const all = await body.locator(`mark[data-comments~="${c.id}"]`).evaluateAll((els) => els.map((e) => [getComputedStyle(e).color, getComputedStyle(e).backgroundColor].map((v) => {
        const g = document.createElement("canvas").getContext("2d");
        g.fillStyle = v;
        g.fillRect(0, 0, 1, 1);
        return [...g.getImageData(0, 0, 1, 1).data];
      })));
      return all.length === 0 ? 0 : Math.min(...all.map(([fg, bg]) => (bg[3] < 255 ? 0 : ((a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05))(lum(fg.slice(0, 3)), lum(bg.slice(0, 3))))));
    };
    const lit = () => body.locator("mark[data-active]").evaluateAll((els) => [...new Set(els.flatMap((e) => e.dataset.comments.split(" ")))]);
    await cardAt(c7).locator("p", { hasText: "색과 코드" }).click();
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(100);
      const ratio = await contrast(c7);
      check(`M5. the whole range is painted and readable on coloured text and code (${scheme})`, ratio >= 7 && clean(await markText(c7.id)) === clean("색 글자 뒤 코드"), String(ratio));
    }
    await page.emulateMedia({ colorScheme: null });
    await cardAt(m1).locator("p", { hasText: "쓰던 글" }).click();
    check("M5. another comment takes the highlight over", JSON.stringify(await lit()) === JSON.stringify([m1.id]));
    await cardAt(m1).getByRole("button", { name: "답글", exact: true }).click();
    await cardAt(m1).getByRole("textbox", { name: "답글", exact: true }).fill("대댓글");
    check("M5. it stays while replying", (await lit()).includes(m1.id));
    await cardAt(m1).getByRole("button", { name: "답글 달기" }).click();
    check("M5. the reply is under its comment", await appears(cardAt(m1).getByRole("list", { name: "답글" }).getByText("대댓글")));
    check("M5. cards make room for the reply", await until(apart));
    await main.locator("h1").click();
    check("M5. clicking elsewhere removes the highlight", await until(async () => (await lit()).length === 0));
    await open2();
    check("M5. the reply is still there after a reload", await appears(cardAt(m1).getByRole("list", { name: "답글" }).getByText("대댓글")));

    // M6. 해결됨: 자기 글자 옆에 있고, 누르면 범위를 칠한다
    await cardAt(c4).getByRole("button", { name: "해결", exact: true }).click();
    await gone(cardAt(c4));
    await panel.getByRole("button", { name: /^해결됨/ }).click();
    await cardAt(c4).locator("p", { hasText: "셋째 문단 둘째" }).click();
    check("M6. a resolved comment is beside its text and paints it", near(await topOf(cardAt(c4)), await lineOf(C.id, 12)) && (await painted()) === slice(3, 4, 12), await painted());
    await panel.getByRole("button", { name: /^열림/ }).click();

    // M7. 키보드만으로 쓰고 취소. 취소한 선택으로 다시 열리지 않는다
    const w = await edge(D.id, 0, "start");
    await page.mouse.dblclick(w.x + 4, w.y);
    await page.keyboard.press("Control+Alt+m");
    check("M7. the shortcut goes into the box beside the text", await until(() => composer.getByLabel("댓글").evaluate((el) => el === document.activeElement)));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    check("M7. Escape closes an empty box for good", (await composer.count()) === 0);

    // M8. 창이 좁아지고 넓어져도 쓰던 글이 남는다
    await drag(A.id, 0, A.id, 60);
    await composer.getByLabel("댓글").fill("옮겨 갈 글");
    await page.setViewportSize({ width: 800, height: 900 });
    const low = async () => { const b = await composer.boundingBox(); return b && near(b.y + b.height, 900, 2); };
    check("M8. narrow: the box moves to the bottom with its text", (await until(low)) && (await composer.getByLabel("댓글").inputValue()) === "옮겨 갈 글");
    await page.setViewportSize({ width: 1280, height: 900 });
    check("M8. wide again: beside the text with its text", (await until(async () => near(await topOf(composer), await lineOf(A.id, 60)))) && (await composer.getByLabel("댓글").inputValue()) === "옮겨 갈 글");
    await composer.getByRole("button", { name: "취소" }).click();

    // M9. 넓은 터치 화면
    const pad = await browser.newContext({ viewport: { width: 1366, height: 1024 }, hasTouch: true, isMobile: true, storageState: await context.storageState() });
    const tablet = await pad.newPage();
    await tablet.goto(U(`/write/${post.id}/`));
    await tablet.locator(`[data-leaf="${D.id}"]`).first().selectText();
    const padComposer = tablet.getByRole("region", { name: "새 댓글" });
    await padComposer.getByLabel("댓글").tap();
    await tablet.waitForTimeout(400);
    check("M9. wide touch screen: tapping the box keeps it", await padComposer.getByLabel("댓글").evaluate((el) => el === document.activeElement).catch(() => false));
    await padComposer.getByLabel("댓글").fill("태블릿 댓글");
    await padComposer.getByRole("button", { name: "댓글 달기" }).tap();
    check("M9. wide touch screen: saved", await appears(tablet.locator(".comment-card", { hasText: "태블릿 댓글" })));
    // #157 1280px보다 좁은 태블릿: 글이 가운데 있어 옆자리가 없으므로 고른 글자 아래에 버튼이 나오고, 댓글은 본문 아래에 있다
    await tablet.setViewportSize({ width: 1180, height: 820 });
    await tablet.reload();
    const padBody = tablet.locator("[data-version]").first();
    const padCard = tablet.locator(".comment-card", { hasText: "태블릿 댓글" });
    await padCard.waitFor();
    const [padText, padAt] = [await padBody.boundingBox(), await padCard.boundingBox()];
    check("M9. 1180px touch screen: the body is in the middle, comments below it", near(2 * padText.x + padText.width, 1180, 2) && padAt.y >= padText.y + padText.height, JSON.stringify([padText, padAt]));
    await tablet.locator(`[data-leaf="${D.id}"]`).first().selectText();
    await tablet.locator("main [data-version] > button").tap();
    check("M9. 1180px touch screen: the button opens the box", await appears(padComposer));
    await pad.close();

    // M9b. 첫 줄 가까이에 몰린 댓글(답글 포함): 누른 것과 쓰는 것은 언제나 자기 줄에 있고 다른 것이 비킨다
    const E = para(run(words(5)));
    const crowd = await save([E, para(run(words(6)))]);
    const many = [];
    for (const [k, end] of [3, 6, 9, 60].entries()) {
      const quote = words(5).slice(0, end);
      many.push(await api.send("POST", `/research/posts/${crowd.id}/comments`, { versionId: crowd.latestVersion.id, start: { blockId: E.id, offset: 0 }, end: { blockId: E.id, offset: end }, quote, body: `몰린 댓글 ${k}` }));
    }
    for (const c of [many[0], many[1]]) await api.send("POST", `/research/posts/${crowd.id}/comments/${c.id}/replies`, { body: "답글도 있다" });
    const crowded = async (root, where) => {
      for (const c of [...many, ...many.toReversed()]) {
        await cardAt(c, root).locator("p", { hasText: c.body }).click();
        const line = () => leaf(E.id, where).evaluate((el, end) => {
          const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let left = end - 1;
          for (let n = walk.nextNode(); n; left -= n.length, n = walk.nextNode()) {
            if (left >= n.length) continue;
            const r = document.createRange();
            r.setStart(n, left);
            r.setEnd(n, left + 1);
            return r.getBoundingClientRect().top;
          }
        }, c.anchor.end.offset);
        const own = await until(async () => near(await topOf(cardAt(c, root)), await line()));
        const all = (await root.locator(".comment-card").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => [r.top, r.bottom]))).sort((a, b) => a[0] - b[0]);
        check(`M9b. crowded first line: the clicked one is at its line, all visible (${c.body}, ${root === panel ? "current" : "old version"})`, own && all.length === many.length && all.every((b, i) => i === 0 || b[0] >= all[i - 1][1]), `${await topOf(cardAt(c, root))} / ${await line()} ${JSON.stringify(all)}`);
      }
    };
    await page.goto(U(`/write/${crowd.id}/`));
    await cardAt(many[3]).waitFor();
    await crowded(panel, body);
    await drag(E.id, 0, E.id, 12);
    check("M9b. crowded first line: a new box is at its line too", (await appears(composer)) && (await until(async () => near(await topOf(composer), await lineOf(E.id, 12)))), `${await topOf(composer)} / ${await lineOf(E.id, 12)}`);
    await clear();
    await save([para(run("다음 버전."))], crowd);
    await page.goto(U(`/write/${crowd.id}/`));
    await v1Row.click();
    await cardAt(many[3], oldPanel).waitFor();
    await crowded(oldPanel, old);

    // M9c. 댓글이 있는 쪽으로 끌어도 그 줄의 끝까지만 골라지고, 댓글 끝의 버튼을 지나가도 고른 글자가 그대로 강조되고 저장된다.
    // 마우스를 놓은 자리가 글자의 앞인지 뒤인지는 엔진마다 달라, 그때 실제로 고른 글자와 견준다. 가장 자주 할 동작이라 세 엔진에서 본다.
    const LINK = { link: "https://example.com/" };
    const [BR1, BR2] = [para(run("여름 바다와 맑은 하늘\n이번 주말도 산책했다.")), para(run("여름 바다와 맑은 하늘\n이번 주말도 산책했다."))];
    const [LINKED, CODED, EMOJI] = [para(run("앞글 "), run("링크", LINK), run(" 뒤글끝")), para(run("앞글 "), run("코드", { marks: ["code"] }), run(" 뒤글끝")), para(run("앞글 👩‍🚀 뒤글끝"))];
    const [LAST, NEXT] = [para(run("문단 끝에 단 댓글")), para(run("이어지는 다음 문단"))];
    const edges = await save([BR1, BR2, LINKED, CODED, EMOJI, LAST, NEXT]);
    // 댓글의 끝, 곧 버튼이 줄바꿈·링크·코드·이모지의 바로 앞과 뒤, 문단의 끝에 온다
    for (const [b, from, to] of [[BR1, 2, 12], [BR2, 2, 13], [LINKED, 0, 3], [LINKED, 0, 5], [CODED, 0, 3], [CODED, 0, 5], [EMOJI, 0, 3], [EMOJI, 0, 6], [LAST, 0, 10]]) {
      const quote = [...b.runs.map((r) => r.text).join("")].slice(from, to).join("");
      await api.send("POST", `/research/posts/${edges.id}/comments`, { versionId: edges.latestVersion.id, start: { blockId: b.id, offset: from }, end: { blockId: b.id, offset: to }, quote, body: `경계 댓글 ${to}` });
    }
    const both = (name, on, from, to) => [[name, on, from, to], [`${name}, backwards`, on, to, from]];
    const DRAGS = [
      ["after a comment, over a card", post, [C, 14], "card"],
      ["from inside a comment, over a card", post, [C, 7], "card"],
      ["from inside a comment, to the window edge", post, [C, 7], "edge"],
      ...both("over two paragraphs", post, [B, 2], [C, 29]),
      ...both("comment ends before a line break", edges, [BR1, 3], [BR1, 24]),
      ...both("comment ends after a line break", edges, [BR2, 3], [BR2, 24]),
      ...both("comments end around a link", edges, [LINKED, 1], [LINKED, 8]),
      ...both("comments end around code", edges, [CODED, 1], [CODED, 8]),
      ...both("comments end around an emoji", edges, [EMOJI, 1], [EMOJI, 9]),
      ...both("comment ends with its paragraph", edges, [LAST, 3], [NEXT, 3]),
    ];
    const sideDrag = async (p, engine) => {
      const own = p.getByRole("region", { name: "새 댓글" });
      const text = (b) => p.locator(".post-body").first().locator(`[data-leaf="${b.id}"]`);
      /** 글자(코드 포인트, 줄바꿈 포함)마다 화면에서의 위치 */
      const chars = (b) => text(b).evaluate((el) => {
        const out = [];
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          if (n.nodeName === "BR") out.push(n.getBoundingClientRect().toJSON());
          if (n.nodeType !== 3) continue;
          let at = 0;
          for (const c of n.data) {
            const r = document.createRange();
            r.setStart(n, at);
            r.setEnd(n, (at += c.length));
            out.push(r.getBoundingClientRect().toJSON());
          }
        }
        return out;
      });
      const spot = (c) => ({ x: c.left + 1, y: (c.top + c.bottom) / 2 });
      /** 글을 새로 열어 끌고, 실제로 고른 글자와 끌려던 양 끝을 돌려준다 */
      const pull = async (on, from, to) => {
        await p.goto(U(`/write/${on.id}/`));
        await p.locator(".post-body .comment-button").first().waitFor({ state: "attached" });
        await p.locator(".comment-card").first().waitFor();
        await text(from[0]).evaluate((el) => el.scrollIntoView({ block: "center" }));
        await settled(p);
        const line = await chars(from[0]);
        const a = spot(line[from[1]]);
        let b;
        let ends = [from, to];
        if (Array.isArray(to)) {
          b = spot((await chars(to[0]))[to[1]]);
          const order = [B, C, BR1, BR2, LINKED, CODED, EMOJI, LAST, NEXT];
          if (order.indexOf(from[0]) - order.indexOf(to[0]) > 0 || (from[0] === to[0] && from[1] > to[1])) ends = [to, from];
        } else {
          const box = await p.locator(".comment-card").first().boundingBox();
          b = { x: to === "card" ? box.x + box.width / 2 : p.viewportSize().width - 6, y: a.y };
          ends = [from, [from[0], line.findLastIndex((c) => Math.abs(c.top - line[from[1]].top) < 4) + 1]];
        }
        await p.mouse.move(a.x, a.y);
        await p.mouse.down();
        await p.mouse.move(b.x, b.y, { steps: 12 });
        await p.mouse.up();
        return { ends, got: await p.evaluate(readExact, "selected") };
      };
      const same = (x, y) => Boolean(x && y) && ["start", "end"].every((k) => x[k].blockId === y[k].blockId && x[k].offset === y[k].offset) && x.quote === y.quote;
      const asked = (got, ends) => Boolean(got) && [got.start, got.end].every((e, i) => e.blockId === ends[i][0].id && Math.abs(e.offset - ends[i][1]) <= 1);
      for (const [name, on, from, to] of DRAGS) {
        const { ends, got } = await pull(on, from, to);
        check(`M9c. ${name}: selects what was dragged over, nothing left out (${engine})`, asked(got, ends) && got.missed === 0 && got.text.replace(/\s+/g, "") === got.quote.replace(/\s+/g, ""), JSON.stringify([got, ends.map(([b, i]) => [b.id, i])]));
        if (!(await appears(own))) {
          check(`M9c. ${name}: the box appears (${engine})`, false);
          continue;
        }
        const lastTop = async () => (await p.evaluate(readExact, "painted"))?.top;
        check(`M9c. ${name}: the box is at the last line (${engine})`, Boolean(got) && (await until(async () => near(await topOf(own), got.top))), `${await topOf(own)} / ${got?.top}`);
        const body = `끌어서 단 댓글 ${engine}`;
        // Linux의 WebKit은 어느 문서에서도 복사 키가 듣지 않는다
        if (on === edges && from[0] === to[0] && engine !== "webkit") {
          await p.keyboard.press("Control+c");
          await own.getByLabel("댓글").focus();
          await p.keyboard.press("Control+v");
          check(`M9c. ${name}: copying adds no letters or line breaks (${engine})`, Boolean(got) && (await until(async () => (await own.getByLabel("댓글").inputValue()) === got.quote)), JSON.stringify([await own.getByLabel("댓글").inputValue(), got?.quote]));
        }
        await own.getByLabel("댓글").fill(body);
        const painted = await p.evaluate(readExact, "painted");
        check(`M9c. ${name}: still at the last line while writing (${engine})`, await until(async () => near(await topOf(own), await lastTop())), `${await topOf(own)} / ${await lastTop()}`);
        await own.getByRole("button", { name: "댓글 달기" }).click();
        await p.locator(".comment-card", { hasText: body }).waitFor();
        const saved = (await listed(on.id)).find((c) => c.body === body);
        check(`M9c. ${name}: selected = painted = saved, spaces and line breaks included (${engine})`, same(got, painted) && same(got, saved.anchor), JSON.stringify({ selected: got, painted, saved: saved.anchor }));
        await api.send("DELETE", `/research/posts/${on.id}/comments/${saved.id}`, { expectedVersion: saved.version });
      }
      // Firefox에서 Ctrl로 따로 고른 글자는 합치지 않는다
      if (engine === "firefox") {
        const { got } = await pull(edges, [BR1, 0], [BR1, 2]);
        const line = await chars(BR1);
        await p.keyboard.down("Control");
        await p.mouse.move(spot(line[15]).x, spot(line[15]).y);
        await p.mouse.down();
        await p.mouse.move(spot(line[20]).x, spot(line[20]).y, { steps: 5 });
        await p.mouse.up();
        await p.keyboard.up("Control");
        const two = await p.evaluate(readExact, "selected");
        await p.waitForTimeout(400);
        await own.getByLabel("댓글").fill("따로 고른 글자");
        const painted = await p.evaluate(readExact, "painted");
        check("M9c. text selected separately with Ctrl is not joined (firefox)", two?.pieces === 2 && two.missed > 0 && same(got, painted), JSON.stringify({ got, two, painted }));
        await own.getByRole("button", { name: "취소" }).click();
      }
      // 좁은 화면: 버튼도 실제로 고른 마지막 글자 아래에 나온다
      await p.setViewportSize({ width: 800, height: 900 });
      const button = p.locator("main [data-version] > button");
      for (const [name, on, from, to] of DRAGS.filter(([, , , to]) => Array.isArray(to))) {
        const { got } = await pull(on, from, to);
        check(`M9c. narrow screen, ${name}: the button is under the last character (${engine})`, (await appears(button)) && Boolean(got) && near((await button.boundingBox()).y, got.bottom + 8), `${JSON.stringify(await button.boundingBox({ timeout: 1000 }).catch(() => null))} / ${JSON.stringify(got)}`);
      }
      await p.setViewportSize({ width: 1280, height: 900 });
    };
    await open2();
    await sideDrag(page, "chromium");
    for (const [engine, type] of [["firefox", firefox], ["webkit", webkit]]) {
      const another = await type.launch();
      try {
        const p = await (await another.newContext({ viewport: { width: 1280, height: 900 }, storageState: await context.storageState() })).newPage();
        await sideDrag(p, engine);
      } catch (e) {
        check(`M9c. finished (${engine})`, false, e.stack ?? String(e));
      } finally {
        await another.close();
      }
    }

    // M10. 이전 버전: 댓글이 없어도 고르는 대로 옆에서 쓰고, 본문이 움직이지 않는다
    const first = post;
    post = await save([D], post);
    await open2();
    await v1Row.click();
    await old.waitFor();
    await cardAt(c5, oldPanel).waitFor();
    const oldBody = async () => JSON.stringify([await pageTop(old), (await old.boundingBox()).width, (await old.boundingBox()).height]);
    await leaf(A.id, old).selectText();
    await appears(composer);
    const oldAt = await oldBody();
    const oldTop = await pageTop(composer);
    const onFirst = await write(post.id, "v1에 새로", oldPanel);
    check("M10. old version: written beside its text, on that version", onFirst.anchor.versionId === first.latestVersion.id && near(await pageTop(cardAt(onFirst, oldPanel)), oldTop) && (await oldBody()) === oldAt, `${await pageTop(cardAt(onFirst, oldPanel))} / ${oldTop}`);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/comments-margin.png`, fullPage: true }).catch(() => {});
  }

  // C15. #141 고쳤다가 되돌린 초안을 저장: 버전도 댓글도 그대로, 초안은 남지 않는다. 제목만 바꾸면 새 버전이다
  {
    const note = main.getByText("바뀐 내용이 없어 새 버전을 만들지 않았습니다.");
    const saveButton = main.getByRole("button", { name: "임시저장", exact: true });
    const now = () => api.get(`/research/posts/${post.id}`);
    const draftNow = async () => (await api.get(`/research/posts/${post.id}/draft`)).draft;
    const title = main.getByLabel("제목", { exact: true });
    post = await save([P3, P1, P2]);
    await open();
    await leaf(P1.id).selectText();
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
    // 1초 안에 이어 누른 것은 한 번으로 본다(#153)
    await page.waitForTimeout(1100);
    await saveButton.click();
    await until(async () => (await draftNow()) === null);
    await main.getByRole("button", { name: /^편집 닫기/ }).click();
    check("C15. post: closed without a draft, comments still on the version", (await appears(main.getByRole("button", { name: "내용 수정" }))) && (await appears(card("남아 있을 댓글"))) && (await now()).version === before.version);
    await main.getByRole("button", { name: "내용 수정" }).click();
    await title.fill("제목만 고침");
    await saveButton.click();
    await main.getByText(/^저장했습니다 · v\d+$/).waitFor();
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
