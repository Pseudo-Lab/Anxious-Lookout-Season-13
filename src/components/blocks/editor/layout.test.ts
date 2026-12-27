// #155 편집기가 발행된 글(BlockRenderer)과 같은 CSS를 받도록 같은 틀로 그리는지. 실제 폭과 줄바꿈은 e2e-write.mjs WP15가 잰다.
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import { TableMap } from "@tiptap/pm/tables";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { blockExtensions, chosenWeights, draggedWidths, drawnWeights, fittedWidths } from "./schema";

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

describe("dragging a column border (#155)", () => {
  // 1596px로 넘친 표를 720px 본문에 맞춘 폭이 기준이다
  const base = fittedWidths([319.2, 319.2, 319.2, 319.2, 319.2], 720);
  const sum = (w: number[]) => w.reduce((a, b) => a + b, 0);

  it("starts from the widths the table will have in the body", () => {
    expect(base.map(Math.round)).toEqual([144, 144, 144, 144, 144]);
    expect(fittedWidths([360, 359.5], 720)).toEqual([360, 359.5]);
  });
  it("moves by the dragged distance and only shares it with the next column", () => {
    const w = draggedWidths(base, 0, 60)!;
    expect(w.map(Math.round)).toEqual([204, 84, 144, 144, 144]);
    expect(sum(w)).toBeCloseTo(720);
  });
  it("stops at the narrowest width on either side", () => {
    expect(draggedWidths(base, 0, -500)!.map(Math.round)).toEqual([24, 264, 144, 144, 144]);
    expect(draggedWidths(base, 0, 500)!.map(Math.round)).toEqual([264, 24, 144, 144, 144]);
    expect(draggedWidths([1000, 1000], 0, -5000)![0]).toBe(60);
  });
  it("changes nothing without a move, or when two columns cannot both have it", () => {
    expect(draggedWidths(base, 0, 0)).toBeNull();
    expect(draggedWidths([20, 20, 280], 0, 10)).toBeNull();
    expect(draggedWidths([20, 60, 240], 0, -10)).toBeNull();
    expect(draggedWidths([20, 60, 240], 0, 10)).toEqual([30, 50, 240]);
    // 375px의 20열 표
    const narrow = fittedWidths(Array(20).fill(319.2), 327);
    for (const dx of [-60, 0, 60]) expect(draggedWidths(narrow, 3, dx)).toBeNull();
  });
  it("does not take a rounding error for a move", () => {
    // 폭이 서로 다른 넘친 표: 소수 폭에서도 가로로 움직이지 않았거나 더 줄일 수 없으면 그대로다
    for (let n = 1; n <= 200; n++) {
      const px = fittedWidths([319.2, 40 + n / 7, 78.3 + n / 3, 319.2, 900], 720);
      for (let i = 0; i < 4; i++) expect(draggedWidths(px, i, 0)).toBeNull();
      if (px[1] <= 24) expect(draggedWidths(px, 0, 60)).toBeNull();
    }
  });
  it("keeps chosen widths even when they come out equal", () => {
    expect(chosenWeights([500, 500], 0, 1)).toEqual([501, 500]);
    expect(chosenWeights([125, 125], 1, -1)).toEqual([500, 499]);
    expect(chosenWeights([1, 2], 0, 1)).toEqual([1, 2]);
  });
});
