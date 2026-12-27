import { Extension, InputRule, Node, commands as coreCommands, mergeAttributes, type Extensions } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import Heading from "@tiptap/extension-heading";
import Blockquote from "@tiptap/extension-blockquote";
import Bold from "@tiptap/extension-bold";
import Italic from "@tiptap/extension-italic";
import Underline from "@tiptap/extension-underline";
import Strike from "@tiptap/extension-strike";
import Code from "@tiptap/extension-code";
import CodeBlock from "@tiptap/extension-code-block";
import HorizontalRule from "@tiptap/extension-horizontal-rule";
import HardBreak from "@tiptap/extension-hard-break";
import Link from "@tiptap/extension-link";
import { BulletList, ListItem, ListKeymap, OrderedList } from "@tiptap/extension-list";
import { Dropcursor, Gapcursor, Placeholder, UndoRedo } from "@tiptap/extensions";
import { TextStyle } from "@tiptap/extension-text-style";
import TextAlign from "@tiptap/extension-text-align";
import { Table, TableCell, TableHeader, TableRow, createTable } from "@tiptap/extension-table";
import { TableMap, addColumn, isInTable, removeColumn, selectedRect } from "@tiptap/pm/tables";
import UniqueID from "@tiptap/extension-unique-id";
import { uuidV4 } from "@/lib/research/idempotency";
import { CODE_LANGUAGES, COLUMN_WEIGHT, FONT_SIZES, IMAGE_WIDTH, LIMITS, YOUTUBE_ID, ptToPx, type Align } from "@/lib/blocks/types";
import { isAllowedLink } from "@/lib/blocks/document";
import { CELL_BG_CLASS, CELL_TEXT_COLOR_CLASS, cellBackgroundStyleText, cellTextColorStyleText, textColorStyleText, TEXT_COLOR_CLASS } from "@/lib/blocks/userColor";
import { ownImageUrl } from "@/lib/posts/api";

// #32 편집기 스키마. 저장 계약(post-blocks v1)이 허용하는 구조만 편집기 안에서도 만들 수 있게 노드 content 식으로 제한한다.
// - group "flow": columns 안에 둘 수 있는 블록(columns·table 제외). "block"은 문서 최상위.
// - 계약 밖 구조(표 병합·열 너비·중간 header 행·목록 4단 이상)는 문서 검사(contractGuard)에서 트랜잭션을 거절한다.
// - 외부 HTML을 붙여 넣어도 여기 정의된 parse 규칙에 맞는 것만 남는다(iframe·외부 img·style 문자열은 들어오지 않는다).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALIGNS: Align[] = ["left", "center", "right"];
const LIST_TYPES = new Set(["bulletList", "orderedList"]);
const CELL_TYPES = new Set(["tableCell", "tableHeader"]);

