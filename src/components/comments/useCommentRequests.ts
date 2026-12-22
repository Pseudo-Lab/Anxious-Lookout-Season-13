"use client";

import { useCallback, useRef, useState } from "react";
import { useAuth } from "@/hooks/useAuth";
import type { FetchFailure, FetchResult } from "@/lib/api/client";
import type { MutationContext } from "@/lib/research/api";
import { sendOnce } from "@/lib/research/hooks";
import { createRequestKeys } from "@/lib/research/idempotency";

export type RequestState = { busy: boolean; failure: FetchFailure | null };
const IDLE: RequestState = { busy: false, failure: null };

/**
 * 댓글별 쓰기 요청(#137). 카드나 작성 창이 사라졌다 다시 그려져도 진행 중 표시, 실패, 멱등 키가 남아
 * 같은 답글·댓글이 두 번 저장되지 않는다. scope(댓글 id 또는 새 댓글)마다 한 번에 하나만 보낸다.
 */
export function useCommentRequests() {
  const { csrfToken, refresh } = useAuth();
  const [keys] = useState(createRequestKeys);
  const running = useRef(new Set<string>());
  const [states, setStates] = useState<Readonly<Record<string, RequestState>>>({});
  const patch = useCallback((scope: string, change: Partial<RequestState>) => setStates((prev) => ({ ...prev, [scope]: { ...(prev[scope] ?? IDLE), ...change } })), []);

  /** 이미 보내는 중이면 보내지 않고 null을 돌려준다. */
  const send = useCallback(
    async <T,>(scope: string, fingerprint: string, fn: (ctx: MutationContext) => Promise<FetchResult<T>>): Promise<FetchResult<T> | null> => {
      if (running.current.has(scope)) return null;
      running.current.add(scope);
      patch(scope, { busy: true });
      let failure: FetchFailure | null = null;
      try {
        const res = await sendOnce({ csrfToken, refresh }, keys, fingerprint, fn);
        if (!res.ok) failure = res.failure;
        return res;
      } finally {
        running.current.delete(scope);
        patch(scope, { busy: false, failure });
      }
    },
    [csrfToken, refresh, keys, patch]
  );
  const requestOf = (scope: string): RequestState => states[scope] ?? IDLE;
  const clearFailure = useCallback((scope: string) => patch(scope, { failure: null }), [patch]);
  return { send, requestOf, clearFailure };
}
