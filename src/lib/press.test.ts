import { describe, expect, it } from "vitest";
import { isDoublePress, type Press } from "./press";

const press = (timeStamp: number, more: Partial<Press> = {}): Press => ({ timeStamp, detail: 1, pointerType: "mouse", sameTarget: true, samePlace: true, ...more });

describe("isDoublePress (#153 F3)", () => {
  it("the second click of a double click is not another press, wherever it lands", () => {
    expect(isDoublePress(1000, press(1243, { detail: 2 }))).toBe(true);
    expect(isDoublePress(1000, press(1900, { detail: 2, sameTarget: false }))).toBe(true);
    expect(isDoublePress(1243, press(1480, { detail: 3 }))).toBe(true);
    // 버튼이 밀려 다른 요소에 닿으면 횟수가 1로 돌아갈 수 있다
    expect(isDoublePress(1000, press(1243, { sameTarget: false }))).toBe(true);
  });
  it("a separate click is a press", () => {
    expect(isDoublePress(1000, press(1300))).toBe(false);
    expect(isDoublePress(1000, press(1300, { sameTarget: false, samePlace: false }))).toBe(false);
    expect(isDoublePress(1000, press(1600, { sameTarget: false }))).toBe(false);
    expect(isDoublePress(1000, press(9000, { detail: 2 }))).toBe(false);
  });
  it("a double tap is one press; a tap elsewhere is not part of it", () => {
    expect(isDoublePress(1000, press(1250, { pointerType: "touch" }))).toBe(true);
    expect(isDoublePress(1000, press(1250, { pointerType: "touch", sameTarget: false }))).toBe(true);
    expect(isDoublePress(1000, press(1250, { pointerType: "touch", sameTarget: false, samePlace: false }))).toBe(false);
    expect(isDoublePress(1000, press(1700, { pointerType: "touch" }))).toBe(false);
  });
  it("keys: only the same button again right away", () => {
    for (const pointerType of ["", undefined]) {
      expect(isDoublePress(1000, press(1250, { detail: 0, pointerType }))).toBe(true);
      expect(isDoublePress(1000, press(1250, { detail: 0, pointerType, sameTarget: false }))).toBe(false);
      expect(isDoublePress(1000, press(1700, { detail: 0, pointerType }))).toBe(false);
    }
  });
});
