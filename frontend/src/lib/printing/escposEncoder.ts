export const MAX_STRIP_HEIGHT = 160;
export const LUMINANCE_THRESHOLD = 160;

export const PAPER_WIDTH_PX: Record<58 | 80, number> = {
  58: 384,
  80: 576,
};

export interface EscPosEncodeOptions {
  autoCut?: boolean;
  openCashDrawer?: boolean;
  maxStripHeight?: number;
}

export interface EscPosDiagnostics {
  widthPx: number;
  heightPx: number;
  bytesPerRow: number;
  stripCount: number;
  stripHeights: number[];
  totalBytes: number;
  headerHex: string;
}

/**
 * Convert an RGBA pixel buffer (width * height * 4 bytes) into ESC/POS GS v 0
 * monochrome raster commands sliced into vertical strips <= 160px tall.
 */
export function encodeRgbaToEscPos(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  options: EscPosEncodeOptions = {},
): Uint8Array {
  if (width <= 0 || height <= 0) {
    throw new Error("Canvas dimensions must be positive");
  }
  if (rgba.length < width * height * 4) {
    throw new Error("RGBA buffer smaller than width * height * 4");
  }

  const autoCut = options.autoCut ?? true;
  const openCashDrawer = options.openCashDrawer ?? false;
  const maxStripHeight = Math.max(1, options.maxStripHeight ?? MAX_STRIP_HEIGHT);
  const xBytes = Math.ceil(width / 8);
  const xL = xBytes & 0xff;
  const xH = (xBytes >> 8) & 0xff;

  const chunks: number[] = [0x1b, 0x40]; // ESC @ initialize printer

  for (let startY = 0; startY < height; startY += maxStripHeight) {
    const stripHeight = Math.min(maxStripHeight, height - startY);
    const yL = stripHeight & 0xff;
    const yH = (stripHeight >> 8) & 0xff;

    // GS v 0 m xL xH yL yH
    chunks.push(0x1d, 0x76, 0x30, 0x00, xL, xH, yL, yH);

    for (let rowOffset = 0; rowOffset < stripHeight; rowOffset++) {
      const y = startY + rowOffset;
      for (let byteCol = 0; byteCol < xBytes; byteCol++) {
        let packed = 0;
        for (let bit = 0; bit < 8; bit++) {
          const x = byteCol * 8 + bit;
          if (x >= width) break;
          const idx = (y * width + x) * 4;
          const r = rgba[idx];
          const g = rgba[idx + 1];
          const b = rgba[idx + 2];
          const a = rgba[idx + 3];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          if (a > 127 && lum < LUMINANCE_THRESHOLD) {
            packed |= 1 << (7 - bit);
          }
        }
        chunks.push(packed);
      }
    }
  }

  // Feed 4 lines: ESC d 4
  chunks.push(0x1b, 0x64, 0x04);

  if (autoCut) {
    // Partial cut: GS V 66 0
    chunks.push(0x1d, 0x56, 0x42, 0x00);
  }

  if (openCashDrawer) {
    // Cash drawer pulse pin 2: ESC p 0 25 250
    chunks.push(0x1b, 0x70, 0x00, 0x19, 0xfa);
  }

  return new Uint8Array(chunks);
}

export function encodeCanvasToEscPos(
  canvas: HTMLCanvasElement,
  options: EscPosEncodeOptions = {},
): Uint8Array {
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("2D canvas context unavailable");
  }
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return encodeRgbaToEscPos(imageData.data, canvas.width, canvas.height, options);
}

export function analyzeEscPosCanvas(
  canvas: HTMLCanvasElement,
  options: EscPosEncodeOptions = {},
): { bytes: Uint8Array; diagnostics: EscPosDiagnostics; monochromeDataUrl: string } {
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("2D canvas context unavailable");
  }
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const bytes = encodeRgbaToEscPos(imageData.data, canvas.width, canvas.height, options);

  // Build exact 1-bit monochrome preview image matching thermal head output
  const previewCanvas = document.createElement("canvas");
  previewCanvas.width = canvas.width;
  previewCanvas.height = canvas.height;
  const previewCtx = previewCanvas.getContext("2d");
  if (!previewCtx) {
    throw new Error("Preview 2D context unavailable");
  }
  const previewData = previewCtx.createImageData(canvas.width, canvas.height);
  const src = imageData.data;
  const dst = previewData.data;
  for (let i = 0; i < src.length; i += 4) {
    const lum = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
    const isBlack = src[i + 3] > 127 && lum < LUMINANCE_THRESHOLD;
    const val = isBlack ? 0 : 255;
    dst[i] = val;
    dst[i + 1] = val;
    dst[i + 2] = val;
    dst[i + 3] = 255;
  }
  previewCtx.putImageData(previewData, 0, 0);

  const maxStrip = Math.max(1, options.maxStripHeight ?? MAX_STRIP_HEIGHT);
  const stripHeights: number[] = [];
  for (let y = 0; y < canvas.height; y += maxStrip) {
    stripHeights.push(Math.min(maxStrip, canvas.height - y));
  }

  return {
    bytes,
    monochromeDataUrl: previewCanvas.toDataURL("image/png"),
    diagnostics: {
      widthPx: canvas.width,
      heightPx: canvas.height,
      bytesPerRow: Math.ceil(canvas.width / 8),
      stripCount: stripHeights.length,
      stripHeights,
      totalBytes: bytes.length,
      headerHex: toHexPreview(bytes, 16),
    },
  };
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + CHUNK_SIZE);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

export function toHexPreview(bytes: Uint8Array, limit = 24): string {
  const slice = bytes.subarray(0, limit);
  return Array.from(slice)
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join(" ");
}
