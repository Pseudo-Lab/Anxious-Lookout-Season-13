import { describe, expect, it } from "vitest";
import { isRepeat, type Press } from "./press";

const at = (timeStamp: number, more: Partial<Press> = {}): Press => ({ timeStamp, detail: 1, x: 100, y: 200, ...more });
const first = at(1000);

describe("isRepeat (#153 F3)", () => {
  it("the same button again within a second is one press, whatever the event says about the device", () => {
    // WebKit 터치: 두 번 모두 pointerType "mouse", detail 1 (리뷰가 재현한 간격)
    for (const gap of [242, 310, 999]) expect(isRepeat(first, at(1000 + gap), true)).toBe(true);
    // 마우스 더블클릭
    expect(isRepeat(first, at(1243, { detail: 2 }), true)).toBe(true);
    // 키보드
    expect(isRepeat(at(1000, { detail: 0, x: 0, y: 0 }), at(1300, { detail: 0, x: 0, y: 0 }), true)).toBe(true);
  });
  it("a press a second later is deliberate", () => {
    for (const detail of [0, 1, 2]) expect(isRepeat(first, at(2000, { detail }), true)).toBe(false);
  });
  it("the second press may land on another element that moved to the same place", () => {
    expect(isRepeat(first, at(1242), false)).toBe(true);
    expect(isRepeat(first, at(1242, { x: 125, y: 180 }), false)).toBe(true);
    expect(isRepeat(first, at(1242, { detail: 2, x: 160 }), false)).toBe(true);
  });
  it("another element somewhere else is its own press", () => {
    expect(isRepeat(first, at(1242, { x: 190 }), false)).toBe(false);
    expect(isRepeat(first, at(1242, { y: 300 }), false)).toBe(false);
    // 키보드로 다른 버튼을 누르면 좌표가 같아도(0,0) 다른 누름이다
    expect(isRepeat(at(1000, { detail: 0, x: 0, y: 0 }), at(1300, { detail: 0, x: 0, y: 0 }), false)).toBe(false);
  });
});
