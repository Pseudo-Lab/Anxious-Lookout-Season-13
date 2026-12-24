import { describe, expect, it } from "vitest";
import { fromLocalInput, toLocalInput } from "./format";
import { isUnchanged } from "./unchanged";

const at = (id: string) => ({ latestVersion: { id } });

describe("saves that change nothing (#141)", () => {
  it("makes no version only when the latest version stays the same", () => {
    expect(isUnchanged(at("a"), at("a"))).toBe(true);
    expect(isUnchanged(at("a"), at("b"))).toBe(false);
    expect(isUnchanged(null, at("a"))).toBe(false);
  });
  it("keeps the seconds of a collection time that was not edited", () => {
    const saved = "2026-12-24T01:02:03.456Z";
    const shown = toLocalInput(saved);
    expect(fromLocalInput(shown, saved)).toBe(saved);
    expect(fromLocalInput(shown)).toBe("2026-12-24T01:02:00.000Z");
    expect(fromLocalInput(toLocalInput("2026-12-24T01:03:00Z"), saved)).toBe("2026-12-24T01:03:00.000Z");
  });
});