/** 계약 색상(#RRGGBB 대문자). 붙여 넣은 rgb()도 같은 값이면 받아들이고 나머지 CSS 값은 버린다. */
export function normalizeHex(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v.toUpperCase();
  const m = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(v);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return `#${parts.map((n) => n.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export { isAllowedLink };

/** watch?v=, youtu.be/, shorts/, embed/ 주소나 ID 자체에서 11자 영상 ID만 꺼낸다. 시작 시각 등 나머지는 버린다(v1 미지원). */
export function youtubeIdFrom(input: string): string | null {
  const s = input.trim();
  if (YOUTUBE_ID.test(s)) return s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.replace(/^(www|m)\./, "");
  let id: string | null = null;
  if (host === "youtu.be") id = u.pathname.split("/")[1] ?? null;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else {
      const m = /^\/(shorts|embed|live)\/([^/]+)/.exec(u.pathname);
      id = m ? m[2] : null;
    }
  }
  return id && YOUTUBE_ID.test(id) ? id : null;
}

const alignAttr = (fallback: Align) => ({
  default: fallback,
  parseHTML: (el: HTMLElement) => {
    const v = el.getAttribute("data-align");
    return ALIGNS.includes(v as Align) ? v : fallback;
  },
  renderHTML: (attrs: Record<string, unknown>) => ({ "data-align": attrs.align }),
});

const intAttr = (name: string, allowed: readonly number[], fallback: number) => ({
  default: fallback,
  parseHTML: (el: HTMLElement) => {
    const v = Number(el.getAttribute(`data-${name}`));
    return allowed.includes(v) ? v : fallback;
  },
  renderHTML: (attrs: Record<string, unknown>) => ({ [`data-${name}`]: attrs[name] }),
});

// ---- 텍스트 색(textStyle.color)과 글자 크기(textStyle.fontSize, #36 pt). 계약 hex·허용 pt만 저장한다. ----
// 글자 크기는 이 편집기가 쓴 HTML(data-font-size)에서만 읽는다. 다른 곳에서 붙여 넣은 글자 크기는 가져오지 않는다.
const isFontSize = (v: unknown): v is number => (FONT_SIZES as readonly number[]).includes(v as number);
const TextColor = Extension.create({
  name: "textColor",
  addGlobalAttributes() {
    return [
      {
        types: ["textStyle"],
        attributes: {
          color: {
            default: null,
            parseHTML: (el) => normalizeHex(el.style.color),
            // #38 D-38-1: 공개 renderer와 같은 클래스·값(다크 모드 밝기 보정은 CSS가 고른다)
            renderHTML: (attrs) => (attrs.color ? { class: TEXT_COLOR_CLASS, style: textColorStyleText(attrs.color) } : {}),
          },
          fontSize: {
            default: null,
            parseHTML: (el) => {
              const v = Number(el.getAttribute("data-font-size"));
              return isFontSize(v) ? v : null;
            },
            renderHTML: (attrs) => (isFontSize(attrs.fontSize) ? { "data-font-size": attrs.fontSize, style: `font-size: ${ptToPx(attrs.fontSize)}px` } : {}),
          },
        },
      },
    ];
  },
  addCommands() {
    return {
      setTextColor:
        (color: string) =>
        ({ chain }) => {
          const hex = normalizeHex(color);
          return hex ? chain().setMark("textStyle", { color: hex }).run() : false;
        },
      unsetTextColor:
        () =>
        ({ chain }) =>
          chain().setMark("textStyle", { color: null }).removeEmptyTextStyle().run(),
      setTextSize:
        (pt: number) =>
        ({ chain }) =>
          isFontSize(pt) && chain().setMark("textStyle", { fontSize: pt }).run(),
      unsetTextSize:
        () =>
        ({ chain }) =>
          chain().setMark("textStyle", { fontSize: null }).removeEmptyTextStyle().run(),
    };
  },
});

// ---- 문단 안 줄바꿈(run.text의 LF). 줄바꿈 노드에 지금 위치의 marks를 그대로 싣는다. ----
// adapter는 줄바꿈을 그 노드의 marks를 가진 "\n" run으로 옮기므로(앞 run에 붙이지 않는다), 굵은 글자 안에서 넣은 줄바꿈은
// 굵은 run 안에 남고, 서식 없는 줄바꿈은 서식 없이 남는다. 이미지·영상 설명 안에서도 줄바꿈을 넣을 수 있다(계약 caption LF).
const PostHardBreak = HardBreak.extend({
  addCommands() {
    return {
      setHardBreak:
        () =>
        ({ state, tr, dispatch, commands }) => {
          const { selection, storedMarks, schema } = state;
          if (selection.$from.parent.type.spec.code) return commands.exitCode();
          // 링크는 줄바꿈으로 이어지지 않는다(inclusive=false와 같게)
          const marks = (storedMarks ?? selection.$from.marks()).filter((m) => m.type.name !== "link");
          if (dispatch) {
            tr.replaceSelectionWith(schema.nodes.hardBreak.create(null, null, marks), false);
            tr.setStoredMarks(marks);
            tr.scrollIntoView();
          }
          return true;
        },
    };
  },
});

// ---- #142 설명 칸이 있는 블록(이미지·영상). 빈 설명 칸은 편집기가 빈 문단처럼 다뤄, 거기에 블록을 넣으면 그림이 통째로 바뀐다.
// 설명 칸에 있거나 그 블록을 선택했으면 바로 뒤에 넣는다. ----
const FIGURES = ["postImage", "embed"];
/** 설명 칸 안의 위치면 그 블록 바로 뒤, 아니면 null. */
export const afterCaption = ($pos: ResolvedPos) => (FIGURES.includes($pos.parent.type.name) ? $pos.after() : null);
export const afterFigure = (sel: Selection) =>
  sel instanceof NodeSelection && FIGURES.includes(sel.node.type.name) ? sel.to : afterCaption(sel.$from);

// #144 설명 칸은 글줄이라 블록 종류를 바꾸는 명령이 이미지·영상을 제목·목록 등으로 바꿔 버린다.
/** 선택한 범위(커서면 그 자리)에 이미지·영상이나 그 설명 칸이 있는지. 있으면 블록 종류와 목록을 바꾸지 않는다. */
export function touchesFigure(doc: PMNode, sel: Selection): boolean {
  let found = false;
  for (const { $from, $to } of sel.ranges)
    doc.nodesBetween($from.pos, $to.pos, (node) => {
      found ||= FIGURES.includes(node.type.name);
      return !found;
    });
  return found;
}
/** 메뉴·단축키·Backspace가 모두 거치는 기본 명령을 막는다. 우선순위가 가장 낮아 Tiptap의 같은 이름 명령을 덮는다. */
const KeepFigures = Extension.create({
  name: "keepFigures",
  priority: 1,
  addCommands: () => ({
    setNode: (...args) => (props) => !touchesFigure(props.tr.doc, props.tr.selection) && coreCommands.setNode(...args)(props),
    clearNodes: () => (props) => !touchesFigure(props.tr.doc, props.tr.selection) && coreCommands.clearNodes()(props),
    toggleList: (...args) => (props) => !touchesFigure(props.tr.doc, props.tr.selection) && coreCommands.toggleList(...args)(props),
  }),
});
/** 블록 자동 변환("## ", "```", "---")은 설명 칸에서 하지 않고 친 글자를 그대로 둔다. */
const notInCaption = (rules: InputRule[] = []) =>
  rules.map(
    ({ find, handler, undoable }) =>
      new InputRule({ find, undoable, handler: (props) => (afterCaption(props.state.doc.resolve(props.range.from)) === null ? handler(props) : null) })
  );

const PostHorizontalRule = HorizontalRule.extend({
  group: "block flow",
  addInputRules() {
    return notInCaption(this.parent?.());
  },
  addCommands() {
    const parent = this.parent?.();
    return {
      setHorizontalRule: () => (props) => {
        const { state, tr, dispatch } = props;
        const at = afterFigure(state.selection);
        if (at === null) return parent?.setHorizontalRule?.()(props) ?? false;
        if (dispatch) {
          tr.insert(at, state.schema.nodes.horizontalRule.create());
          // 맨 끝이면 이어 쓸 문단을 둔다(기본 동작과 같게)
          if (!tr.doc.resolve(at + 1).nodeAfter) tr.insert(at + 1, state.schema.nodes.paragraph.create());
          tr.setSelection(Selection.near(tr.doc.resolve(at + 1))).scrollIntoView();
        }
        return true;
      },
    };
  },
});

// ---- 단 배치(columns > column). 2~3단, width는 1~4 가중치. ----
const Columns = Node.create({
  name: "columns",
  group: "block",
  content: "column{2,3}",
  isolating: true,
  defining: true,
  parseHTML: () => [{ tag: 'div[data-type="columns"]' }],
  renderHTML: ({ HTMLAttributes }) => ["div", mergeAttributes(HTMLAttributes, { "data-type": "columns", class: "pb-columns" }), 0],
  addCommands() {
    return {
      insertColumns:
        (widths: number[]) =>
        ({ state, tr, dispatch }) => {
          const { schema } = state;
          const node = schema.nodes.columns.create(
            null,
            widths.map((width) => schema.nodes.column.create({ width }, schema.nodes.paragraph.create()))
          );
          if (dispatch) {
            const after = afterFigure(state.selection);
            if (after === null) tr.replaceSelectionWith(node);
            else tr.insert(after, node);
            // 넣은 뒤 커서를 첫 단의 문단으로 옮긴다(columns·column·paragraph 여는 위치 다음)
            let at = -1;
            tr.doc.descendants((n, pos) => {
              if (at !== -1) return false;
              if (n === node) at = pos;
              return at === -1;
            });
            if (at !== -1) tr.setSelection(TextSelection.create(tr.doc, at + 3));
            tr.scrollIntoView();
          }
          return true;
        },
      setColumnWidths:
        (widths: number[]) =>
        ({ state, tr, dispatch }) => {
          const { $from } = state.selection;
          for (let d = $from.depth; d > 0; d--) {
            const node = $from.node(d);
            if (node.type.name !== "columns") continue;
            if (node.childCount !== widths.length) return false;
            if (dispatch) {
              const start = $from.before(d) + 1;
              let pos = start;
              node.forEach((col, _o, i) => {
                tr.setNodeMarkup(pos, undefined, { ...col.attrs, width: widths[i] });
                pos += col.nodeSize;
              });
            }
            return true;
          }
          return false;
        },
    };
  },
});

const Column = Node.create({
  name: "column",
  content: "flow+",
  isolating: true,
  addAttributes: () => ({ width: intAttr("width", [1, 2, 3, 4], 1) }),
  parseHTML: () => [{ tag: 'div[data-type="column"]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    "div",
    // width는 1~4 정수만 parse되므로 style 값은 숫자다
    mergeAttributes(HTMLAttributes, { "data-type": "column", class: "pb-column", style: `flex-grow: ${node.attrs.width}` }),
    0,
  ],
});

// ---- 자체 업로드 이미지. URL이 아니라 imageId만 저장한다. caption은 링크 없는 runs. ----
export const PostImage = Node.create({
  name: "postImage",
  group: "block flow",
  content: "inline*",
  marks: "bold italic underline strike code textStyle",
  isolating: true,
  draggable: true,
  addAttributes: () => ({
    imageId: {
      default: null,
      parseHTML: (el) => {
        const v = el.getAttribute("data-image-id");
        return v && UUID.test(v) ? v.toLowerCase() : null;
      },
      renderHTML: (attrs) => ({ "data-image-id": attrs.imageId }),
    },
    alt: {
      default: "",
      parseHTML: (el) => (el.getAttribute("data-alt") ?? "").replace(/[\r\n]+/g, " "),
      renderHTML: (attrs) => ({ "data-alt": attrs.alt }),
    },
    widthPercent: {
      default: 100,
      parseHTML: (el: HTMLElement) => {
        const v = Number(el.getAttribute("data-width-percent"));
        return Number.isInteger(v) && v >= IMAGE_WIDTH.min && v <= IMAGE_WIDTH.max ? v : 100;
      },
      renderHTML: (attrs: Record<string, unknown>) => ({ "data-width-percent": attrs.widthPercent }),
    },
    align: alignAttr("center"),
  }),
  parseHTML: () => [{ tag: 'figure[data-type="post-image"]', getAttrs: (el) => (UUID.test(el.getAttribute("data-image-id") ?? "") ? null : false), contentElement: "figcaption" }],
  renderHTML: ({ node, HTMLAttributes }) => [
    "figure",
    mergeAttributes(HTMLAttributes, { "data-type": "post-image" }),
    ["img", { src: ownImageUrl(node.attrs.imageId), alt: node.attrs.alt }],
    ["figcaption", 0],
  ],
  addCommands() {
    return {
      insertPostImage:
        (attrs: { imageId: string; alt: string }, at: number, moveCursor = true) =>
        ({ commands }) =>
          commands.insertContentAt(at, { type: "postImage", attrs: { ...attrs, widthPercent: 100, align: "center" } }, { updateSelection: moveCursor }),
    };
  },
});

// ---- 승인 provider(v1 YouTube)의 영상. 저장은 provider+resourceId만, 편집기·공개 모두 활성화 전 외부 요청 없음. ----
export const Embed = Node.create({
  name: "embed",
  group: "block flow",
  content: "inline*",
  marks: "bold italic underline strike code textStyle",
  isolating: true,
  draggable: true,
  addAttributes: () => ({
    provider: { default: "youtube", parseHTML: () => "youtube", renderHTML: () => ({ "data-provider": "youtube" }) },
    resourceId: {
      default: null,
      parseHTML: (el) => {
        const v = el.getAttribute("data-resource-id");
        return v && YOUTUBE_ID.test(v) ? v : null;
      },
      renderHTML: (attrs) => ({ "data-resource-id": attrs.resourceId }),
    },
  }),
  parseHTML: () => [{ tag: 'figure[data-type="embed"]', getAttrs: (el) => (YOUTUBE_ID.test(el.getAttribute("data-resource-id") ?? "") ? null : false), contentElement: "figcaption" }],
  // 정적 HTML(복사 등)에는 iframe 없이 텍스트 카드만 둔다
  renderHTML: ({ node, HTMLAttributes }) => [
    "figure",
    mergeAttributes(HTMLAttributes, { "data-type": "embed" }),
    ["div", { class: "pb-embed-card" }, `YouTube 동영상 (${node.attrs.resourceId})`],
    ["figcaption", 0],
  ],
  addCommands() {
    return {
      insertYouTube:
        (resourceId: string) =>
        ({ state, commands }) => {
          if (!YOUTUBE_ID.test(resourceId)) return false;
          const node = { type: "embed", attrs: { provider: "youtube", resourceId } };
          const after = afterFigure(state.selection);
          return after === null ? commands.insertContent(node) : commands.insertContentAt(after, node);
        },
    };
  },
});

// ---- 표 셀: paragraph만, 정렬·단색 배경은 셀 속성. 병합·열 너비는 쓰지 않는다. ----
const cellAttrs = {
  align: alignAttr("left"),
  background: {
    default: null,
    parseHTML: (el: HTMLElement) => normalizeHex(el.getAttribute("data-background")),
    renderHTML: (attrs: Record<string, unknown>) =>
      attrs.background
        ? { "data-background": attrs.background, class: CELL_BG_CLASS, style: cellBackgroundStyleText(attrs.background as string) }
        : {},
  },
};
// 칸 내용은 발행된 글(BlockRenderer)과 같은 .cell로 감싼다. 칸 폭의 상한·하한이 여기에 걸린다(#155)
const PostTableCell = TableCell.extend({
  content: "paragraph+",
  renderHTML({ HTMLAttributes }) {
    return ["td", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), ["div", { class: "cell" }, 0]];
  },
  addAttributes() {
    return { ...this.parent?.(), ...cellAttrs };
  },
});
const PostTableHeader = TableHeader.extend({
  content: "paragraph+",
  renderHTML({ HTMLAttributes }) {
    return ["th", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), ["div", { class: "cell" }, 0]];
  },
  addAttributes() {
    return { ...this.parent?.(), ...cellAttrs };
  },
});

