import { describe, expect, it } from "vitest";
import { createRequestKeys } from "./idempotency";

const network = { kind: "network" } as Parameters<ReturnType<typeof createRequestKeys>["settle"]>[1];
const http = (status: number, code = "x") => ({ kind: "http" as const, status, code });

describe("createRequestKeys", () => {
  it("keeps one key while a request is in flight or its result is unknown", () => {
    const keys = createRequestKeys();
    const first = keys.keyFor("a");
    expect(keys.keyFor("a")).toBe(first);
    keys.settle(first, network);
    expect(keys.keyFor("a")).toBe(first);
    // 서버가 key를 보기 전의 거절은 앞 시도의 결과를 알려 주지 않는다
    keys.settle(first, http(401));
    expect(keys.keyFor("a")).toBe(first);
    keys.settle(first, null);
    expect(keys.keyFor("a")).not.toBe(first);
  });
  it("starts over after a definite refusal", () => {
    const keys = createRequestKeys();
    const first = keys.keyFor("a");
    keys.settle(first, http(422));
    expect(keys.keyFor("a")).not.toBe(first);
  });
  it("other requests do not push out an unknown one", () => {
    const keys = createRequestKeys();
    const first = keys.keyFor("a");
    keys.settle(first, network);
    const other = keys.keyFor("b");
    expect(other).not.toBe(first);
    keys.settle(other, null);
    expect(keys.keyFor("a")).toBe(first);
  });
});
