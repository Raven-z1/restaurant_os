import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Bluetooth,
  CheckCircle2,
  Eye,
  Network,
  Plus,
  Printer as PrinterIcon,
  RefreshCw,
  Trash2,
  Wifi,
} from "lucide-react";

import { ApiError, printJobApi, printerApi } from "../lib/api";
import { formatYangonDateTime } from "../lib/format";
import {
  renderKotCanvas,
  renderReceiptCanvas,
  renderZReportCanvas,
} from "../lib/printing/canvasRenderer";
import {
  analyzeEscPosCanvas,
  type EscPosDiagnostics,
} from "../lib/printing/escposEncoder";
import {
  isAndroidNative,
  ThermalPrinter,
  type PairedBluetoothDevice,
} from "../lib/printing/nativePrinter";
import {
  checkLanPrinterOnline,
  printCanvasViaBrowserFallback,
  sendEscPosToPrinter,
} from "../lib/printing/printDispatcher";
import { usePosStore } from "../store/usePosStore";
import type {
  Bill,
  Printer,
  PrinterConnectionType,
  PrinterRole,
  ShiftReport,
} from "../types/pos";

type PreviewTemplate = "KOT" | "VOID_KOT" | "RECEIPT" | "Z_REPORT";

const SAMPLE_BILL: Bill = {
  id: "00000000-0000-0000-0000-000000000001",
  tenant_id: "00000000-0000-0000-0000-000000000001",
  branch_id: "00000000-0000-0000-0000-000000000001",
  session_id: "00000000-0000-0000-0000-000000000001",
  bill_number: "BILL-0042",
  subtotal: "14500.00",
  discount_amount: "0.00",
  service_charge: "1450.00",
  tax_amount: "725.00",
  grand_total: "16675.00",
  paid_total: "17000.00",
  balance_due: "0.00",
  status: "PAID",
  split_type: "FULL",
  created_at: new Date().toISOString(),
  paid_at: new Date().toISOString(),
  items: [
    {
      id: "1",
      bill_id: "1",
      order_item_id: null,
      description: "Mohinga Special (မုန့်ဟင်းခါး ရှယ်)",
      quantity: 2,
      line_total: "9000.00",
    },
    {
      id: "2",
      bill_id: "1",
      order_item_id: null,
      description: "Tea Leaf Salad (လက်ဖက်သုပ်)",
      quantity: 1,
      line_total: "5500.00",
    },
  ],
  payments: [
    {
      id: "p1",
      tenant_id: "t1",
      branch_id: "b1",
      bill_id: "1",
      shift_id: null,
      client_uuid: null,
      method: "CASH",
      amount: "10000.00",
      reference_no: null,
      received_by: "u1",
      created_at: new Date().toISOString(),
    },
    {
      id: "p2",
      tenant_id: "t1",
      branch_id: "b1",
      bill_id: "1",
      shift_id: null,
      client_uuid: null,
      method: "KBZPAY",
      amount: "7000.00",
      reference_no: "KBZ-882419",
      received_by: "u1",
      created_at: new Date().toISOString(),
    },
  ],
};

const SAMPLE_Z_REPORT: ShiftReport = {
  shift: {
    id: "s1",
    tenant_id: "t1",
    branch_id: "b1",
    opened_by: "u1",
    closed_by: "u1",
    opening_cash: "50000.00",
    expected_cash: "145000.00",
    counted_cash: "145000.00",
    variance: "0.00",
    total_kbzpay: "68500.00",
    total_wavepay: "24000.00",
    total_card: "0.00",
    status: "CLOSED",
    opened_at: new Date(Date.now() - 8 * 3600 * 1000).toISOString(),
    closed_at: new Date().toISOString(),
  },
  cash_sales: "95000.00",
  kbzpay_sales: "68500.00",
  wavepay_sales: "24000.00",
  card_sales: "0.00",
  total_sales: "187500.00",
  payment_count: 19,
  voided_item_count: 1,
};

