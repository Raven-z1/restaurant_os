import { formatMMK, formatYangonDateTime, toAmount } from "../format";
import type { Bill, ShiftReport } from "../../types/pos";
import { PAPER_WIDTH_PX } from "./escposEncoder";

const MYANMAR_FONT_STACK = "'Noto Sans Myanmar', 'Padauk', 'Plus Jakarta Sans', sans-serif";

export interface KotRenderItem {
  name: string;
  quantity: number;
  modifiers: string[];
  notes: string | null;
  voidReason?: string | null;
}

export interface KotRenderInput {
  orderNumber: string;
  tableNames: string[];
  waiterName: string;
  createdAtIso: string;
  stationLabel: string;
  items: KotRenderItem[];
  paperWidthMm: 58 | 80;
  isVoid?: boolean;
}

export interface ReceiptRenderInput {
  bill: Bill;
  tenantName: string;
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  tableNames: string[];
  paperWidthMm: 58 | 80;
}

export interface ZReportRenderInput {
  report: ShiftReport;
  branchName: string;
  operatorName: string;
  paperWidthMm: 58 | 80;
}

function segmentWords(text: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const SegmenterCtor = (
      Intl as unknown as {
        Segmenter: new (
          locale: string,
          opts: { granularity: "word" | "grapheme" },
        ) => { segment: (input: string) => Iterable<{ segment: string }> };
      }
    ).Segmenter;
    const seg = new SegmenterCtor("my", { granularity: "word" });
    return Array.from(seg.segment(text), (s) => s.segment);
  }
  return text.split(/(\s+)/);
}

function splitByGraphemes(token: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const SegmenterCtor = (
      Intl as unknown as {
        Segmenter: new (
          locale: string,
          opts: { granularity: "word" | "grapheme" },
        ) => { segment: (input: string) => Iterable<{ segment: string }> };
      }
    ).Segmenter;
    const seg = new SegmenterCtor("my", { granularity: "grapheme" });
    return Array.from(seg.segment(token), (s) => s.segment);
  }
  return Array.from(token);
}

/**
 * Wrap Myanmar and English text without splitting Burmese consonant+diacritic clusters.
 */
export function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const paragraphs = text.split("\n");
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push("");
      continue;
    }
    const tokens = segmentWords(trimmed);
    let current = "";
    for (const token of tokens) {
      const candidate = current + token;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else if (current.trim().length > 0) {
        lines.push(current.trimEnd());
        current = token.trimStart();
        if (ctx.measureText(current).width > maxWidth) {
          const graphemes = splitByGraphemes(current);
          let chunk = "";
          for (const g of graphemes) {
            if (ctx.measureText(chunk + g).width <= maxWidth) {
              chunk += g;
            } else {
              if (chunk) lines.push(chunk);
              chunk = g;
            }
          }
          current = chunk;
        }
      } else {
        const graphemes = splitByGraphemes(token);
        let chunk = "";
        for (const g of graphemes) {
          if (ctx.measureText(chunk + g).width <= maxWidth) {
            chunk += g;
          } else {
            if (chunk) lines.push(chunk);
            chunk = g;
          }
        }
        current = chunk;
      }
    }
    if (current.trim().length > 0) {
      lines.push(current.trimEnd());
    }
  }

  return lines.length > 0 ? lines : [""];
}

function createMeasureContext(width: number): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = 100;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("HTML5 2D canvas context unavailable");
  }
  return { canvas, ctx };
}

function finalizeCanvas(width: number, height: number): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = Math.max(80, Math.ceil(height));
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("HTML5 2D canvas context unavailable");
  }
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000000";
  ctx.textBaseline = "top";
  return { canvas, ctx };
}

function drawHorizontalRule(ctx: CanvasRenderingContext2D, x: number, y: number, w: number): number {
  ctx.fillStyle = "#000000";
  ctx.fillRect(x, y, w, 2);
  return y + 10;
}

