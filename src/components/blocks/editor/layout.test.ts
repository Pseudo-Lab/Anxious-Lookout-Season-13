// #155 편집기가 발행된 글(BlockRenderer)과 같은 CSS를 받도록 같은 틀로 그리는지. 실제 폭과 줄바꿈은 e2e-write.mjs WP15가 잰다.
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import { TableMap } from "@tiptap/pm/tables";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { blockExtensions, drawnWeights } from "./schema";

const schema = getSchema(blockExtensions());
const cell = (t: string) => ({ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
const docOf = (columnWidths: number[] | null) =>
  schema.nodeFromJSON({ type: "doc", content: [{ type: "table", attrs: { columnWidths }, content: [{ type: "tableRow", content: [cell("가"), cell("나")] }] }] });

describe("editor markup matches the published post (#155)", () => {
  it("puts a table in the same scroll box, fixed only when widths are set", () => {
    const spec = (w: number[] | null) => schema.nodes.table.spec.toDOM!(docOf(w).child(0)) as unknown as [string, object, [string, object, [string, { class?: string }]]];
    for (const [w, cls] of [[null, undefined], [[1, 3], "pb-weighted"]] as const) {
      const [, frame, [, scroll, [tag, attrs]]] = spec(w && [...w]);
      expect([frame, scroll, tag, attrs.class]).toEqual([{ class: "scroll-frame" }, { class: "table-scroll" }, "table", cls]);
    }
  });

  it("wraps cell content like the renderer", () => {
    const td = docOf(null).child(0).child(0).child(0);
    expect(TableMap.get(docOf(null).child(0)).width).toBe(2);
    expect((schema.nodes.tableCell.spec.toDOM!(td) as readonly unknown[]).slice(2)).toEqual([["div", { class: "cell" }, 0]]);
    expect((schema.nodes.tableHeader.spec.toDOM!(td) as readonly unknown[]).slice(2)).toEqual([["div", { class: "cell" }, 0]]);
  });

  it("nests colour and size inside inline code", () => {
    const marks = [schema.marks.textStyle.create({ fontSize: 24 }), schema.marks.code.create(), schema.marks.bold.create()];
    expect(schema.text("x", marks).marks.map((m) => m.type.name)).toEqual(["bold", "code", "textStyle"]);
    // 서식이 다른 코드가 이어져도 하나로 합쳐 그리지 않는다
    expect(schema.marks.code.spec.spanning).toBe(false);
  });
});

describe("widening a table without set widths starts from what is drawn (#155)", () => {
  const view = (columnWidths: number[] | null, px: number[]) => {
    const doc = docOf(columnWidths);
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, 4) });
    const row = { cells: px.map((width) => ({ getBoundingClientRect: () => ({ width }) })) };
    return { state, nodeDOM: () => ({ querySelector: () => row }) } as unknown as EditorView;
  };
  it("uses the drawn widths, equal ones as 100", () => {
    expect(drawnWeights(view(null, [540, 180]))).toEqual([750, 250]);
    expect(drawnWeights(view(null, [360.5, 359.5]))).toEqual([100, 100]);
  });
  it("leaves set widths alone", () => {
    expect(drawnWeights(view([1, 3], [180, 540]))).toBeUndefined();
  });
});