// ---- 표: 열 폭은 표 속성 columnWidths(열별 정수 가중치, #36). 생략(null)이면 균등. 셀 colwidth(픽셀)는 쓰지 않는다. ----
const isWeights = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length > 0 && v.length <= LIMITS.tableCols && v.every((w) => Number.isInteger(w) && w >= COLUMN_WEIGHT.min && w <= COLUMN_WEIGHT.max);
// #36 B2: 표는 커서가 있는 최상위 블록 바로 뒤에 넣는다(빈 문단이면 그 자리를 바꾼다). 커서는 첫 칸으로 간다.
// 기본 insertTable(replaceSelectionWith)은 글줄 처음에서는 앞에, 글줄 중간에서는 문단을 둘로 나눠 넣는다.
// 표는 문서 바로 아래에만 올 수 있으므로(단·표 안 금지) 그 안에서는 넣지 않는다.
/** 지금 표의 열 폭 가중치(없으면 균등 100). */
const weightsOf = (table: PMNode) => (isWeights(table.attrs.columnWidths) && table.attrs.columnWidths.length === tableColumnCount(table) ? [...table.attrs.columnWidths] : Array.from({ length: tableColumnCount(table) }, () => 100));
/** 모두 같으면 생략(null, 계약 정규화와 같다). */
const weightsAttr = (w: number[]) => (w.every((x) => x === w[0]) ? null : w.map((x) => Math.min(COLUMN_WEIGHT.max, Math.max(COLUMN_WEIGHT.min, Math.round(x)))));
/**
 * 넓게·좁게(리뷰 round4 M3): 정규화된 작은 가중치([1,2,2])는 ×1.25·×0.8을 반올림하면 그대로라 바뀌지 않는다.
 * 비율을 그대로 둔 채 공통 배수로 키운 뒤(가장 작은 값 100 근처, 가장 큰 값 1000 이하) 조절한다.
 * 계약 상한(1..1000) 때문에 더 넓히거나 좁힐 수 없을 때만 그대로다.
 */