function drawKeyValueRow(
  ctx: CanvasRenderingContext2D,
  left: string,
  right: string,
  x: number,
  y: number,
  maxWidth: number,
  font: string,
  lineHeight: number,
): number {
  ctx.font = font;
  ctx.fillStyle = "#000000";
  const rightWidth = ctx.measureText(right).width;
  const leftMax = Math.max(80, maxWidth - rightWidth - 14);
  const leftLines = wrapText(ctx, left, leftMax);
  ctx.fillText(right, x + maxWidth - rightWidth, y);
  let curY = y;
  for (const line of leftLines) {
    ctx.fillText(line, x, curY);
    curY += lineHeight;
  }
  return curY;
}

export async function renderKotCanvas(input: KotRenderInput): Promise<HTMLCanvasElement> {
  if (typeof document !== "undefined" && document.fonts) {
    await document.fonts.ready;
  }

  const width = PAPER_WIDTH_PX[input.paperWidthMm];
  const pad = input.paperWidthMm === 58 ? 12 : 16;
  const contentWidth = width - pad * 2;
  const is58 = input.paperWidthMm === 58;

  const headerFont = `700 ${is58 ? 34 : 40}px ${MYANMAR_FONT_STACK}`;
  const subFont = `700 ${is58 ? 24 : 26}px ${MYANMAR_FONT_STACK}`;
  const bodyFont = `600 ${is58 ? 22 : 24}px ${MYANMAR_FONT_STACK}`;
  const itemFont = `700 ${is58 ? 24 : 28}px ${MYANMAR_FONT_STACK}`;
  const noteFont = `700 ${is58 ? 22 : 24}px ${MYANMAR_FONT_STACK}`;

  const { ctx: mCtx } = createMeasureContext(width);
  const lineBody = is58 ? 30 : 34;
  const lineItem = is58 ? 34 : 38;

  // Pass 1: Measure exact height
  let totalHeight = pad;
  if (input.isVoid) {
    totalHeight += 64;
  }
  totalHeight += is58 ? 46 : 52; // Table header
  totalHeight += lineBody * 3 + 18; // Order #, Station/Waiter, Time + rule

  for (const item of input.items) {
    mCtx.font = itemFont;
    const itemLines = wrapText(mCtx, `${item.quantity}x ${item.name}`, contentWidth);
    totalHeight += itemLines.length * lineItem + 4;
    if (item.modifiers.length > 0) {
      mCtx.font = bodyFont;
      const modLines = wrapText(mCtx, `+ ${item.modifiers.join(", ")}`, contentWidth - 16);
      totalHeight += modLines.length * lineBody;
    }
    if (item.notes) {
      mCtx.font = noteFont;
      const noteLines = wrapText(mCtx, `NOTE: ${item.notes}`, contentWidth - 20);
      totalHeight += noteLines.length * lineBody + 18;
    }
    if (input.isVoid && item.voidReason) {
      mCtx.font = noteFont;
      const reasonLines = wrapText(mCtx, `REASON: ${item.voidReason}`, contentWidth - 20);
      totalHeight += reasonLines.length * lineBody + 14;
    }
    totalHeight += 12;
  }
  totalHeight += pad + 24;

  // Pass 2: Draw bitmap
  const { canvas, ctx } = finalizeCanvas(width, totalHeight);
  let y = pad;

  if (input.isVoid) {
    ctx.fillStyle = "#000000";
    ctx.fillRect(pad, y, contentWidth, 52);
    ctx.fillStyle = "#FFFFFF";
    ctx.font = subFont;
    const bannerText = "*** VOID / ပယ်ဖျက် ***";
    const tw = ctx.measureText(bannerText).width;
    ctx.fillText(bannerText, Math.max(pad + 6, (width - tw) / 2), y + 12);
    ctx.fillStyle = "#000000";
    y += 64;
  }

  ctx.font = headerFont;
  const tableLabel = `TABLE: ${input.tableNames.join(" + ")}`;
  ctx.fillText(tableLabel, pad, y);
  y += is58 ? 46 : 52;

  ctx.font = subFont;
  ctx.fillText(`${input.orderNumber}  [${input.stationLabel}]`, pad, y);
  y += lineBody;

  ctx.font = bodyFont;
  ctx.fillText(`Waiter: ${input.waiterName}`, pad, y);
  y += lineBody;
  ctx.fillText(`Time: ${formatYangonDateTime(input.createdAtIso)}`, pad, y);
  y += lineBody + 4;

  y = drawHorizontalRule(ctx, pad, y, contentWidth);

  for (const item of input.items) {
    ctx.font = itemFont;
    ctx.fillStyle = "#000000";
    const titleLines = wrapText(ctx, `${item.quantity}x ${item.name}`, contentWidth);
    for (const line of titleLines) {
      ctx.fillText(line, pad, y);
      y += lineItem;
    }

    if (item.modifiers.length > 0) {
      ctx.font = bodyFont;
      const modLines = wrapText(ctx, `+ ${item.modifiers.join(", ")}`, contentWidth - 16);
      for (const line of modLines) {
        ctx.fillText(line, pad + 16, y);
        y += lineBody;
      }
    }

    if (item.notes) {
      ctx.font = noteFont;
      const noteLines = wrapText(ctx, `NOTE: ${item.notes}`, contentWidth - 20);
      const boxH = noteLines.length * lineBody + 12;
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 2;
      ctx.strokeRect(pad, y + 2, contentWidth, boxH);
      let ny = y + 8;
      for (const nl of noteLines) {
        ctx.fillText(nl, pad + 10, ny);
        ny += lineBody;
      }
      y += boxH + 6;
    }

    if (input.isVoid && item.voidReason) {
      ctx.font = noteFont;
      const reasonLines = wrapText(ctx, `REASON: ${item.voidReason}`, contentWidth - 16);
      for (const rl of reasonLines) {
        ctx.fillText(rl, pad + 8, y);
        y += lineBody;
      }
    }
    y += 10;
  }

  return canvas;
}

