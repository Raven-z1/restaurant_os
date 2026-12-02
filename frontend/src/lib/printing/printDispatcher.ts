import { printJobApi } from "../api";
import { getActiveApiBaseUrl } from "../offline/endpointManager";
import { fetchPrintersWithOfflineFallback } from "../offline/optimisticPos";
import { usePosStore } from "../../store/usePosStore";
import { useSyncStore } from "../../store/useSyncStore";
import type {
  Bill,
  Branch,
  Printer,
  PrintJobType,
  ShiftReport,
  Station,
} from "../../types/pos";
import {
  renderKotCanvas,
  renderReceiptCanvas,
  renderZReportCanvas,
  type KotRenderItem,
} from "./canvasRenderer";
import { encodeCanvasToEscPos, uint8ArrayToBase64 } from "./escposEncoder";
import { isAndroidNative, ThermalPrinter } from "./nativePrinter";

const BRIDGE_BASE_URL = "http://127.0.0.1:9101";

export function printCanvasViaBrowserFallback(canvas: HTMLCanvasElement): void {
  const dataUrl = canvas.toDataURL("image/png");
  const iframe = document.createElement("iframe");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow?.document;
  if (!doc || !iframe.contentWindow) {
    document.body.removeChild(iframe);
    throw new Error("Unable to initialize browser print frame");
  }

  doc.open();
  doc.write(`
    <!doctype html>
    <html>
      <head>
        <title>Receipt Print</title>
        <style>
          @page { margin: 2mm; }
          body { margin: 0; display: flex; justify-content: center; background: #fff; }
          img { max-width: 100%; height: auto; image-rendering: pixelated; }
        </style>
      </head>
      <body>
        <img src="${dataUrl}" />
      </body>
    </html>
  `);
  doc.close();

  const win = iframe.contentWindow;
  window.setTimeout(() => {
    win.focus();
    win.print();
    window.setTimeout(() => {
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
    }, 1500);
  }, 150);
}

export async function checkLanPrinterOnline(
  ip: string,
  port: number,
): Promise<{ online: boolean; via: string }> {
  if (isAndroidNative()) {
    const res = await ThermalPrinter.checkLanPrinter({ ip, port });
    return { online: res.online, via: "android_native" };
  }
  try {
    const resp = await fetch(`${BRIDGE_BASE_URL}/check-tcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip, port }),
      signal: AbortSignal.timeout(2500),
    });
    const data = (await resp.json()) as { online?: boolean };
    return { online: Boolean(data.online), via: "pc_bridge" };
  } catch {
    return { online: false, via: "bridge_offline" };
  }
}

export async function sendEscPosToPrinter(
  printer: Printer,
  canvas: HTMLCanvasElement,
  escposBytes: Uint8Array,
  options: { allowBrowserFallback?: boolean } = {},
): Promise<{ via: "native_lan" | "native_bt" | "pc_bridge" | "browser_fallback" }> {
  const dataBase64 = uint8ArrayToBase64(escposBytes);

  if (isAndroidNative()) {
    if (printer.connection_type === "LAN_TCP") {
      if (!printer.ip_address) throw new Error("Printer IP address missing");
      await ThermalPrinter.printLanTcp({
        ip: printer.ip_address,
        port: printer.tcp_port || 9100,
        dataBase64,
        timeoutMs: 3500,
      });
      return { via: "native_lan" };
    }
    if (!printer.bt_mac_address) throw new Error("Bluetooth MAC address missing");
    await ThermalPrinter.printBluetoothSpp({
      macAddress: printer.bt_mac_address,
      dataBase64,
    });
    return { via: "native_bt" };
  }

  // Web browser path
  if (printer.connection_type === "BLUETOOTH_SPP") {
    if (options.allowBrowserFallback) {
      printCanvasViaBrowserFallback(canvas);
      return { via: "browser_fallback" };
    }
    throw new Error("Bluetooth SPP printing requires the Android POS app");
  }

  if (!printer.ip_address) {
    throw new Error("Printer IP address missing");
  }

  let resp: Response;
  const printProxyBase =
    useSyncStore.getState().connectionMode === "hub"
      ? getActiveApiBaseUrl() || BRIDGE_BASE_URL
      : BRIDGE_BASE_URL;
  try {
    resp = await fetch(`${printProxyBase}/print-tcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ip: printer.ip_address,
        port: printer.tcp_port || 9100,
        data_base64: dataBase64,
        timeout_ms: 3500,
      }),
      signal: AbortSignal.timeout(4500),
    });
  } catch {
    if (options.allowBrowserFallback) {
      printCanvasViaBrowserFallback(canvas);
      return { via: "browser_fallback" };
    }
    throw new Error(
      useSyncStore.getState().connectionMode === "hub"
        ? `Local Hub (${printProxyBase}) LAN print proxy unreachable`
        : "PC Print Bridge (127.0.0.1:9101) is offline",
    );
  }

  if (!resp.ok) {
    const body = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `PC Print Bridge error (${resp.status})`);
  }
  return { via: "pc_bridge" };
}