export function resizedWeights(w: number[], index: number, dir: 1 | -1): number[] {
  const { min: lo, max: hi } = COLUMN_WEIGHT;
  const k = Math.max(1, Math.min(Math.ceil(100 / Math.min(...w)), Math.floor(hi / Math.max(...w))));
  const out = w.map((x) => x * k);
  // 반올림으로 그대로가 되면(작은 값·비대칭 가중치, 리뷰 round5 M3) 방향대로 1만큼은 바꾼다
  const step = (x: number, f: number, d: 1 | -1) => {
    const y = Math.round(x * f);
    return Math.min(hi, Math.max(lo, y === x ? x + d : y));
  };
  const own = step(out[index], dir === 1 ? 1.25 : 0.8, dir);
  if (own !== out[index]) {
    out[index] = own;
    return out;
  }
  // 이 열이 경계(1 또는 1000)라면 다른 열을 반대로 조절해 비율을 바꾼다. 모두 경계일 때만 그대로다.
  return out.map((x, j) => (j === index ? x : step(x, dir === 1 ? 0.8 : 1.25, dir === 1 ? -1 : 1)));
}

/** 화면 폭(px) → 가중치(합 1000 근처의 정수, 1..1000). 서버가 GCD로 정규화한다. */
export const weightsFromPixels = (px: number[]) => {
  const total = px.reduce((a, b) => a + b, 0) || 1;
  return px.map((p) => Math.min(COLUMN_WEIGHT.max, Math.max(COLUMN_WEIGHT.min, Math.round((p / total) * 1000))));
};

/** 열 폭을 정하지 않은 표가 지금 화면에 그려진 폭(가중치). 거의 같으면 균등 100. 폭을 정한 표거나 표 밖이면 undefined. */
export function drawnWeights(view: EditorView): number[] | undefined {
  if (!isInTable(view.state)) return undefined;
  const { table, tableStart } = selectedRect(view.state);
  if (isWeights(table.attrs.columnWidths)) return undefined;
  const row = (view.nodeDOM(tableStart - 1) as HTMLElement | null)?.querySelector("tr");
  if (!row) return undefined;
  const w = weightsFromPixels(Array.from(row.cells, (c) => c.getBoundingClientRect().width));
  return Math.max(...w) - Math.min(...w) <= 2 ? w.map(() => 100) : w;
}

/** 열 폭을 정하면 표는 본문 폭에 맞춰진다. 그때의 열 폭(px): 넘친 표는 비율대로 줄이고, 아니면 그대로다. 끌기의 기준이다(#155). */
export function fittedWidths(px: number[], frame: number): number[] {
  const total = px.reduce((a, b) => a + b, 0);
  return total > frame + 1 ? px.map((w) => (w * frame) / total) : px;
}

/**
 * index 열의 오른쪽 경계를 dx만큼 끌었을 때의 열 폭. 오른쪽 열과 폭을 나눠 가진다. 바뀌지 않으면 null.
 * 좁아지는 열은 최소 폭(24px 또는 표 폭의 3%)에서 멈춘다. 이미 그보다 좁은 열은 더 좁아지지 않는다.
 */
export function draggedWidths(base: number[], index: number, dx: number): number[] | null {
  const min = Math.max(24, base.reduce((a, b) => a + b, 0) * 0.03);
  const [own, next] = [base[index], base[index + 1]];
  const pair = own + next;
  if (pair < min * 2) return null;
  // 줄일 수 있는 만큼으로 dx를 제한한다. 폭끼리 빼서 비교하면 소수 오차로 움직이지 않은 것도 바뀐 것이 된다
  const width = own + Math.min(Math.max(0, next - min), Math.max(-Math.max(0, own - min), dx));
  return width === own ? null : base.map((w, j) => (j === index ? width : j === index + 1 ? pair - width : w));
}

/**
 * 사람이 정한 폭이 모두 같아진 경우. 같은 가중치는 저장되지 않아(계약) 내용에 맞춘 배치로 돌아가 버리므로, 그 열만 0.2% 다르게 둔다(#155).
 */
export const chosenWeights = (w: number[], index: number, dir: 1 | -1) => (w.every((x) => x === w[0]) ? w.map((_, j) => (j === index ? 500 + dir : 500)) : w);

