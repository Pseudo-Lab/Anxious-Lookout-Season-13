// #142 이미지를 연속으로·한꺼번에 올려도 앞 이미지·영상과 설명이 남고 올린 순서대로 놓이는지. 화면 없이 편집기만 띄워 본다.
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { blockExtensions } from "./schema";
import { ImageUploads, insertUpload, pendingUploads, startUploads, uploadPlace } from "./uploads";

const imageId = (n: string) => `00000000-0000-4000-8000-00000000000${n}`;
const text = (t: string) => (t ? { content: [{ type: "text", text: t }] } : {});
const p = (t = "") => ({ type: "paragraph", ...text(t) });
const img = (n: string, caption = "") => ({ type: "postImage", attrs: { imageId: imageId(n), alt: "" }, ...text(caption) });
const video = (caption = "") => ({ type: "embed", attrs: { provider: "youtube", resourceId: "dQw4w9WgXcQ" }, ...text(caption) });
const columns = (...blocks: object[]) => ({ type: "columns", content: [{ type: "column", content: blocks }, { type: "column", content: [p("옆")] }] });

const show = (n: PMNode): string => {
  if (n.isText) return n.text ?? "";
  const name = n.type.name === "paragraph" ? "p" : n.type.name === "postImage" ? `img${n.attrs.imageId.slice(-1)}` : n.type.name;
  return `${name}(${n.content.content.map(show).join(" ")})`;
};
const shown = (e: Editor) => e.state.doc.content.content.map(show).join(" ");

function open(...content: object[]) {
  const e = new Editor({ element: null, extensions: [...blockExtensions(), ImageUploads], content: { type: "doc", content } });
  // 화면이 없으면 플러그인(업로드 자리, 블록 id)이 붙지 않아 직접 붙인다
  e.view.updateState(e.state.reconfigure({ plugins: e.extensionManager.plugins }));
  return e;
}
/** 처음 나오는 그 종류 블록의 안쪽 offset에 커서를 두거나(숫자), 블록 자체를 선택한다. */
function select(e: Editor, type: string, at: number | "node") {
  let pos = -1;
  e.state.doc.descendants((n, here) => {
    if (pos === -1 && n.type.name === type) pos = here;
  });
  e.view.dispatch(e.state.tr.setSelection(at === "node" ? NodeSelection.create(e.state.doc, pos) : TextSelection.create(e.state.doc, pos + 1 + at)));
}
const start = (e: Editor, ...ns: string[]) => startUploads(e.view, ns, uploadPlace(e.state));
const finish = (e: Editor, n: string) => insertUpload(e, n, { imageId: imageId(n), alt: "" });
function upload(e: Editor, ...ns: string[]) {
  start(e, ...ns);
  for (const n of ns) expect(finish(e, n)).toBe(true);
}

describe("uploading images one after another", () => {
  it("keeps every image in order without moving the cursor", () => {
    const e = open(p("앞"), p("뒤"));
    select(e, "paragraph", 1);
    for (const n of ["1", "2", "3"]) upload(e, n);
    expect(shown(e)).toBe("p(앞) img1() img2() img3() p(뒤)");
  });
  it("keeps the same image twice", () => {
    const e = open(p());
    for (const id of ["a", "b"]) {
      start(e, id);
      insertUpload(e, id, { imageId: imageId("1"), alt: "" });
    }
    expect(shown(e)).toBe("img1() img1()");
  });
  it("keeps several images uploaded at once, also from an empty or split paragraph", () => {
    for (const [content, at, want] of [
      ["", 0, "img1() img2() img3()"],
      ["앞뒤", 1, "p(앞) img1() img2() img3() p(뒤)"],
      ["앞", 1, "p(앞) img1() img2() img3()"],
    ] as const) {
      const e = open(p(content));
      select(e, "paragraph", at);
      upload(e, "1", "2", "3");
      expect(shown(e)).toBe(want);
      expect(pendingUploads(e.state)).toBe(0);
    }
  });
  it("keeps the order of picking when uploads overlap and end in another order", () => {
    for (const content of ["", "글"]) {
      const e = open(p(content));
      select(e, "paragraph", content.length);
      start(e, "1", "2");
      start(e, "3");
      for (const n of ["3", "1", "2"]) expect(finish(e, n)).toBe(true);
      expect(shown(e)).toBe(`${content ? "p(글) " : ""}img1() img2() img3()`);
    }
  });
  it("puts the next image last, whichever of the earlier ones ended first", () => {
    for (const content of ["", "글"])
      for (const ends of [["1", "2", "3"], ["1", "3", "2"], ["2", "1", "3"], ["2", "3", "1"], ["3", "1", "2"], ["3", "2", "1"]]) {
        const e = open(p(content), p("뒤"));
        select(e, "paragraph", content.length);
        start(e, "1", "2");
        start(e, "3");
        for (const n of ends) expect(finish(e, n)).toBe(true);
        upload(e, "4");
        upload(e, "5");
        expect(shown(e)).toBe(`${content ? "p(글) " : ""}img1() img2() img3() img4() img5() p(뒤)`);
      }
  });
  it("puts an image added between two endings last too", () => {
    const e = open(p("글"));
    select(e, "paragraph", 1);
    start(e, "1");
    start(e, "2");
    finish(e, "2");
    start(e, "3");
    finish(e, "1");
    finish(e, "3");
    upload(e, "4");
    expect(shown(e)).toBe("p(글) img1() img2() img3() img4()");
  });
  it("stays inside a column", () => {
    const e = open(columns(p("단")));
    select(e, "paragraph", 1);
    upload(e, "1");
    upload(e, "2");
    expect(shown(e)).toBe("columns(column(p(단) img1() img2()) column(p(옆)))");
  });
  it("reports a place that was deleted meanwhile", () => {
    const e = open(p("지울 글"));
    select(e, "paragraph", 4);
    start(e, "1");
    e.view.dispatch(e.state.tr.delete(1, 5));
    expect(finish(e, "1")).toBe(false);
  });
  it("keeps the place when only the block before it changes its settings", () => {
    const e = open(img("a"), p("뒤"));
    select(e, "postImage", 0);
    start(e, "1");
    e.view.dispatch(e.state.tr.setNodeMarkup(0, undefined, { ...e.state.doc.firstChild!.attrs, alt: "새 설명" }));
    expect(finish(e, "1")).toBe(true);
    expect(shown(e)).toBe("imga() img1() p(뒤)");
  });
});