export function PrinterSettingsPage() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const tenantName = usePosStore((s) => s.tenantName) || "Golden Lotus Bistro";
  const queryClient = useQueryClient();

  // Form state
  const [name, setName] = useState("");
  const [connType, setConnType] = useState<PrinterConnectionType>("LAN_TCP");
  const [ipAddress, setIpAddress] = useState("192.168.1.201");
  const [tcpPort, setTcpPort] = useState("9100");
  const [btMac, setBtMac] = useState("");
  const [btName, setBtName] = useState("");
  const [paperWidthMm, setPaperWidthMm] = useState<58 | 80>(80);
  const [role, setRole] = useState<PrinterRole>("KITCHEN");
  const [autoCut, setAutoCut] = useState(true);
  const [openDrawer, setOpenDrawer] = useState(false);

  // Paired BT & Bridge status
  const [pairedBt, setPairedBt] = useState<PairedBluetoothDevice[]>([]);
  const [bridgeOnline, setBridgeOnline] = useState<boolean | null>(null);
  const [pingResults, setPingResults] = useState<Record<string, boolean>>({});
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Sandbox Preview state
  const [previewWidthMm, setPreviewWidthMm] = useState<58 | 80>(80);
  const [previewTemplate, setPreviewTemplate] = useState<PreviewTemplate>("KOT");
  const [previewUrl, setPreviewUrl] = useState<string>("");
  const [previewDiag, setPreviewDiag] = useState<EscPosDiagnostics | null>(null);
  const [previewCanvas, setPreviewCanvas] = useState<HTMLCanvasElement | null>(null);
  const [previewBytes, setPreviewBytes] = useState<Uint8Array | null>(null);

  const printersQuery = useQuery({
    queryKey: ["printers", activeBranchId],
    queryFn: () => printerApi.list(false),
    enabled: Boolean(activeBranchId),
  });

  const jobsQuery = useQuery({
    queryKey: ["print-jobs", activeBranchId],
    queryFn: printJobApi.list,
    enabled: Boolean(activeBranchId),
  });

  const checkBridgeHealth = async () => {
    if (isAndroidNative()) {
      setBridgeOnline(true);
      return;
    }
    try {
      const resp = await fetch("http://127.0.0.1:9101/health", {
        signal: AbortSignal.timeout(1500),
      });
      setBridgeOnline(resp.ok);
    } catch {
      setBridgeOnline(false);
    }
  };

  useEffect(() => {
    void checkBridgeHealth();
  }, []);

  useEffect(() => {
    let active = true;
    const renderPreview = async () => {
      try {
        let canvas: HTMLCanvasElement;
        if (previewTemplate === "KOT" || previewTemplate === "VOID_KOT") {
          canvas = await renderKotCanvas({
            orderNumber: "ORD-0042",
            tableNames: ["T-01", "T-02"],
            waiterName: "Ko Min Khant",
            createdAtIso: new Date().toISOString(),
            stationLabel: "KITCHEN",
            paperWidthMm: previewWidthMm,
            isVoid: previewTemplate === "VOID_KOT",
            items: [
              {
                name: "Mohinga Special (မုန့်ဟင်းခါး ရှယ်)",
                quantity: 2,
                modifiers: ["Extra Spicy", "Pe Kyaw Fritter (ပဲကြော်)"],
                notes: "အစပ်လျော့ပေးပါ နံနံပင်မထည့်ပါ",
                voidReason: previewTemplate === "VOID_KOT" ? "Guest changed mind" : null,
              },
              {
                name: "Shan Noodles (ရှမ်းခေါက်ဆွဲ)",
                quantity: 1,
                modifiers: ["Boiled Egg (ကြက်ဥပြုတ်)"],
                notes: "No peanuts",
                voidReason: null,
              },
            ],
          });
        } else if (previewTemplate === "RECEIPT") {
          canvas = await renderReceiptCanvas({
            bill: SAMPLE_BILL,
            tenantName,
            branchName: "Main Yangon",
            branchAddress: "No. 48, Sayar San Road, Bahan, Yangon",
            branchPhone: "+95 9 42100 8821",
            tableNames: ["T-01"],
            paperWidthMm: previewWidthMm,
          });
        } else {
          canvas = await renderZReportCanvas({
            report: SAMPLE_Z_REPORT,
            branchName: "Main Yangon",
            operatorName: "Ma Hsu Myat",
            paperWidthMm: previewWidthMm,
          });
        }

        const analyzed = analyzeEscPosCanvas(canvas, {
          autoCut: true,
          openCashDrawer: previewTemplate === "RECEIPT",
        });
        if (!active) return;
        setPreviewCanvas(canvas);
        setPreviewBytes(analyzed.bytes);
        setPreviewUrl(analyzed.monochromeDataUrl);
        setPreviewDiag(analyzed.diagnostics);
      } catch (err) {
        if (active) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to render preview");
        }
      }
    };
    void renderPreview();
    return () => {
      active = false;
    };
  }, [previewTemplate, previewWidthMm, tenantName]);

  const createPrinterMutation = useMutation({
    mutationFn: () =>
      printerApi.create({
        name: name.trim(),
        connection_type: connType,
        ip_address: connType === "LAN_TCP" ? ipAddress.trim() : null,
        tcp_port: Number(tcpPort) || 9100,
        bt_mac_address: connType === "BLUETOOTH_SPP" ? btMac.trim() : null,
        bt_device_name: connType === "BLUETOOTH_SPP" ? btName.trim() || null : null,
        paper_width_mm: paperWidthMm,
        role,
        auto_cut: autoCut,
        open_cash_drawer: openDrawer,
      }),
    onSuccess: async () => {
      setName("");
      setErrorMessage(null);
      setStatusMessage("Printer saved.");
      await queryClient.invalidateQueries({ queryKey: ["printers"] });
    },
    onError: (err) => {
      setErrorMessage(err instanceof ApiError ? err.message : "Failed to save printer");
    },
  });

  const togglePrinterMutation = useMutation({
    mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) =>
      printerApi.update(id, { is_active: isActive }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["printers"] });
    },
  });

  const deletePrinterMutation = useMutation({
    mutationFn: (id: string) => printerApi.delete(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["printers"] });
    },
  });

  const handleScanBluetooth = async () => {
    setErrorMessage(null);
    if (!isAndroidNative()) {
      setStatusMessage("Paired Bluetooth discovery runs on the Android POS APK. Enter MAC manually on Web.");
      return;
    }
    try {
      const res = await ThermalPrinter.listPairedBluetooth();
      setPairedBt(res.devices ?? []);
      setStatusMessage(`Found ${res.devices?.length ?? 0} paired Bluetooth device(s).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Bluetooth scan failed");
    }
  };

  const handlePingPrinter = async (printer: Printer) => {
    if (!printer.ip_address) return;
    const res = await checkLanPrinterOnline(printer.ip_address, printer.tcp_port);
    setPingResults((prev) => ({ ...prev, [printer.id]: res.online }));
    setStatusMessage(
      res.online
        ? `${printer.name} (${printer.ip_address}:${printer.tcp_port}) is ONLINE.`
        : `${printer.name} unreachable (${res.via}).`,
    );
  };

  const handleTestPrint = async (printer?: Printer) => {
    if (!previewCanvas || !previewBytes) return;
    setErrorMessage(null);
    setStatusMessage(null);
    if (!printer) {
      printCanvasViaBrowserFallback(previewCanvas);
      setStatusMessage("Opened browser print dialog for preview canvas.");
      return;
    }
    try {
      const result = await sendEscPosToPrinter(printer, previewCanvas, previewBytes, {
        allowBrowserFallback: true,
      });
      setStatusMessage(`Sent test ${previewTemplate} to ${printer.name} via ${result.via}.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Test print failed");
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="flex items-center gap-2.5">
          <PrinterIcon className="h-5 w-5 text-[#047857]" />
          <div>
            <h2 className="text-base font-bold">Thermal Printers & Myanmar Bitmap Sandbox</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              1-bit monochrome GS v 0 rasterization with 160px strip chunking
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${
              bridgeOnline
                ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200"
                : "bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200"
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            {isAndroidNative()
              ? "Android Native Plugin Ready"
              : bridgeOnline
                ? "PC Bridge Online (127.0.0.1:9101)"
                : "PC Bridge Offline (Browser Print Fallback)"}
          </span>
          <button
            type="button"
            onClick={() => void checkBridgeHealth()}
            className="min-h-[36px] rounded-lg border border-zinc-300 px-2.5 text-xs font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {errorMessage && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {errorMessage}
        </div>
      )}

      {statusMessage && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-100">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          {statusMessage}
        </div>
      )}

      <div className="grid gap-6 xl:grid-cols-[420px_1fr]">
        {/* Left: Printer Registration + Configured Printers */}
        <div className="space-y-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createPrinterMutation.mutate();
            }}
            className="space-y-3.5 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
          >
            <h3 className="text-sm font-bold">Add Thermal Printer</h3>

            <div>
              <label className="mb-1 block text-xs font-semibold">Printer Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Bar LAN 80mm"
                className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-xs font-semibold">Connection</label>
                <select
                  value={connType}
                  onChange={(e) => setConnType(e.target.value as PrinterConnectionType)}
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <option value="LAN_TCP">LAN TCP (9100)</option>
                  <option value="BLUETOOTH_SPP">Bluetooth SPP</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold">Role / Station</label>
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value as PrinterRole)}
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <option value="KITCHEN">KITCHEN</option>
                  <option value="BAR">BAR</option>
                  <option value="ALL_KOT">ALL_KOT</option>
                  <option value="RECEIPT">RECEIPT</option>
                </select>
              </div>
            </div>

            {connType === "LAN_TCP" ? (
              <div className="grid grid-cols-[1fr_100px] gap-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold">LAN IP Address</label>
                  <input
                    type="text"
                    required
                    value={ipAddress}
                    onChange={(e) => setIpAddress(e.target.value)}
                    placeholder="192.168.1.201"
                    className="font-mono-num min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold">Port</label>
                  <input
                    type="number"
                    min="1"
                    max="65535"
                    value={tcpPort}
                    onChange={(e) => setTcpPort(e.target.value)}
                    className="font-mono-num min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-semibold">Bluetooth MAC Address</label>
                  <button
                    type="button"
                    onClick={() => void handleScanBluetooth()}
                    className="flex items-center gap-1 text-xs font-semibold text-[#047857] hover:underline"
                  >
                    <Bluetooth className="h-3.5 w-3.5" />
                    Pick Paired BT
                  </button>
                </div>
                {pairedBt.length > 0 && (
                  <div className="space-y-1 rounded-lg border border-zinc-200 p-2 dark:border-zinc-700">
                    {pairedBt.map((dev) => (
                      <button
                        key={dev.macAddress}
                        type="button"
                        onClick={() => {
                          setBtMac(dev.macAddress);
                          setBtName(dev.name);
                        }}
                        className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <span className="font-semibold">{dev.name}</span>
                        <span className="font-mono-num text-zinc-500">{dev.macAddress}</span>
                      </button>
                    ))}
                  </div>
                )}
                <input
                  type="text"
                  required
                  value={btMac}
                  onChange={(e) => setBtMac(e.target.value)}
                  placeholder="00:11:22:33:44:55"
                  className="font-mono-num min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
                <input
                  type="text"
                  value={btName}
                  onChange={(e) => setBtName(e.target.value)}
                  placeholder="Device name (optional)"
                  className="min-h-[38px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
            )}

            <div className="grid grid-cols-3 gap-2 pt-1 text-xs">
              <div>
                <label className="mb-1 block font-semibold">Paper Width</label>
                <select
                  value={paperWidthMm}
                  onChange={(e) => setPaperWidthMm(Number(e.target.value) as 58 | 80)}
                  className="min-h-[38px] w-full rounded-lg border border-zinc-300 bg-white px-2 dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <option value={80}>80mm (576px)</option>
                  <option value={58}>58mm (384px)</option>
                </select>
              </div>
              <label className="flex items-center gap-2 pt-5 font-semibold">
                <input
                  type="checkbox"
                  checked={autoCut}
                  onChange={(e) => setAutoCut(e.target.checked)}
                />
                Auto Cut
              </label>
              <label className="flex items-center gap-2 pt-5 font-semibold">
                <input
                  type="checkbox"
                  checked={openDrawer}
                  onChange={(e) => setOpenDrawer(e.target.checked)}
                />
                Cash Drawer
              </label>
            </div>

            <button
              type="submit"
              disabled={createPrinterMutation.isPending}
              className="flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#047857] text-xs font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98]"
            >
              <Plus className="h-4 w-4" />
              Save Printer
            </button>
          </form>

          {/* Registered Branch Printers */}
          <div className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="text-sm font-bold">
              Configured Printers ({printersQuery.data?.length ?? 0})
            </h3>
            {(printersQuery.data ?? []).map((p) => {
              const onlineState = pingResults[p.id];
              return (
                <div
                  key={p.id}
                  className="space-y-2 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-1.5">
                        {p.connection_type === "LAN_TCP" ? (
                          <Network className="h-4 w-4 text-[#047857]" />
                        ) : (
                          <Bluetooth className="h-4 w-4 text-sky-600" />
                        )}
                        <span className="text-sm font-bold">{p.name}</span>
                      </div>
                      <p className="font-mono-num mt-0.5 text-xs text-zinc-500">
                        {p.connection_type === "LAN_TCP"
                          ? `${p.ip_address}:${p.tcp_port}`
                          : p.bt_mac_address}{" "}
                        | {p.paper_width_mm}mm | {p.role}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        togglePrinterMutation.mutate({ id: p.id, isActive: !p.is_active })
                      }
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                        p.is_active
                          ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200"
                          : "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                      }`}
                    >
                      {p.is_active ? "Active" : "Paused"}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-1.5">
                      {p.connection_type === "LAN_TCP" && (
                        <button
                          type="button"
                          onClick={() => void handlePingPrinter(p)}
                          className="flex min-h-[32px] items-center gap-1 rounded-md border border-zinc-300 px-2.5 text-[11px] font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                        >
                          <Wifi className="h-3 w-3" />
                          {onlineState === undefined
                            ? "Ping"
                            : onlineState
                              ? "Online"
                              : "Offline"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleTestPrint(p)}
                        className="min-h-[32px] rounded-md bg-zinc-900 px-2.5 text-[11px] font-semibold text-white dark:bg-white dark:text-zinc-900"
                      >
                        Test Print Preview
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => deletePrinterMutation.mutate(p.id)}
                      className="rounded p-1.5 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                      aria-label={`Delete ${p.name}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right: Print Preview Sandbox */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800">
            <div className="flex items-center gap-2">
              <Eye className="h-5 w-5 text-[#047857]" />
              <div>
                <h3 className="text-sm font-bold">Print Preview Sandbox (1-Bit Monochrome)</h3>
                <p className="text-xs text-zinc-500">
                  Verify stacked Burmese glyph clarity and GS v 0 strip slicing before printing
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleTestPrint()}
              className="min-h-[36px] rounded-lg border border-zinc-300 px-3 text-xs font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              Browser Print Test
            </button>
          </div>

          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1.5">
              {(["KOT", "VOID_KOT", "RECEIPT", "Z_REPORT"] as const).map((tpl) => (
                <button
                  key={tpl}
                  type="button"
                  onClick={() => setPreviewTemplate(tpl)}
                  className={`min-h-[36px] rounded-lg px-3 text-xs font-bold transition ${
                    previewTemplate === tpl
                      ? "bg-[#047857] text-white"
                      : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                  }`}
                >
                  {tpl.replace("_", " ")}
                </button>
              ))}
            </div>

            <div className="flex gap-1.5 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
              {([58, 80] as const).map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => setPreviewWidthMm(w)}
                  className={`font-mono-num min-h-[32px] rounded-md px-3 text-xs font-bold ${
                    previewWidthMm === w
                      ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-700 dark:text-white"
                      : "text-zinc-500"
                  }`}
                >
                  {w}mm ({w === 58 ? "384px" : "576px"})
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-5 lg:grid-cols-[1fr_280px]">
            <div className="flex max-h-[540px] justify-center overflow-auto rounded-xl border border-zinc-300 bg-zinc-200/70 p-4 dark:border-zinc-700 dark:bg-zinc-900">
              {previewUrl ? (
                <img
                  src={previewUrl}
                  alt="1-bit thermal preview"
                  style={{ width: previewWidthMm === 58 ? 320 : 420, height: "auto" }}
                  className="self-start border border-zinc-400 bg-white shadow-md"
                />
              ) : (
                <div className="py-12 text-xs text-zinc-500">Rendering bitmap...</div>
              )}
            </div>

            {previewDiag && (
              <div className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50 p-4 text-xs dark:border-zinc-800 dark:bg-zinc-900/60">
                <h4 className="font-bold uppercase tracking-wider text-zinc-500">
                  ESC/POS Buffer Diagnostics
                </h4>
                <div className="space-y-2">
                  <div className="flex justify-between">
                    <span className="text-zinc-500">Width</span>
                    <span className="font-mono-num font-bold">
                      {previewDiag.widthPx}px ({previewDiag.bytesPerRow} B/row)
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-500">Height</span>
                    <span className="font-mono-num font-bold">{previewDiag.heightPx}px</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-500">GS v 0 Strips</span>
                    <span className="font-mono-num font-bold">{previewDiag.stripCount}</span>
                  </div>
                  <div>
                    <span className="text-zinc-500">Strip Heights (max 160px)</span>
                    <p className="font-mono-num mt-0.5 font-semibold">
                      [{previewDiag.stripHeights.join(", ")}]
                    </p>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-500">Total Payload</span>
                    <span className="font-mono-num font-bold">
                      {previewDiag.totalBytes.toLocaleString()} bytes
                    </span>
                  </div>
                  <div>
                    <span className="text-zinc-500">Header Hex</span>
                    <p className="font-mono-num mt-1 break-all rounded bg-zinc-200/80 p-2 text-[11px] dark:bg-zinc-800">
                      {previewDiag.headerHex}
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Print Jobs Log */}
      <div className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-bold">Recent Print Jobs ({jobsQuery.data?.length ?? 0})</h3>
          <button
            type="button"
            onClick={() => void jobsQuery.refetch()}
            className="flex items-center gap-1 text-xs font-semibold text-[#047857] hover:underline"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-200 text-zinc-500 dark:border-zinc-800">
                <th className="py-2 pr-3">Time (Yangon)</th>
                <th className="py-2 pr-3">Job Type</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Attempts</th>
                <th className="py-2">Error</th>
              </tr>
            </thead>
            <tbody>
              {(jobsQuery.data ?? []).slice(0, 20).map((job) => (
                <tr
                  key={job.id}
                  className="border-b border-zinc-100 last:border-b-0 dark:border-zinc-800/60"
                >
                  <td className="py-2 pr-3">{formatYangonDateTime(job.created_at)}</td>
                  <td className="font-mono-num py-2 pr-3 font-semibold">{job.job_type}</td>
                  <td className="py-2 pr-3">
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                        job.status === "SENT"
                          ? "bg-emerald-100 text-emerald-900"
                          : job.status === "FAILED"
                            ? "bg-rose-100 text-rose-800"
                            : "bg-amber-100 text-amber-900"
                      }`}
                    >
                      {job.status}
                    </span>
                  </td>
                  <td className="font-mono-num py-2 pr-3">{job.attempts}</td>
                  <td className="py-2 text-rose-600 dark:text-rose-400">
                    {job.error_message || "-"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