export async function renderReceiptCanvas(input: ReceiptRenderInput): Promise<HTMLCanvasElement> {
  if (typeof document !== "undefined" && document.fonts) {
    await document.fonts.ready;
  }

  const width = PAPER_WIDTH_PX[input.paperWidthMm];
  const pad = input.paperWidthMm === 58 ? 12 : 16;
  const contentWidth = width - pad * 2;
  const is58 = input.paperWidthMm === 58;

  const titleFont = `700 ${is58 ? 32 : 36}px ${MYANMAR_FONT_STACK}`;
  const boldFont = `700 ${is58 ? 22 : 24}px ${MYANMAR_FONT_STACK}`;
  const bodyFont = `500 ${is58 ? 22 : 24}px ${MYANMAR_FONT_STACK}`;
  const totalFont = `700 ${is58 ? 26 : 30}px ${MYANMAR_FONT_STACK}`;
  const lineH = is58 ? 30 : 34;

  const { ctx: mCtx } = createMeasureContext(width);
  let estH = pad + 44 + lineH * 5 + 24;
  if (input.branchAddress) {
    mCtx.font = bodyFont;
    estH += wrapText(mCtx, input.branchAddress, contentWidth).length * lineH;
  }
  if (input.branchPhone) estH += lineH;

  for (const item of input.bill.items) {
    mCtx.font = bodyFont;
    const amtText = formatMMK(item.line_total);
    const amtW = mCtx.measureText(amtText).width;
    const descLines = wrapText(
      mCtx,
      `${item.quantity}x ${item.description}`,
      Math.max(80, contentWidth - amtW - 14),
    );
    estH += descLines.length * lineH + 4;
  }

  estH += lineH * 6 + 32;
  estH += Math.max(1, input.bill.payments.length) * lineH + lineH * 3 + pad + 24;

  const { canvas, ctx } = finalizeCanvas(width, estH);
  let y = pad;

  ctx.font = titleFont;
  const shopW = ctx.measureText(input.tenantName).width;
  ctx.fillText(input.tenantName, Math.max(pad, (width - shopW) / 2), y);
  y += is58 ? 40 : 46;

  ctx.font = boldFont;
  const branchW = ctx.measureText(input.branchName).width;
  ctx.fillText(input.branchName, Math.max(pad, (width - branchW) / 2), y);
  y += lineH;

  ctx.font = bodyFont;
  if (input.branchAddress) {
    for (const line of wrapText(ctx, input.branchAddress, contentWidth)) {
      ctx.fillText(line, pad, y);
      y += lineH;
    }
  }
  if (input.branchPhone) {
    ctx.fillText(`Tel: ${input.branchPhone}`, pad, y);
    y += lineH;
  }

  y = drawHorizontalRule(ctx, pad, y + 4, contentWidth);

  ctx.font = bodyFont;
  ctx.fillText(`Bill: ${input.bill.bill_number}`, pad, y);
  y += lineH;
  ctx.fillText(`Table: ${input.tableNames.join(" + ") || "Counter"}`, pad, y);
  y += lineH;
  ctx.fillText(`Date: ${formatYangonDateTime(input.bill.created_at)}`, pad, y);
  y += lineH + 4;

  y = drawHorizontalRule(ctx, pad, y, contentWidth);

  for (const item of input.bill.items) {
    y = drawKeyValueRow(
      ctx,
      `${item.quantity}x ${item.description}`,
      formatMMK(item.line_total),
      pad,
      y,
      contentWidth,
      bodyFont,
      lineH,
    );
    y += 4;
  }

  y = drawHorizontalRule(ctx, pad, y + 4, contentWidth);
  y = drawKeyValueRow(ctx, "Subtotal", formatMMK(input.bill.subtotal), pad, y, contentWidth, bodyFont, lineH);
  if (toAmount(input.bill.discount_amount) > 0) {
    y = drawKeyValueRow(
      ctx,
      "Discount",
      `-${formatMMK(input.bill.discount_amount)}`,
      pad,
      y,
      contentWidth,
      bodyFont,
      lineH,
    );
  }
  y = drawKeyValueRow(
    ctx,
    "Service Charge",
    formatMMK(input.bill.service_charge),
    pad,
    y,
    contentWidth,
    bodyFont,
    lineH,
  );
  y = drawKeyValueRow(ctx, "Tax", formatMMK(input.bill.tax_amount), pad, y, contentWidth, bodyFont, lineH);

  y = drawHorizontalRule(ctx, pad, y + 4, contentWidth);
  y = drawKeyValueRow(
    ctx,
    "GRAND TOTAL",
    formatMMK(input.bill.grand_total),
    pad,
    y,
    contentWidth,
    totalFont,
    is58 ? 34 : 38,
  );
  y = drawHorizontalRule(ctx, pad, y + 4, contentWidth);

  if (input.bill.payments.length > 0) {
    ctx.font = boldFont;
    ctx.fillText("Payments", pad, y);
    y += lineH;
    for (const p of input.bill.payments) {
      const label = p.reference_no ? `${p.method} (${p.reference_no})` : p.method;
      y = drawKeyValueRow(ctx, label, formatMMK(p.amount), pad, y, contentWidth, bodyFont, lineH);
    }
    const changeDue = Math.max(
      0,
      toAmount(input.bill.paid_total) - toAmount(input.bill.grand_total),
    );
    y = drawKeyValueRow(ctx, "Change Due", formatMMK(changeDue), pad, y, contentWidth, boldFont, lineH);
  }

  y += 10;
  ctx.font = boldFont;
  const footerText = "ကျေးဇူးတင်ပါသည် - Thank you!";
  const fw = ctx.measureText(footerText).width;
  ctx.fillText(footerText, Math.max(pad, (width - fw) / 2), y);

  return canvas;
}

