import { describe, expect, it } from "vitest";
import { chosenWeights, draggedWidths } from "./schema";

describe("dragging a column border (#155)", () => {
  const start = [144, 144, 144, 144, 144];

  it("moves by the dragged distance and only shares it with the next column", () => {
    expect(draggedWidths(start, 0, 60)).toEqual([204, 84, 144, 144, 144]);
  });
  it("stops at the narrowest width on either side", () => {
    expect(draggedWidths(start, 0, -500)).toEqual([24, 264, 144, 144, 144]);
    expect(draggedWidths(start, 0, 500)).toEqual([264, 24, 144, 144, 144]);
    expect(draggedWidths([1000, 1000], 0, -5000)![0]).toBe(60);
  });
  it("changes nothing without a move, or when two columns cannot both have the narrowest width", () => {
    expect(draggedWidths(start, 0, 0)).toBeNull();
    expect(draggedWidths([20, 20, 280], 0, 10)).toBeNull();
    // 375px의 20열 표
    for (const dx of [-60, 0, 60]) expect(draggedWidths(Array(20).fill(16.35), 3, dx)).toBeNull();
  });
  it("never narrows a column that is already too narrow, but lets it grow", () => {
    expect(draggedWidths([20, 60, 240], 0, -10)).toBeNull();
    expect(draggedWidths([20, 60, 240], 0, 10)).toEqual([30, 50, 240]);
  });
  it("does not take a rounding error for a move", () => {
    for (let n = 1; n <= 200; n++) {
      const px = [139.7, 17.5 + n / 16, 34.3 + n / 7, 139.7, 393.9];
      for (let i = 0; i < 4; i++) expect(draggedWidths(px, i, 0)).toBeNull();
    }
  });
  it("keeps chosen widths even when they come out equal", () => {
    expect(chosenWeights([500, 500], 0, 1)).toEqual([501, 500]);
    expect(chosenWeights([125, 125], 1, -1)).toEqual([500, 499]);
    expect(chosenWeights([1, 2], 0, 1)).toEqual([1, 2]);
  });
});
