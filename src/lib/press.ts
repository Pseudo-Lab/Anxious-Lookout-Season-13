import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from "react";

export interface Press {
  // MouseEvent.detail: 이어서 누른 횟수(운영체제의 더블클릭 간격 기준). 키보드는 0
  detail: number;
  timeStamp: number;
  // 키보드이거나 브라우저가 알려 주지 않으면 비어 있다
  pointerType?: string;
  // 앞에서 누른 버튼을 또 눌렀는지, 앞에서 누른 자리인지
  sameTarget: boolean;
  samePlace: boolean;
}

/** 앞에서 받아들인 누름(before: 그 시각)에 이어진 더블클릭·더블탭인지. */
export function isDoublePress(before: number, press: Press): boolean {
  const gap = press.timeStamp - before;
  if (press.detail > 1) return gap < 1000;
  if (gap >= 500) return false;
  // 손가락은 횟수가 늘지 않는 브라우저가 있다
  if (press.pointerType === "touch" || press.pointerType === "pen") return press.sameTarget || press.samePlace;
  // 결과 알림이 끼어들어 버튼이 밀리면 같은 자리의 두 번째 클릭이 다른 요소에 닿는다
  if (press.pointerType === "mouse") return !press.sameTarget && press.samePlace;
  return press.sameTarget;
}

let stopGuard: (() => void) | null = null;

/**
 * 더블클릭을 한 번으로 본다(#153 F3). 요청 중 잠금만으로는 첫 요청이 빨리 끝난 뒤에 온 두 번째 클릭을 막지 못한다.
 * 이어진 클릭은 화면 어디에 닿든 버린다. 따로 누른 클릭이 오면 거르기를 끝낸다.
 */
export function pressOnce(e: ReactMouseEvent<HTMLElement>, action: () => void) {
  stopGuard?.();
  const button = e.currentTarget;
  const { clientX, clientY } = e;
  let last = e.timeStamp;
  const guard = (next: MouseEvent) => {
    const double = isDoublePress(last, {
      detail: next.detail,
      timeStamp: next.timeStamp,
      pointerType: (next as Partial<PointerEvent>).pointerType,
      sameTarget: button.contains(next.target as Node | null),
      samePlace: Math.abs(next.clientX - clientX) <= 10 && Math.abs(next.clientY - clientY) <= 10,
    });
    if (!double) return stopGuard?.();
    last = next.timeStamp;
    next.preventDefault();
    next.stopPropagation();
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
