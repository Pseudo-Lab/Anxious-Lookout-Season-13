import { describe, expect, it } from "vitest";
import { oneLine } from "./title";

describe("post title (#155)", () => {
  it("never keeps a line break", () => {
    expect(oneLine("첫 줄\n둘째 줄\r\n\r\n  셋째 줄")).toBe("첫 줄 둘째 줄 셋째 줄");
    expect(oneLine("제\n목", "")).toBe("제목");
  });
  it("leaves other text as typed, including spaces", () => {
    expect(oneLine(" 두  칸 ")).toBe(" 두  칸 ");
  });
});
