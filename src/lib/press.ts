import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from "react";

/** 이 안에 이어 누른 것은 한 번으로 본다. 결과를 읽고 일부러 다시 누르는 데는 이보다 오래 걸린다. */
export const REPEAT_MS = 1000;
/** 손가락으로 같은 자리를 두 번 누를 때 어긋나는 거리(px) */
const NEAR = 40;

export interface Press {
  timeStamp: number;
  // MouseEvent.detail: 이어서 누른 횟수. 키보드로 누르면 0이고 그때 좌표는 뜻이 없다
  detail: number;
  x: number;
  y: number;
}

/**
 * 앞의 누름에 이어진 것인지. sameTarget: 같은 버튼을 다시 눌렀는지.
 * 입력 장치는 보지 않는다: WebKit은 더블탭도 pointerType "mouse", detail 1인 click 두 번으로 알린다.
 */
export function isRepeat(before: Press, next: Press, sameTarget: boolean): boolean {
  if (next.timeStamp - before.timeStamp >= REPEAT_MS) return false;
  if (sameTarget || next.detail > 1) return true;
  // 결과 알림이 끼어들어 버튼이 밀리면 같은 자리의 두 번째 누름이 다른 버튼이나 링크에 닿는다
  return before.detail > 0 && next.detail > 0 && Math.abs(next.x - before.x) <= NEAR && Math.abs(next.y - before.y) <= NEAR;
}

const pressOf = (e: { timeStamp: number; detail: number; clientX: number; clientY: number }): Press => ({ timeStamp: e.timeStamp, detail: e.detail, x: e.clientX, y: e.clientY });

let stopGuard: (() => void) | null = null;

/**
 * 이어 누른 것을 한 번으로 본다(#153 F3). 요청 중 잠금만으로는 첫 요청이 빨리 끝난 뒤에 온 두 번째 누름을 막지 못한다.
 * 이어진 누름은 화면 어디에 닿든 버린다. 이어지지 않은 누름이 오면 거르기를 끝낸다.
 */
export function pressOnce(e: ReactMouseEvent<HTMLElement>, action: () => void) {
  stopGuard?.();
  const button = e.currentTarget;
  let last = pressOf(e);
  const guard = (event: MouseEvent) => {
    const next = pressOf(event);
    if (!isRepeat(last, next, button.contains(event.target as Node | null))) return stopGuard?.();
    last = next;
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener("click", guard, true);
  stopGuard = () => {
    window.removeEventListener("click", guard, true);
    stopGuard = null;
  };
  action();
}

/** Enter를 누르고 있어도 한 번만 누른 것으로 본다. */
export function ignoreHeldEnter(e: KeyboardEvent) {
  if (e.repeat && e.key === "Enter") e.preventDefault();
}