export async function renderZReportCanvas(input: ZReportRenderInput): Promise<HTMLCanvasElement> {
  if (typeof document !== "undefined" && document.fonts) {
    await document.fonts.ready;
  }

  const width = PAPER_WIDTH_PX[input.paperWidthMm];
  const pad = input.paperWidthMm === 58 ? 12 : 16;
  const contentWidth = width - pad * 2;
  const is58 = input.paperWidthMm === 58;

  const titleFont = `700 ${is58 ? 32 : 36}px ${MYANMAR_FONT_STACK}`;
  const boldFont = `700 ${is58 ? 22 : 24}px ${MYANMAR_FONT_STACK}`;
  const bodyFont = `500 ${is58 ? 22 : 24}px ${MYANMAR_FONT_STACK}`;
  const lineH = is58 ? 30 : 34;

  const estH = pad + 56 + lineH * 15 + pad + 40;
  const { canvas, ctx } = finalizeCanvas(width, estH);
  let y = pad;

  ctx.font = titleFont;
  ctx.fillText("SHIFT Z-REPORT", pad, y);
  y += is58 ? 42 : 48;

  ctx.font = boldFont;
  ctx.fillText(input.branchName, pad, y);
  y += lineH;

  ctx.font = bodyFont;
  ctx.fillText(`Operator: ${input.operatorName}`, pad, y);
  y += lineH;
  ctx.fillText(`Opened: ${formatYangonDateTime(input.report.shift.opened_at)}`, pad, y);
  y += lineH;
  ctx.fillText(
    `Closed: ${
      input.report.shift.closed_at
        ? formatYangonDateTime(input.report.shift.closed_at)
        : "ACTIVE"
    }`,
    pad,
    y,
  );
  y += lineH + 4;

  y = drawHorizontalRule(ctx, pad, y, contentWidth);

  const s = input.report.shift;
  y = drawKeyValueRow(ctx, "Opening Cash", formatMMK(s.opening_cash), pad, y, contentWidth, bodyFont, lineH);
  y = drawKeyValueRow(ctx, "Cash Sales", formatMMK(input.report.cash_sales), pad, y, contentWidth, bodyFont, lineH);
  y = drawKeyValueRow(ctx, "Expected Cash", formatMMK(s.expected_cash), pad, y, contentWidth, boldFont, lineH);
  y = drawKeyValueRow(
    ctx,
    "Counted Cash",
    s.counted_cash !== null ? formatMMK(s.counted_cash) : "-",
    pad,
    y,
    contentWidth,
    bodyFont,
    lineH,
  );
  y = drawKeyValueRow(
    ctx,
    "Variance",
    s.variance !== null ? formatMMK(s.variance) : "-",
    pad,
    y,
    contentWidth,
    boldFont,
    lineH,
  );

  y = drawHorizontalRule(ctx, pad, y + 4, contentWidth);
  y = drawKeyValueRow(ctx, "KBZPay", formatMMK(input.report.kbzpay_sales), pad, y, contentWidth, bodyFont, lineH);
  y = drawKeyValueRow(ctx, "WavePay", formatMMK(input.report.wavepay_sales), pad, y, contentWidth, bodyFont, lineH);
  y = drawKeyValueRow(ctx, "Card", formatMMK(input.report.card_sales), pad, y, contentWidth, bodyFont, lineH);
  y = drawHorizontalRule(ctx, pad, y + 4, contentWidth);
  y = drawKeyValueRow(ctx, "TOTAL SALES", formatMMK(input.report.total_sales), pad, y, contentWidth, boldFont, lineH);
  y = drawKeyValueRow(ctx, "Voided Items", String(input.report.voided_item_count), pad, y, contentWidth, bodyFont, lineH);

  return canvas;
}