// #36 F6 표 열 폭: 표 테두리를 끌거나(ColumnResize) 표 도구의 넓게·좁게·자동으로 바꾼다. 열을 넣고 빼면 가중치도 같이 고친다.
// 편집기와 공개 renderer 모두 가중치가 있는 표만 고정 배치(colgroup %)로 그린다. 없으면 내용에 맞추고 넘치면 표 안에서 가로로 스크롤한다.
// 같은 CSS(.table-scroll)를 쓰도록 바깥 상자도 renderer와 같게 둔다(#155).
const PostTable = Table.extend({
  renderHTML({ node, HTMLAttributes }) {
    const n = tableColumnCount(node);
    const w = node.attrs.columnWidths;
    const weighted = isWeights(w) && w.length === n;
    const sum = weighted ? w.reduce((a: number, b: number) => a + b, 0) : 0;
    const cols = Array.from({ length: n }, (_, i) => ["col", weighted ? { style: `width: ${(100 * w[i]) / sum}%` } : {}]);
    const table = ["table", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, weighted ? { class: "pb-weighted" } : {}), ["colgroup", {}, ...cols], ["tbody", 0]] as const;
    return ["div", { class: "scroll-frame" }, ["div", { class: "table-scroll" }, table]];
  },
  addCommands() {
    return {
      ...this.parent?.(),
      // 커서가 있는 열 오른쪽에 열을 넣고, 새 열은 그 열과 같은 가중치로 둔다
      addColumnAfterKeepWidths:
        () =>
        ({ state, tr, dispatch }) => {
          if (!isInTable(state)) return false;
          const rect = selectedRect(state);
          if (tableColumnCount(rect.table) >= LIMITS.tableCols) return false;
          if (dispatch) {
            const w = weightsOf(rect.table);
            addColumn(tr, rect, rect.right);
            w.splice(rect.right, 0, w[rect.right - 1]);
            const pos = rect.tableStart - 1;
            tr.setNodeMarkup(pos, undefined, { ...tr.doc.nodeAt(pos)!.attrs, columnWidths: weightsAttr(w) });
          }
          return true;
        },
      // 커서(선택)가 있는 열을 빼고 그 가중치도 뺀다. 모든 열이면 표를 지운다.
      deleteColumnKeepWidths:
        () =>
        ({ state, tr, dispatch, commands }) => {
          if (!isInTable(state)) return false;
          const rect = selectedRect(state);
          if (rect.left === 0 && rect.right === rect.map.width) return commands.deleteTable();
          if (dispatch) {
            const w = weightsOf(rect.table);
            for (let i = rect.right - 1; i >= rect.left; i--) {
              removeColumn(tr, rect, i);
              rect.table = tr.doc.nodeAt(rect.tableStart - 1)!;
              rect.map = TableMap.get(rect.table);
            }
            w.splice(rect.left, rect.right - rect.left);
            const pos = rect.tableStart - 1;
            tr.setNodeMarkup(pos, undefined, { ...tr.doc.nodeAt(pos)!.attrs, columnWidths: weightsAttr(w) });
          }
          return true;
        },
      // 커서가 있는 열을 넓게(1.25배)·좁게(0.8배). 다른 열은 그대로다(비율이 바뀐다).
      // drawn: 열 폭을 정하지 않은 표의 지금 폭(drawnWeights). 균등에서 시작하면 넓게를 눌러도 좁아질 수 있다(#155)
      resizeColumn:
        (dir: 1 | -1, drawn?: number[]) =>
        ({ state, tr, dispatch }) => {
          if (!isInTable(state)) return false;
          const rect = selectedRect(state);
          const w = chosenWeights(resizedWeights(drawn ?? weightsOf(rect.table), rect.left, dir), rect.left, dir);
          if (dispatch) tr.setNodeMarkup(rect.tableStart - 1, undefined, { ...rect.table.attrs, columnWidths: weightsAttr(w) });
          return true;
        },
      evenColumns:
        () =>
        ({ state, tr, dispatch }) => {
          if (!isInTable(state)) return false;
          const rect = selectedRect(state);
          if (dispatch) tr.setNodeMarkup(rect.tableStart - 1, undefined, { ...rect.table.attrs, columnWidths: null });
          return true;
        },
      insertTableAfterBlock:
        ({ rows = 3, cols = 3, withHeaderRow = true } = {}) =>
        ({ state, tr, dispatch }) => {
          const { selection } = state;
          const { $from } = selection;
          for (let d = $from.depth; d > 0; d--) if (["table", "columns"].includes($from.node(d).type.name)) return false;
          const table = createTable(state.schema, rows, cols, withHeaderRow);
          // gapcursor·블록 선택(이미지 등)은 그 뒤, 글줄은 그 최상위 블록 뒤, 빈 문단은 그 자리
          const block = $from.depth > 0 ? $from.node(1) : null;
          const replace = !!block && block.type.name === "paragraph" && block.content.size === 0;
          const at = !block ? selection.to : replace ? $from.before(1) : $from.after(1);
          if (dispatch) {
            if (replace) tr.replaceWith(at, at + block.nodeSize, table);
            else tr.insert(at, table);
            tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1))).scrollIntoView();
          }
          return true;
        },
    };
  },
  addAttributes() {
    return {
      ...this.parent?.(),
      columnWidths: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          try {
            const v: unknown = JSON.parse(el.getAttribute("data-column-widths") ?? "null");
            return isWeights(v) ? v : null;
          } catch {
            return null;
          }
        },
        renderHTML: (attrs: Record<string, unknown>) => (isWeights(attrs.columnWidths) ? { "data-column-widths": JSON.stringify(attrs.columnWidths) } : {}),
      },
    };
  },
});

/**
 * #36 F6 표 테두리 끌기: 칸 오른쪽 가장자리(마지막 열 제외)를 끌면 그 열과 오른쪽 열의 폭을 나눠 바꾼다(표 전체 폭은 그대로).
 * 끄는 동안은 편집 DOM 밖의 안내선만 움직이고, 놓을 때 한 번 가중치(columnWidths)로 저장한다. 손가락 기기는 표 도구의 넓게·좁게를 쓴다.
 */