async function executeAndRecordJob(params: {
  printer: Printer;
  jobType: PrintJobType;
  referenceId: string;
  render: () => Promise<{ canvas: HTMLCanvasElement; bytes: Uint8Array }>;
  allowBrowserFallback: boolean;
}): Promise<void> {
  const { printer, jobType, referenceId, render, allowBrowserFallback } = params;
  const runOnce = async (existingJobId?: string, attempt = 1) => {
    const canLogRemote =
      useSyncStore.getState().isOnline &&
      (typeof navigator === "undefined" || navigator.onLine !== false);
    try {
      const { canvas, bytes } = await render();
      await sendEscPosToPrinter(printer, canvas, bytes, { allowBrowserFallback });
      if (canLogRemote) {
        if (existingJobId) {
          await printJobApi.update(existingJobId, {
            status: "SENT",
            error_message: null,
            attempts: attempt,
          });
        } else {
          await printJobApi.create({
            printer_id: printer.id,
            job_type: jobType,
            reference_id: referenceId,
            status: "SENT",
            attempts: 1,
          });
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Print dispatch failed";
      let loggedJobId = existingJobId;
      if (canLogRemote) {
        try {
          if (existingJobId) {
            await printJobApi.update(existingJobId, {
              status: "FAILED",
              error_message: message,
              attempts: attempt,
            });
          } else {
            const created = await printJobApi.create({
              printer_id: printer.id,
              job_type: jobType,
              reference_id: referenceId,
              status: "FAILED",
              error_message: message,
              attempts: 1,
            });
            loggedJobId = created.id;
          }
        } catch {
          // Ignore logging failure so UI stays non-blocking
        }
      }

      usePosStore.getState().addPrintAlert({
        jobId: loggedJobId,
        printerName: printer.name,
        jobType,
        message,
        retryPayload: () => runOnce(loggedJobId, attempt + 1),
      });
    }
  };

  await runOnce();
}

export async function dispatchKotPrintJobs(params: {
  orderId: string;
  orderNumber: string;
  tableNames: string[];
  waiterName: string;
  createdAtIso: string;
  itemsByStation: Partial<Record<Station, KotRenderItem[]>>;
  isVoid?: boolean;
}): Promise<void> {
  const branchId = usePosStore.getState().activeBranchId;
  const printers = await fetchPrintersWithOfflineFallback(branchId);

  const stations = Object.keys(params.itemsByStation) as Station[];
  for (const station of stations) {
    const items = params.itemsByStation[station];
    if (!items || items.length === 0) continue;

    const matchingPrinters = printers.filter(
      (p) => p.is_active && (p.role === station || p.role === "ALL_KOT"),
    );

    for (const printer of matchingPrinters) {
      await executeAndRecordJob({
        printer,
        jobType: params.isVoid ? "VOID_KOT" : "KOT",
        referenceId: params.orderId,
        allowBrowserFallback: false,
        render: async () => {
          const canvas = await renderKotCanvas({
            orderNumber: params.orderNumber,
            tableNames: params.tableNames,
            waiterName: params.waiterName,
            createdAtIso: params.createdAtIso,
            stationLabel: station,
            items,
            paperWidthMm: printer.paper_width_mm,
            isVoid: params.isVoid,
          });
          const bytes = encodeCanvasToEscPos(canvas, {
            autoCut: printer.auto_cut,
            openCashDrawer: false,
          });
          return { canvas, bytes };
        },
      });
    }
  }
}

export async function dispatchReceiptPrint(params: {
  bill: Bill;
  tenantName: string;
  branch?: Branch | null;
  tableNames: string[];
  openCashDrawer: boolean;
}): Promise<void> {
  const branchId = usePosStore.getState().activeBranchId;
  const printers = await fetchPrintersWithOfflineFallback(branchId);

  const receiptPrinters = printers.filter((p) => p.is_active && p.role === "RECEIPT");
  const buildCanvas = async (widthMm: 58 | 80) =>
    renderReceiptCanvas({
      bill: params.bill,
      tenantName: params.tenantName,
      branchName: params.branch?.name || "Main Branch",
      branchAddress: params.branch?.address,
      branchPhone: params.branch?.phone,
      tableNames: params.tableNames,
      paperWidthMm: widthMm,
    });

  if (receiptPrinters.length === 0) {
    const canvas = await buildCanvas(80);
    printCanvasViaBrowserFallback(canvas);
    return;
  }

  for (const printer of receiptPrinters) {
    await executeAndRecordJob({
      printer,
      jobType: "RECEIPT",
      referenceId: params.bill.id,
      allowBrowserFallback: true,
      render: async () => {
        const canvas = await buildCanvas(printer.paper_width_mm);
        const bytes = encodeCanvasToEscPos(canvas, {
          autoCut: printer.auto_cut,
          openCashDrawer: params.openCashDrawer && printer.open_cash_drawer,
        });
        return { canvas, bytes };
      },
    });
  }
}

export async function dispatchZReportPrint(params: {
  report: ShiftReport;
  branchName: string;
  operatorName: string;
}): Promise<void> {
  const branchId = usePosStore.getState().activeBranchId;
  const printers = await fetchPrintersWithOfflineFallback(branchId);

  const receiptPrinters = printers.filter((p) => p.is_active && p.role === "RECEIPT");
  const buildCanvas = async (widthMm: 58 | 80) =>
    renderZReportCanvas({
      report: params.report,
      branchName: params.branchName,
      operatorName: params.operatorName,
      paperWidthMm: widthMm,
    });

  if (receiptPrinters.length === 0) {
    const canvas = await buildCanvas(80);
    printCanvasViaBrowserFallback(canvas);
    return;
  }

  for (const printer of receiptPrinters) {
    await executeAndRecordJob({
      printer,
      jobType: "Z_REPORT",
      referenceId: params.report.shift.id,
      allowBrowserFallback: true,
      render: async () => {
        const canvas = await buildCanvas(printer.paper_width_mm);
        const bytes = encodeCanvasToEscPos(canvas, {
          autoCut: printer.auto_cut,
          openCashDrawer: false,
        });
        return { canvas, bytes };
      },
    });
  }
}
