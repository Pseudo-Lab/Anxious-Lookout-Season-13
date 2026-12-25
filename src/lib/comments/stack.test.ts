import { describe, expect, it } from "vitest";
import { stack } from "./stack";

const at = (...tops: number[]) => tops.map((top) => ({ top, height: 100 }));

describe("stack", () => {
  it("leaves comments beside their text when they fit", () => {
    expect(stack(at(0, 200, 500), -1, 10)).toEqual({ tops: [0, 200, 500], height: 600 });
    expect(stack([], -1)).toEqual({ tops: [], height: 0 });
  });
  it("pushes down only what overlaps", () => {
    expect(stack(at(50, 60, 500), -1, 10).tops).toEqual([50, 160, 500]);
    expect(stack(at(50, 50, 50), -1, 10).tops).toEqual([50, 160, 270]);
  });
  it("keeps the pinned comment in place and moves the ones before it up", () => {
    expect(stack(at(300, 310, 320), 2, 10).tops).toEqual([100, 210, 320]);
    expect(stack(at(300, 310, 320), 0, 10).tops).toEqual([300, 410, 520]);
    // 멀리 있는 앞 댓글은 그대로 둔다
    expect(stack(at(0, 310, 320), 2, 10).tops).toEqual([0, 210, 320]);
  });
  it("keeps the pinned comment at its line near the top: what does not fit above goes below it", () => {
    expect(stack(at(0, 5, 10), 2, 10).tops).toEqual([120, 230, 10]);
    // 하나는 위에 들어간다. 나머지는 원래 순서대로 아래에 이어진다
    expect(stack(at(100, 110, 120, 130), 2, 10).tops).toEqual([10, 230, 120, 340]);
    expect(stack([{ top: 0, height: 300 }, ...at(150, 160)], 2, 10).tops).toEqual([270, 50, 160]);
  });
  it("orders by height on the screen, not by the order given", () => {
    // 왼쪽 단의 끝(400)과 오른쪽 단의 처음(0): 겹치지 않으므로 둘 다 제자리
    expect(stack(at(400, 0), -1, 10).tops).toEqual([400, 0]);
  });
  it("never overlaps or goes above the top, whatever is pinned", () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 300; round++) {
      const items = Array.from({ length: 1 + next(8) }, () => ({ top: next(600) - 50, height: 20 + next(200) }));
      const pinned = next(items.length + 1) - 1;
      const { tops, height } = stack(items, pinned, 12);
      const placed = items.map((x, i) => ({ from: tops[i], to: tops[i] + x.height })).sort((a, b) => a.from - b.from);
      expect(placed[0].from).toBeGreaterThanOrEqual(0);
      for (let i = 1; i < placed.length; i++) expect(placed[i].from - placed[i - 1].to).toBeGreaterThanOrEqual(12);
      expect(height).toBe(placed[placed.length - 1].to);
      if (pinned >= 0) expect(tops[pinned]).toBe(Math.max(items[pinned].top, 0));
    }
  });
});