const EDGE_PX = 6;
function edgeCell(view: EditorView, e: MouseEvent) {
  const cell = (e.target as HTMLElement | null)?.closest?.("td, th") as HTMLTableCellElement | null;
  if (!cell || !view.dom.contains(cell) || !cell.nextElementSibling) return null;
  const r = cell.getBoundingClientRect();
  return r.right - e.clientX <= EDGE_PX && r.right - e.clientX >= -2 ? cell : null;
}
const ColumnResize = Extension.create({
  name: "columnResize",
  addProseMirrorPlugins() {
    let dragging = false;
    return [
      new Plugin({
        key: new PluginKey("pb-column-resize"),
        props: {
          handleDOMEvents: {
            mousemove(view, e) {
              if (!view.editable || dragging) return false;
              // ProseMirror가 관리하는 view.dom이 아니라 그 바깥 감싸개에 표시한다(편집 DOM을 바꾸지 않는다)
              view.dom.parentElement?.classList.toggle("pb-col-resize", !!edgeCell(view, e));
              return false;
            },
            mouseleave(view) {
              if (!dragging) view.dom.parentElement?.classList.remove("pb-col-resize");
              return false;
            },
            mousedown(view, e) {
              if (!view.editable || e.button !== 0) return false;
              const cell = edgeCell(view, e);
              const table = cell?.closest("table");
              if (!cell || !table) return false;
              // 표 위치는 시작할 때 정해 둔다(끄는 동안 편집 DOM은 건드리지 않는다: ProseMirror가 바뀐 DOM을 다시 그린다)
              const $pos = view.state.doc.resolve(view.posAtDOM(cell, 0));
              let tablePos = -1;
              for (let d = $pos.depth; d > 0; d--) if ($pos.node(d).type.name === "table") tablePos = $pos.before(d);
              if (tablePos < 0) return false;
              e.preventDefault();
              dragging = true;
              const i = cell.cellIndex;
              const first = table.rows[0].cells[0].getBoundingClientRect();
              const box = table.getBoundingClientRect();
              const frame = (table.parentElement ?? table).getBoundingClientRect();
              const base = fittedWidths(Array.from(table.rows[0].cells, (c) => c.getBoundingClientRect().width), frame.width);
              // 놓은 뒤 표가 놓일 왼쪽 끝. 넘쳐서 옆으로 스크롤한 표도 본문 폭에 맞춰지면 처음 자리로 온다
              const left = frame.left + first.left - box.left;
              const edges = base.map((_, j) => left + base.slice(0, j + 1).reduce((x, y) => x + y, 0));
              const x0 = e.clientX;
              // 끄는 동안은 편집 DOM 밖의 안내선만 움직인다. 안내선은 놓았을 때 실제 경계가 될 자리에 있다(#155)
              const overlay = (testId: string, style: Partial<CSSStyleDeclaration>) => {
                const el = document.createElement("div");
                el.setAttribute("data-testid", testId);
                Object.assign(el.style, { position: "fixed", top: `${box.top}px`, height: `${box.height}px`, zIndex: "40", pointerEvents: "none", ...style });
                document.body.appendChild(el);
                return el;
              };
              // 넘친 표는 놓으면 본문 폭으로 줄어든다. 줄어든 표의 테두리와 나머지 열 경계를 흐린 바탕 위에 미리 보인다
              const preview =
                box.width > frame.width + 1
                  ? [
                      overlay("column-resize-fit", { left: `${frame.left}px`, width: `${frame.width}px`, background: "color-mix(in srgb, var(--card-bg) 75%, transparent)", outline: "1px solid var(--muted)" }),
                      ...edges.slice(0, -1).flatMap((x, j) => (j === i ? [] : [overlay("column-resize-edge", { left: `${x - 0.5}px`, width: "1px", background: "var(--muted)" })])),
                    ]
                  : [];
              const guide = overlay("column-resize-guide", { left: `${edges[i] - 1}px`, width: "2px", background: "var(--accent)" });
              let cur: number[] | null = null;
              const move = (ev: MouseEvent) => {
                cur = draggedWidths(base, i, ev.clientX - x0);
                guide.style.left = `${edges[i] + (cur ? cur[i] - base[i] : 0) - 1}px`;
              };
              const up = () => {
                window.removeEventListener("mousemove", move);
                window.removeEventListener("mouseup", up);
                for (const el of [guide, ...preview]) el.remove();
                dragging = false;
                view.dom.parentElement?.classList.remove("pb-col-resize");
                const node = view.state.doc.nodeAt(tablePos);
                if (!cur || node?.type.name !== "table") return;
                // 앞의 입력과 묶이지 않게 따로 되돌린다
                view.dispatch(closeHistory(view.state.tr).setNodeMarkup(tablePos, undefined, { ...node.attrs, columnWidths: weightsAttr(chosenWeights(weightsFromPixels(cur), i, 1)) }));
              };
              window.addEventListener("mousemove", move);
              window.addEventListener("mouseup", up);
              return true;
            },
          },
        },
      }),
    ];
  },
});

/**
 * #38 D-38-1(리뷰 slice3 round1): 배경 칸 안 글자색은 다크 모드에서 그 칸의 실제 배경 위 AA 값으로 그린다.
 * mark는 자기가 놓인 칸을 모르므로, 배경 칸 안의 색 글자에 장식(--pb-cell-cd, 코드 안이면 --pb-cell-kd)을 붙인다. 문서·저장 값은 바꾸지 않는다.
 */
