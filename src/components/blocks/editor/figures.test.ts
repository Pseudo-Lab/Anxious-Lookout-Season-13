// #144 이미지·영상의 설명 칸이나 이미지·영상이 든 선택에서 블록 종류·목록을 바꿔도 이미지·영상이 사라지지 않는지.
// 화면 없이 편집기만 띄우고, 단축키와 자동 변환은 플러그인에 키·글자를 직접 넘겨 본다.
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { AllSelection, NodeSelection, TextSelection, type Selection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { blockExtensions, touchesFigure } from "./schema";

const text = (t: string) => (t ? { content: [{ type: "text", text: t }] } : {});
const p = (t = "") => ({ type: "paragraph", ...text(t) });
const img = (caption = "") => ({ type: "postImage", attrs: { imageId: "00000000-0000-4000-8000-000000000001", alt: "" }, ...text(caption) });
const video = (caption = "") => ({ type: "embed", attrs: { provider: "youtube", resourceId: "dQw4w9WgXcQ" }, ...text(caption) });
const figures = [img(), img("설명"), video(), video("설명")];

const show = (n: PMNode): string => (n.isText ? n.text! : `${n.type.name}(${n.content.content.map(show).join(" ")})`);
const shown = (e: Editor) => e.state.doc.content.content.map(show).join(" ");

function open(select: (doc: PMNode, at: (type: string) => number) => Selection, ...content: object[]) {
  const e = new Editor({ element: null, extensions: blockExtensions(), content: { type: "doc", content } });
  // 화면이 없으면 플러그인(단축키, 자동 변환)이 붙지 않아 직접 붙인다
  e.view.updateState(e.state.reconfigure({ plugins: e.extensionManager.plugins }));
  const at = (type: string) => {
    let found = -1;
    e.state.doc.descendants((n, pos) => {
      if (found === -1 && n.type.name === type) found = pos;
    });
    return found;
  };
  e.view.dispatch(e.state.tr.setSelection(select(e.state.doc, at)));
  return e;
}
const viewOf = (e: Editor) =>
  ({
    get state() {
      return e.state;
    },
    dispatch: (tr: Transaction) => e.view.dispatch(tr),
    composing: false,
    endOfTextblock: () => true,
  }) as unknown as EditorView;
function press(e: Editor, key: string, keyCode: number, mods: { altKey?: boolean; shiftKey?: boolean; ctrlKey?: boolean } = {}) {
  const event = { key, keyCode, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods } as KeyboardEvent;
  return e.state.plugins.some((plugin) => plugin.props.handleKeyDown?.call(plugin, viewOf(e), event));
}
function type(e: Editor, chars: string) {
  for (const ch of chars) {
    const { from, to } = e.state.selection;
    const insert = () => e.state.tr.insertText(ch);
    if (!e.state.plugins.some((plugin) => plugin.props.handleTextInput?.call(plugin, viewOf(e), from, to, ch, insert))) e.view.dispatch(insert());
  }
}

const alt = { ctrlKey: true, altKey: true };
const shift = { ctrlKey: true, shiftKey: true };
// [이름, 하는 일, 본문 문단 "글"에서의 결과]
const changes: [string, (e: Editor) => unknown, string][] = [
  ["heading menu", (e) => e.commands.setHeading({ level: 2 }), "heading(글)"],
  ["body menu", (e) => e.commands.setParagraph(), "paragraph(글)"],
  ["code menu", (e) => e.commands.setCodeBlock({ language: "plain" }), "codeBlock(글)"],
  ["code button", (e) => e.commands.toggleCodeBlock({ language: "plain" }), "codeBlock(글)"],
  ["bullet button", (e) => e.commands.toggleBulletList(), "bulletList(listItem(paragraph(글)))"],
  ["ordered button", (e) => e.commands.toggleOrderedList(), "orderedList(listItem(paragraph(글)))"],
  ["quote button", (e) => e.commands.toggleBlockquote(), "blockquote(paragraph(글))"],
  ["body shortcut", (e) => press(e, "0", 48, alt), "paragraph(글)"],
  ["heading shortcut", (e) => press(e, "2", 50, alt), "heading(글)"],
  ["code shortcut", (e) => press(e, "c", 67, alt), "codeBlock(글)"],
  ["bullet shortcut", (e) => press(e, "*", 56, shift), "bulletList(listItem(paragraph(글)))"],
  ["ordered shortcut", (e) => press(e, "&", 55, shift), "orderedList(listItem(paragraph(글)))"],
];
const conversions: [string, string][] = [
  ["## ", "heading(글)"],
  ["``` ", "codeBlock(글)"],
  ["~~~ ", "codeBlock(글)"],
  ["---", "horizontalRule() paragraph(글)"],
  ["- ", "bulletList(listItem(paragraph(글)))"],
  ["1. ", "orderedList(listItem(paragraph(글)))"],
  ["> ", "blockquote(paragraph(글))"],
];

describe("changing the block type at an image or a video", () => {
  it.each(changes)("%s leaves it as it is, and still works on body text", (_name, change, onText) => {
    for (const figure of figures) {
      const selections: Parameters<typeof open>[0][] = [
        (doc, at) => TextSelection.create(doc, at(figure.type) + 1),
        (doc, at) => NodeSelection.create(doc, at(figure.type)),
        (doc) => TextSelection.create(doc, 1, doc.content.size - 1),
        (doc) => new AllSelection(doc),
      ];
      for (const select of selections) {
        const e = open(select, p("앞"), figure, p("뒤"));
        const before = shown(e);
        change(e);
        expect(shown(e)).toBe(before);
      }
    }
    const e = open((doc) => TextSelection.create(doc, 1), p("글"), img());
    change(e);
    expect(shown(e)).toBe(`${onText} postImage()`);
  });
  it.each(conversions)("typing %j in a caption stays text, and still converts body text", (typed, onText) => {
    for (const figure of figures) {
      const e = open((doc, at) => TextSelection.create(doc, at(figure.type) + 1), p("앞"), figure, p("뒤"));
      const caption = e.state.doc.child(1).textContent;
      type(e, typed);
      expect(shown(e)).toBe(`paragraph(앞) ${figure.type}(${typed}${caption}) paragraph(뒤)`);
    }
    const e = open((doc) => TextSelection.create(doc, 1), p("글"), img());
    type(e, typed);
    expect(shown(e)).toBe(`${onText} postImage()`);
  });
  it("Enter after ``` in a caption does not make a code block", () => {
    const e = open((doc) => TextSelection.create(doc, 1), img(), p("뒤"));
    type(e, "```");
    press(e, "Enter", 13);
    expect(e.state.doc.firstChild!.type.name).toBe("postImage");
  });
  it("Backspace in the empty caption of the first block keeps the image", () => {
    const e = open((doc) => TextSelection.create(doc, 1), img(), p("뒤"));
    press(e, "Backspace", 8);
    expect(shown(e)).toBe("postImage() paragraph(뒤)");
  });
  it("text formatting still works in a caption", () => {
    const e = open((doc) => TextSelection.create(doc, 1, 3), img("설명"));
    expect(e.commands.toggleBold()).toBe(true);
    expect(e.state.doc.rangeHasMark(1, 3, e.schema.marks.bold)).toBe(true);
    const typed = open((doc) => TextSelection.create(doc, 1), img());
    type(typed, "**굵게**");
    expect(shown(typed)).toBe("postImage(굵게)");
    expect(typed.state.doc.rangeHasMark(1, 3, typed.schema.marks.bold)).toBe(true);
  });
  it("text next to an image is not counted as the image", () => {
    const e = open((doc) => TextSelection.create(doc, 1, 2), p("앞"), img(), p("뒤"));
    expect(touchesFigure(e.state.doc, e.state.selection)).toBe(false);
  });
});
