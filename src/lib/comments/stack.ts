// #148 본문 옆 댓글의 세로 자리. 각자 자기 글자 옆(top)에 두고, 겹칠 때만 밀어 낸다. 화면을 모르는 계산만 둔다.

/**
 * 위에서부터 놓되 앞 댓글과 겹치면 아래로 민다. pinned(누른 댓글·쓰는 댓글)는 언제나 자기 자리에 있고 다른 것들이 비킨다:
 * 앞의 것은 위로 올리고, 위에 자리가 모자라 들어가지 않는 것은 바로 아래로 보낸다. 0보다 위로 가지 않고 서로 겹치지 않는다.
 */
export function stack(items: readonly { top: number; height: number }[], pinned = -1, gap = 12): { tops: number[]; height: number } {
  // 단·표에서는 문서 순서와 화면 높이의 순서가 다를 수 있어 높이로 줄을 세운다
  const order = items.map((_, i) => i).sort((a, b) => items[a].top - items[b].top || a - b);
  const tops = items.map(() => 0);
  /** 주어진 순서대로 자기 자리나 앞 댓글의 바로 아래에 놓는다. */
  const place = (some: readonly number[], start: number) => {
    let next = start;
    for (const i of some) {
      tops[i] = Math.max(items[i].top, next);
      next = tops[i] + items[i].height + gap;
    }
  };
  const k = order.indexOf(pinned);
  if (k < 0) place(order, 0);
  else {
    const at = Math.max(items[pinned].top, 0);
    const above: number[] = [];
    const below: number[] = [];
    let used = 0;
    for (const i of order.slice(0, k)) {
      const size = items[i].height + gap;
      if (used + size <= at) {
        above.push(i);
        used += size;
      } else below.push(i);
    }
    place(above, 0);
    let limit = at;
    for (const i of [...above].reverse()) {
      tops[i] = Math.min(tops[i], limit - gap - items[i].height);
      limit = tops[i];
    }
    tops[pinned] = at;
    place([...below, ...order.slice(k + 1)], at + items[pinned].height + gap);
  }
  return { tops, height: Math.max(0, ...items.map((x, i) => tops[i] + x.height)) };
}
