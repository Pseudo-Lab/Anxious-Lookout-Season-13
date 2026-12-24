// #148 본문 옆 댓글의 세로 자리. 각자 자기 글자 옆(top)에 두고, 겹칠 때만 밀어 낸다. 화면을 모르는 계산만 둔다.

/**
 * 위에서부터 놓되 앞 댓글과 겹치면 아래로 민다. pinned(누른 댓글·쓰는 댓글)는 제자리에 두고 앞의 것들을 위로 올린다.
 * 위에 자리가 모자라면 그만큼만 내려온다. 결과는 0보다 위로 가지 않고 서로 겹치지 않는다.
 */
export function stack(items: readonly { top: number; height: number }[], pinned = -1, gap = 12): { tops: number[]; height: number } {
  // 단·표에서는 문서 순서와 화면 높이의 순서가 다를 수 있어 높이로 줄을 세운다
  const order = items.map((_, i) => i).sort((a, b) => items[a].top - items[b].top || a - b);
  const tops = items.map(() => 0);
  const down = (from: number, start: number) => {
    let next = start;
    for (const i of order.slice(from)) {
      tops[i] = Math.max(items[i].top, next);
      next = tops[i] + items[i].height + gap;
    }
  };
  down(0, 0);
  const k = order.indexOf(pinned);
  if (k >= 0) {
    const needed = order.slice(0, k).reduce((sum, i) => sum + items[i].height + gap, 0);
    down(k, needed);
    for (let j = k - 1; j >= 0; j--) tops[order[j]] = Math.min(tops[order[j]], tops[order[j + 1]] - gap - items[order[j]].height);
  }
  return { tops, height: Math.max(0, ...items.map((x, i) => tops[i] + x.height)) };
}