describe("the cursor while images upload", () => {
  const type = (e: Editor, t: string) => e.view.dispatch(e.state.tr.insertText(t));
  const caret = (e: Editor, pos: number) => e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos)));

  it("stays where the user moved it, before and between endings", () => {
    const e = open(p("하나"), p("둘"));
    select(e, "paragraph", 2);
    start(e, "1", "2");
    finish(e, "1");
    caret(e, e.state.doc.content.size - 1);
    type(e, "3");
    finish(e, "2");
    type(e, "4");
    expect(shown(e)).toBe("p(하나) img1() img2() p(둘34)");
  });
  it("stays in the caption being written", () => {
    const e = open(p("글"));
    select(e, "paragraph", 1);
    start(e, "1", "2");
    finish(e, "1");
    type(e, "설");
    finish(e, "2");
    type(e, "명");
    expect(shown(e)).toBe("p(글) img1(설명) img2()");
  });
  it("stays in the paragraph the upload started from", () => {
    for (const [content, at, want] of [["", 0, "img1() img2() p(가나)"], ["앞뒤", 1, "p(앞) img1() img2() p(가나뒤)"], ["앞", 1, "p(앞) img1() img2() p(가나)"]] as const) {
      const e = open(p(content));
      select(e, "paragraph", at);
      start(e, "1", "2");
      type(e, "가");
      finish(e, "2");
      finish(e, "1");
      type(e, "나");
      expect(shown(e)).toBe(want);
    }
  });
  it("stays at the very place of the image when the user came back to it", () => {
    for (const [content, want] of [["앞", "p(앞글) img1() img2() p(뒤)"], ["", "img1() img2() p(글) p(뒤)"]]) {
      const e = open(p(content), p("뒤"));
      select(e, "paragraph", content.length);
      const back = e.state.selection.from;
      start(e, "1", "2");
      caret(e, e.state.doc.content.size - 1);
      caret(e, back);
      finish(e, "1");
      finish(e, "2");
      type(e, "글");
      expect(shown(e)).toBe(want);
    }
  });
  it("does not stretch a selection over the new image", () => {
    const e = open(p("앞뒤"));
    select(e, "paragraph", 1);
    start(e, "1");
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 1, 2)));
    finish(e, "1");
    type(e, "새");
    expect(shown(e)).toBe("p(새) img1() p(뒤)");
  });
  it("goes to an image dropped elsewhere, not back to an earlier one", () => {
    const e = open(p("하나"), p("둘"));
    select(e, "paragraph", 2);
    start(e, "1");
    startUploads(e.view, ["2"], e.state.doc.content.size - 1);
    finish(e, "2");
    finish(e, "1");
    upload(e, "3");
    expect(shown(e)).toBe("p(하나) img1() p(둘) img2() img3()");
  });
});

describe("adding a block at an image or a video", () => {
  const figures = [img("a"), img("a", "설명"), video(), video("설명")];
  const added: [string, (e: Editor) => void, string][] = [
    ["image", (e) => upload(e, "1"), "img1()"],
    ["video", (e) => e.commands.insertYouTube("aaaaaaaaaaa"), "embed()"],
    ["divider", (e) => e.commands.setHorizontalRule(), "horizontalRule()"],
    ["columns", (e) => e.commands.insertColumns([1, 1]), "columns(column(p()) column(p()))"],
  ];
  it.each(added)("%s goes right after it, caption kept", (_name, add, want) => {
    for (const figure of figures)
      for (const at of ["node", 0, 1] as const) {
        if (at === 1 && !("content" in figure)) continue;
        const e = open(p("앞"), figure, p("뒤"));
        const before = shown(e);
        select(e, figure.type, at);
        add(e);
        expect(shown(e)).toBe(before.replace(" p(뒤)", ` ${want} p(뒤)`));
      }
  });
  it("leaves a line to write on after a divider at the end", () => {
    const e = open(img("a"));
    select(e, "postImage", 0);
    e.commands.setHorizontalRule();
    expect(shown(e)).toBe("imga() horizontalRule() p()");
    expect(e.state.selection.$from.parent.type.name).toBe("paragraph");
  });
});
