import { describe, expect, it } from "vitest";

import { encodeRgbaToEscPos, PAPER_WIDTH_PX } from "./escposEncoder";

function createRgbaBuffer(width: number, height: number, fillBlack = false): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    const val = fillBlack ? 0 : 255;
    buf[i] = val;
    buf[i + 1] = val;
    buf[i + 2] = val;
    buf[i + 3] = 255;
  }
  return buf;
}

describe("escposEncoder", () => {
  it("encodes ESC @ init, 384px (58mm) width bytes, cut, and cash drawer", () => {
    const width = PAPER_WIDTH_PX[58]; // 384 -> 48 bytes/row
    const height = 2;
    const rgba = createRgbaBuffer(width, height, false);
    // Paint pixel (0, 0) and (7, 0) black -> first byte = 0x81
    rgba[0] = 0;
    rgba[1] = 0;
    rgba[2] = 0;
    const p7 = 7 * 4;
    rgba[p7] = 0;
    rgba[p7 + 1] = 0;
    rgba[p7 + 2] = 0;

    const out = encodeRgbaToEscPos(rgba, width, height, {
      autoCut: true,
      openCashDrawer: true,
    });

    // Init: 1B 40
    expect(out[0]).toBe(0x1b);
    expect(out[1]).toBe(0x40);

    // Strip header: 1D 76 30 00 xL xH yL yH (48 = 0x30, 0x00; height 2 = 0x02, 0x00)
    expect(Array.from(out.slice(2, 10))).toEqual([
      0x1d, 0x76, 0x30, 0x00, 48, 0, 2, 0,
    ]);

    // First raster byte has MSB (bit 7) + LSB (bit 0) set = 0x81
    expect(out[10]).toBe(0x81);
    expect(out[11]).toBe(0x00);

    // Trailing feed (3) + partial cut (4) + drawer kick (5) = 12 bytes
    const tail = Array.from(out.slice(out.length - 12));
    expect(tail).toEqual([
      0x1b, 0x64, 0x04, // feed 4 lines
      0x1d, 0x56, 0x42, 0x00, // partial cut
      0x1b, 0x70, 0x00, 0x19, 0xfa, // cash drawer kick
    ]);
  });

  it("omits cut and drawer bytes when disabled", () => {
    const out = encodeRgbaToEscPos(createRgbaBuffer(384, 1, false), 384, 1, {
      autoCut: false,
      openCashDrawer: false,
    });
    expect(out.length).toBe(2 + 8 + 48 + 3);
    expect(Array.from(out.slice(out.length - 3))).toEqual([0x1b, 0x64, 0x04]);
  });

  it("slices a 500px tall 80mm (576px) canvas into 160 + 160 + 160 + 20 strips", () => {
    const width = PAPER_WIDTH_PX[80]; // 576 -> 72 bytes/row
    const height = 500;
    const rgba = createRgbaBuffer(width, height, false);

    const out = encodeRgbaToEscPos(rgba, width, height, {
      autoCut: true,
      openCashDrawer: false,
    });

    const xBytes = 72;
    expect(width / 8).toBe(xBytes);

    // Walk strips from offset 2 (after 1B 40)
    let cursor = 2;
    const parsedStrips: Array<{ xBytes: number; yHeight: number }> = [];
    while (cursor < out.length - 8) {
      if (
        out[cursor] === 0x1d &&
        out[cursor + 1] === 0x76 &&
        out[cursor + 2] === 0x30 &&
        out[cursor + 3] === 0x00
      ) {
        const xL = out[cursor + 4];
        const xH = out[cursor + 5];
        const yL = out[cursor + 6];
        const yH = out[cursor + 7];
        const parsedX = xL + (xH << 8);
        const parsedY = yL + (yH << 8);
        parsedStrips.push({ xBytes: parsedX, yHeight: parsedY });
        cursor += 8 + parsedX * parsedY;
      } else {
        break;
      }
    }

    expect(parsedStrips).toEqual([
      { xBytes: 72, yHeight: 160 },
      { xBytes: 72, yHeight: 160 },
      { xBytes: 72, yHeight: 160 },
      { xBytes: 72, yHeight: 20 },
    ]);

    // Verify exact footer after strips: feed 4 + partial cut (no cash drawer)
    expect(Array.from(out.slice(cursor))).toEqual([
      0x1b, 0x64, 0x04, 0x1d, 0x56, 0x42, 0x00,
    ]);
  });
});