const CellTextColors = Extension.create({
  name: "cellTextColors",
  addProseMirrorPlugins() {
    const build = (doc: PMNode) => {
      const decos: Decoration[] = [];
      doc.descendants((node, pos) => {
        if (!CELL_TYPES.has(node.type.name)) return true;
        const bg = node.attrs.background as string | null;
        if (bg)
          node.descendants((child, rel) => {
            const color = child.isText ? (child.marks.find((m) => m.type.name === "textStyle")?.attrs.color as string | null | undefined) : null;
            if (color) {
              const from = pos + 1 + rel;
              decos.push(Decoration.inline(from, from + child.nodeSize, { class: CELL_TEXT_COLOR_CLASS, style: cellTextColorStyleText(color, bg) }));
            }
          });
        return false;
      });
      return DecorationSet.create(doc, decos);
    };
    return [
      new Plugin<DecorationSet>({
        key: new PluginKey("pb-cell-text-colors"),
        state: {
          init: (_, state) => build(state.doc),
          apply: (tr, old) => (tr.docChanged ? build(tr.doc) : old),
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
    ];
  },
});

/** 표의 열 수(첫 행 셀 수). */
export const tableColumnCount = (table: PMNode) => (table.childCount ? table.child(0).childCount : 0);

/** 목록 중첩 깊이(최상위 목록 = 1). */
export function maxListDepth(node: PMNode, depth = 0): number {
  let max = depth;
  node.forEach((child) => {
    const d = LIST_TYPES.has(child.type.name) ? depth + 1 : depth;
    max = Math.max(max, maxListDepth(child, d));
  });
  return max;
}

/** 계약에 없는 표 구조: 병합 셀, 열 너비, 첫 행이 아닌 header 행, 한 행 안 header/일반 셀 혼합, 직사각형이 아닌 표. */
export function tableViolation(table: PMNode): string | null {
  let cols = -1;
  let problem: string | null = null;
  table.forEach((row, _o, r) => {
    if (problem) return;
    let headers = 0;
    row.forEach((cell) => {
      if (cell.attrs.colspan !== 1 || cell.attrs.rowspan !== 1) problem = "merged";
      if (cell.attrs.colwidth) problem = problem ?? "colwidth";
      if (cell.type.name === "tableHeader") headers++;
    });
    if (headers !== 0 && headers !== row.childCount) problem = problem ?? "mixed-header";
    if (headers !== 0 && r !== 0) problem = problem ?? "header-row";
    if (cols !== -1 && row.childCount !== cols) problem = problem ?? "ragged";
    cols = row.childCount;
  });
  if (!problem && (table.childCount > LIMITS.tableRows || cols > LIMITS.tableCols)) problem = "size";
  return problem;
}

export const guardKey = new PluginKey("pb-contract-guard");

// 계약 밖 구조를 만드는 트랜잭션은 적용하지 않는다(조용히 고치지 않는다). 거절 사유는 onReject로 알린다.
const ContractGuard = Extension.create<{ onReject: (reason: string) => void }>({
  name: "contractGuard",
  addOptions: () => ({ onReject: () => {} }),
  addProseMirrorPlugins() {
    const { onReject } = this.options;
    return [
      new Plugin({
        key: guardKey,
        filterTransaction: (tr) => {
          if (!tr.docChanged) return true;
          let reason: string | null = null;
          if (maxListDepth(tr.doc) > LIMITS.listDepth) reason = "list-depth";
          tr.doc.descendants((node) => {
            if (reason) return false;
            if (node.type.name === "table") {
              reason = tableViolation(node);
              return false;
            }
            return true;
          });
          if (reason) onReject(reason);
          return reason === null;
        },
        // 표 칸 안 문단 정렬은 계약에 없다(cell.align만 쓴다). 붙여넣기·단축키로 생긴 문단 정렬은 기본값으로 되돌린다.
        appendTransaction: (trs, _old, state) => {
          if (!trs.some((t) => t.docChanged)) return null;
          const tr = state.tr;
          state.doc.descendants((node, pos, parent) => {
            if (node.type.name === "paragraph" && parent && CELL_TYPES.has(parent.type.name) && node.attrs.textAlign !== "left") {
              tr.setNodeMarkup(pos, undefined, { ...node.attrs, textAlign: "left" });
            }
            // 열 폭 가중치가 열 수와 맞지 않게 된 표(열을 넣고 뺀 명령이 가중치를 고치지 않은 경우)는 균등으로 되돌린다.
            // 열 추가·삭제 도구는 가중치를 같이 고치므로, 이것은 다른 경로(붙여넣기 등)의 안전장치다.
            if (node.type.name === "table" && node.attrs.columnWidths && node.attrs.columnWidths.length !== tableColumnCount(node)) {
              tr.setNodeMarkup(pos, undefined, { ...node.attrs, columnWidths: null });
            }
            return node.type.name !== "paragraph";
          });
          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
});

// 목록 Tab 들여쓰기·블록 이동 등 직접 넣는 키는 한글 조합 중에는 처리하지 않는다(IME가 Enter/Tab을 소비하게 둔다).
const ImeSafeKeys = Extension.create({
  name: "imeSafeKeys",
  priority: 1000,
  addKeyboardShortcuts() {
    const composing = () => this.editor.view.composing;
    return {
      "Mod-Alt-ArrowUp": () => !composing() && this.editor.commands.moveBlock(-1),
      "Mod-Alt-ArrowDown": () => !composing() && this.editor.commands.moveBlock(1),
    };
  },
});

// #36 B1: 목록 Backspace. ListKeymap은 목록 바로 뒤 문단을 마지막 항목 안으로 옮기는데, 이 계약의 항목은
// "문단 하나 + 하위 목록"이라 두 번째 문단이 들어갈 수 없어 새 빈 항목(표식)으로 감싸져 남았다.
// - 항목 첫 글자에서: 항목을 한 단계 해제한다(맨 위 단계면 문단으로).
// - 목록 바로 뒤 문단의 첫 글자에서: 목록의 마지막 글줄(가장 깊은 마지막 항목)에 합친다. 빈 문단이면 지우기만 한다.
//   그 뒤에 같은 종류 목록이 이어지면(가운데 항목을 해제했던 경우) 두 목록을 다시 하나로 잇는다.
// 표 칸·단·인용 안 목록도 같은 부모 안에서 똑같이 동작한다. 한글 조합 중에는 처리하지 않는다.
const ListBackspace = Extension.create({
  name: "listBackspace",
  priority: 1000,
  addKeyboardShortcuts() {
    const run = () => {
      const editor = this.editor;
      if (editor.view.composing) return false;
      if (editor.commands.undoInputRule()) return true;
      const { state } = editor;
      const { selection } = state;
      if (!selection.empty || !(selection instanceof TextSelection)) return false;
      const { $from } = selection;
      if ($from.parentOffset !== 0 || $from.parent.type.name !== "paragraph" || $from.depth < 1) return false;
      const holder = $from.node($from.depth - 1);
      if (holder.type.name === "listItem") {
        if ($from.index($from.depth - 1) !== 0) return false;
        return editor.commands.liftListItem("listItem");
      }
      const index = $from.index($from.depth - 1);
      const prev = index > 0 ? holder.child(index - 1) : null;
      if (!prev || !LIST_TYPES.has(prev.type.name)) return false;
      // 앞 목록의 마지막 글줄 끝 위치
      const paraStart = $from.before();
      const listStart = paraStart - prev.nodeSize;
      let end = -1;
      prev.descendants((node, pos) => {
        if (node.isTextblock) end = listStart + 1 + pos + 1 + node.content.size;
      });
      if (end < 0) return false;
      const para = $from.parent;
      const tr = state.tr.delete(paraStart, paraStart + para.nodeSize);
      // 가운데 항목을 해제했다가 합친 경우처럼 같은 종류 목록이 다시 맞닿으면 하나로 잇는다(앞 목록 안 위치는 그대로다)
      const next = index + 1 < holder.childCount ? holder.child(index + 1) : null;
      if (next && next.type === prev.type) tr.join(paraStart);
      if (para.content.size) tr.insert(end, para.content);
      tr.setSelection(TextSelection.create(tr.doc, end)).scrollIntoView();
      editor.view.dispatch(tr);
      return true;
    };
    return { Backspace: run, "Mod-Backspace": run };
  },
});

// 블록 이동: 커서가 있는 가장 가까운 "이동 단위"(목록 항목, 또는 문서·단·인용 안의 블록)를 같은 부모 안에서 한 칸 옮긴다.
// 모바일·키보드 사용자를 위한 이동 수단이다(드래그 핸들은 터치에서 불안정하다).
const MoveBlock = Extension.create({
  name: "moveBlock",
  addCommands() {
    return {
      moveBlock:
        (dir: -1 | 1) =>
        ({ state, tr, dispatch }) => {
          const { $from } = state.selection;
          const containers = new Set(["doc", "column", "blockquote", "bulletList", "orderedList"]);
          for (let d = $from.depth; d > 0; d--) {
            const parent = $from.node(d - 1);
            if (!containers.has(parent.type.name)) continue;
            const index = $from.index(d - 1);
            const target = index + dir;
            if (target < 0 || target >= parent.childCount) return false;
            if (dispatch) {
              const node = $from.node(d);
              const from = $from.before(d);
              const other = parent.child(target);
              const offset = $from.pos - from;
              tr.delete(from, from + node.nodeSize);
              // 아래로: 지운 뒤 다음 형제 뒤에 넣는다. 위로: 이전 형제 앞에 넣는다.
              const at = dir === 1 ? from + other.nodeSize : from - other.nodeSize;
              tr.insert(at, node);
              tr.setSelection(textSelectionNear(tr, at + offset));
              tr.scrollIntoView();
            }
            return true;
          }
          return false;
        },
      // #36 F4: pos에서 시작하는 블록(이미지·영상 등)을 같은 부모(문서·단·인용·목록) 안에서 한 칸 옮기고 그 블록을 선택한다.
      // 블록을 선택한 상태(NodeSelection)에서는 moveBlock이 이동 단위를 찾지 못하므로 블록 화면의 위/아래 버튼이 이것을 쓴다.
      moveBlockAt:
        (pos: number, dir: -1 | 1) =>
        ({ state, tr, dispatch }) => {
          const $pos = state.doc.resolve(pos);
          const parent = $pos.parent;
          const node = state.doc.nodeAt(pos);
          if (!node || !["doc", "column", "blockquote", "bulletList", "orderedList"].includes(parent.type.name)) return false;
          const target = $pos.index() + dir;
          if (target < 0 || target >= parent.childCount) return false;
          if (dispatch) {
            const other = parent.child(target);
            tr.delete(pos, pos + node.nodeSize);
            const at = dir === 1 ? pos + other.nodeSize : pos - other.nodeSize;
            tr.insert(at, node);
            tr.setSelection(NodeSelection.create(tr.doc, at));
            tr.scrollIntoView();
          }
          return true;
        },
    };
  },
});

function textSelectionNear(tr: Transaction, pos: number) {
  return TextSelection.near(tr.doc.resolve(Math.min(pos, tr.doc.content.size)));
}

const ID_TYPES = [
  "paragraph", "heading", "blockquote", "bulletList", "orderedList", "listItem", "horizontalRule", "codeBlock",
  "postImage", "embed", "table", "tableRow", "tableCell", "tableHeader", "columns", "column",
];

export interface SchemaOptions {
  placeholder?: string;
  onReject?: (reason: string) => void;
}

export function blockExtensions({ placeholder = "", onReject }: SchemaOptions = {}): Extensions {
  return [
    Document,
    Paragraph.extend({ group: "block flow" }),
    Text,
    Heading.extend({
      group: "block flow",
      addInputRules() {
        return notInCaption(this.parent?.());
      },
    }).configure({ levels: [1, 2, 3, 4, 5, 6] }),
    Blockquote.extend({ group: "block flow", content: "(paragraph | bulletList | orderedList)+" }),
    BulletList.extend({ group: "block flow list" }),
    OrderedList.extend({ group: "block flow list" }),
    ListItem.extend({ content: "paragraph (bulletList | orderedList)?" }),
    ListKeymap,
    ListBackspace,
    CodeBlock.extend({
      group: "block flow",
      addInputRules() {
        return notInCaption(this.parent?.());
      },
      addAttributes() {
        return {
          language: {
            default: "plain",
            // 목록 밖 language는 plain으로 둔다(붙여 넣은 HTML 등). 저장 계약도 enum만 받는다.
            parseHTML: (el: HTMLElement) => {
              const cls = [...(el.firstElementChild?.classList ?? [])].find((c) => c.startsWith("language-"));
              const lang = cls?.slice("language-".length);
              return (CODE_LANGUAGES as readonly string[]).includes(lang ?? "") ? lang : "plain";
            },
            renderHTML: (attrs: Record<string, unknown>) => ({ "data-language": attrs.language }),
          },
        };
      },
    }).configure({ defaultLanguage: "plain", enableTabIndentation: true, tabSize: 2 }),
    PostHorizontalRule,
    PostHardBreak,
    Bold,
    Italic,
    Underline,
    Strike,
    // 계약은 code와 다른 mark·color·link의 공존을 허용한다(Tiptap 기본은 code가 다른 mark를 모두 배제).
    // spanning: false — 서식이 다른 코드가 이어지면 공개 renderer처럼 따로 감싼다. 하나로 합치면 좌우 여백이 빠져 줄바꿈이 달라진다(#155)
    Code.extend({ excludes: "", spanning: false }),
    // 공개 renderer처럼 글자색·크기를 코드 안쪽에 둔다(기본은 바깥쪽). 바깥에 두면 크기를 정한 코드가 더 작게 그려져 줄바꿈이 달라진다(#155)
    TextStyle.extend({ priority: 99 }),
    TextColor,
    // #80 F3: 타이핑한 주소는 공백·Enter에서 링크가 된다. Tiptap은 입력한 글자 그대로(link.value)를 isAllowedUri로 검사하므로
    // http(s)://·mailto: 를 직접 쓴 주소만 링크가 되고, "example.com"·"main.py"처럼 scheme 없는 글자와 자격증명 주소는 그대로 남는다.
    // 코드 mark·코드 블록·이미지/영상 설명(link 불허 노드) 안에서는 링크를 만들지 않는다.
    Link.extend({ inclusive: false }).configure({
      autolink: true,
      linkOnPaste: true,
      openOnClick: false,
      protocols: [],
      isAllowedUri: (url) => isAllowedLink(url),
      HTMLAttributes: { rel: "noopener noreferrer nofollow ugc", target: null },
    }),
    TextAlign.configure({ types: ["heading", "paragraph"], alignments: ALIGNS, defaultAlignment: "left" }),
    // View: null — 크기 조절을 끈 표에 Tiptap이 쓰는 TableView(셀 colwidth로 colgroup을 만든다) 대신 renderHTML(가중치 colgroup)을 쓴다
    PostTable.configure({ resizable: false, allowTableNodeSelection: false, View: null }),
    ColumnResize,
    CellTextColors,
    TableRow,
    PostTableHeader,
    PostTableCell,
    Columns,
    Column,
    PostImage,
    Embed,
    UniqueID.configure({ types: ID_TYPES, attributeName: "id", generateID: () => uuidV4() }),
    UndoRedo,
    Dropcursor,
    // 표·단·이미지 뒤 빈 자리는 gapcursor로 들어간다(TrailingNode는 열기만 해도 빈 문단을 더해 저장본을 바꾸므로 쓰지 않는다)
    Gapcursor,
    Placeholder.configure({ placeholder }),
    ContractGuard.configure({ onReject: onReject ?? (() => {}) }),
    MoveBlock,
    ImeSafeKeys,
    KeepFigures,
  ];
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    textColor: {
      setTextColor: (color: string) => ReturnType;
      unsetTextColor: () => ReturnType;
      setTextSize: (pt: number) => ReturnType;
      unsetTextSize: () => ReturnType;
    };
    columns: {
      insertColumns: (widths: number[]) => ReturnType;
      setColumnWidths: (widths: number[]) => ReturnType;
    };
    postTable: {
      insertTableAfterBlock: (options?: { rows?: number; cols?: number; withHeaderRow?: boolean }) => ReturnType;
      addColumnAfterKeepWidths: () => ReturnType;
      deleteColumnKeepWidths: () => ReturnType;
      resizeColumn: (dir: 1 | -1, drawn?: number[]) => ReturnType;
      evenColumns: () => ReturnType;
    };
    postImage: {
      insertPostImage: (attrs: { imageId: string; alt: string }, at: number, moveCursor?: boolean) => ReturnType;
    };
    embed: {
      insertYouTube: (resourceId: string) => ReturnType;
    };
    moveBlock: {
      moveBlock: (dir: -1 | 1) => ReturnType;
      moveBlockAt: (pos: number, dir: -1 | 1) => ReturnType;
    };
  }
}

