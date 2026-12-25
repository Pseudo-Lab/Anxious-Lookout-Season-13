import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SiteLogo from "./SiteLogo";

const appFile = (name: string) => readFileSync(new URL(`../../app/${name}`, import.meta.url));
/** <svg> 안의 도형만. 닫는 방식(`/>`와 `></rect>`)의 차이는 없앤다. */
const shapes = (svg: string) =>
  svg.trim().replace(/^<svg[^>]*>|<\/svg>$/g, "").replace(/><\/\w+>/g, "/>");

describe("site icon (#151)", () => {
  it("draws the header logo and the tab icon with the same shapes and colors", () => {
    const logo = renderToStaticMarkup(createElement(SiteLogo));
    expect(logo).toContain('viewBox="0 0 32 32"');
    expect(logo).toContain('aria-hidden="true"');
    expect(shapes(logo)).toBe(shapes(appFile("icon.svg").toString()));
  });

  it("has 16, 32 and 48px images in favicon.ico", () => {
    const ico = appFile("favicon.ico");
    const widths = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico.readUInt8(6 + i * 16));
    expect(widths.sort((a, b) => a - b)).toEqual([16, 32, 48]);
  });

  it("has a 180px apple icon without an alpha channel", () => {
    const png = appFile("apple-icon.png");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([180, 180]);
    expect([2, 3]).toContain(png.readUInt8(25)); // 색 형식: RGB 또는 팔레트
    expect(png.includes("tRNS")).toBe(false);
  });
});
