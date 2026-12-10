import { describe, expect, it } from "vitest";
import { writePostPath } from "./routes";

describe("detail routes", () => {
  it("encodes ids", () => {
    expect(writePostPath("a/b")).toBe("/write/a%2Fb/");
  });
});
