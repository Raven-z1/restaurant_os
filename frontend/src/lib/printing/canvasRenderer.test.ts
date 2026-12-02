import { describe, expect, it } from "vitest";

import { wrapText } from "./canvasRenderer";

function createMockCtx(charWidthPx = 14): CanvasRenderingContext2D {
  return {
    measureText(text: string) {
      // Count visible graphemes/chars roughly for deterministic wrapping test
      const len = Array.from(text).length;
      return { width: len * charWidthPx } as TextMetrics;
    },
  } as unknown as CanvasRenderingContext2D;
}

describe("canvasRenderer wrapText", () => {
  it("wraps long Burmese and English strings without dropping content", () => {
    const ctx = createMockCtx(12);
    const input = "မုန့်ဟင်းခါး ရှယ် အစပ်လျော့ပေးပါ နံနံပင်မထည့်ပါ Please serve hot";
    const lines = wrapText(ctx, input, 180); // ~15 chars per line
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.every((l) => ctx.measureText(l).width <= 180)).toBe(true);
    expect(lines.join("").replace(/\s+/g, "")).toBe(input.replace(/\s+/g, ""));
  });

  it("keeps grapheme clusters intact when splitting an unspaced Myanmar token", () => {
    const ctx = createMockCtx(20);
    const token = "မုန့်ဟင်းခါးရှယ်အစပ်လျော့";
    const lines = wrapText(ctx, token, 120);
    expect(lines.length).toBeGreaterThan(1);
    // Ensure re-joining preserves exact original Unicode code points
    expect(lines.join("")).toBe(token);
  });
});
