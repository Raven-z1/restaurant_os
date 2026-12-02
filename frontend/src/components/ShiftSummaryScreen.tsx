import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Calculator, Calendar, CheckCircle2, Lock, Printer, Unlock } from "lucide-react";

import { ApiError, branchApi, shiftApi } from "../lib/api";
import {
  formatMMK,
  formatYangonDateTime,
  getTodayYangonDate,
  toAmount,
  toFixedMoney,
} from "../lib/format";
import { dispatchZReportPrint } from "../lib/printing/printDispatcher";
import { usePosStore } from "../store/usePosStore";
import type { ShiftReport } from "../types/pos";

export function ShiftSummaryScreen() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const user = usePosStore((s) => s.user);
  const queryClient = useQueryClient();

  const [openingCash, setOpeningCash] = useState("50000");
  const [countedCash, setCountedCash] = useState("");
  const [summaryDate, setSummaryDate] = useState(() => getTodayYangonDate());
  const [error, setError] = useState<string | null>(null);
  const [closedReportSuccess, setClosedReportSuccess] = useState<string | null>(null);
  const [lastClosedReport, setLastClosedReport] = useState<ShiftReport | null>(null);

  const branchesQuery = useQuery({
    queryKey: ["branches"],
    queryFn: branchApi.list,
  });
  const activeBranchName =
    branchesQuery.data?.find((b) => b.id === activeBranchId)?.name || "Branch";

  const currentShiftQuery = useQuery({
    queryKey: ["shift-current", activeBranchId],
    queryFn: shiftApi.getCurrent,
    enabled: Boolean(activeBranchId),
  });

  const shiftsHistoryQuery = useQuery({
    queryKey: ["shifts-list", activeBranchId],
    queryFn: shiftApi.list,
    enabled: Boolean(activeBranchId),
  });

  const dailySummaryQuery = useQuery({
    queryKey: ["daily-summary", activeBranchId, summaryDate],
    queryFn: () => shiftApi.dailySummary(summaryDate),
    enabled: Boolean(activeBranchId),
  });

  const openShiftMutation = useMutation({
    mutationFn: () => shiftApi.open(toFixedMoney(toAmount(openingCash))),
    onSuccess: async () => {
      setError(null);
      setClosedReportSuccess(null);
      await queryClient.invalidateQueries({ queryKey: ["shift-current"] });
      await queryClient.invalidateQueries({ queryKey: ["shifts-list"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to open shift");
    },
  });

  const closeShiftMutation = useMutation({
    mutationFn: (shiftId: string) =>
      shiftApi.close(shiftId, toFixedMoney(toAmount(countedCash))),
    onSuccess: async (report) => {
      setError(null);
      setCountedCash("");
      setLastClosedReport(report);
      setClosedReportSuccess(
        `Shift closed. Expected ${formatMMK(report.shift.expected_cash)}, Counted ${formatMMK(
          report.shift.counted_cash,
        )}, Variance ${formatMMK(report.shift.variance)}.`,
      );
      void dispatchZReportPrint({
        report,
        branchName: activeBranchName,
        operatorName: user?.full_name || "Cashier",
      });
      await queryClient.invalidateQueries({ queryKey: ["shift-current"] });
      await queryClient.invalidateQueries({ queryKey: ["shifts-list"] });
      await queryClient.invalidateQueries({ queryKey: ["daily-summary"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to close shift");
    },
  });

  if (!activeBranchId) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-8 text-center dark:border-zinc-800 dark:bg-[#161A1E]">
        <p className="text-base font-semibold">Select a branch in the header to view shifts.</p>
      </div>
    );
  }

  const currentReport = currentShiftQuery.data;
  const expectedCashPreview = currentReport ? toAmount(currentReport.shift.expected_cash) : 0;
  const variancePreview =
    countedCash.trim() !== "" ? toAmount(countedCash) - expectedCashPreview : null;

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </div>
      )}

      {closedReportSuccess && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-100">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-5 w-5 text-emerald-600" />
            <span>{closedReportSuccess}</span>
          </div>
          {lastClosedReport && (
            <button
              type="button"
              onClick={() =>
                void dispatchZReportPrint({
                  report: lastClosedReport,
                  branchName: activeBranchName,
                  operatorName: user?.full_name || "Cashier",
                })
              }
              className="flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-white px-3 py-1.5 text-xs font-bold text-emerald-900"
            >
              <Printer className="h-3.5 w-3.5" />
              Reprint Z-Report
            </button>
          )}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Active Shift / Z-Report Card */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-base font-bold">
              <Calculator className="h-5 w-5 text-[#047857]" />
              Cash Drawer & Shift Control
            </h2>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                currentReport
                  ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200"
                  : "bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
              }`}
            >
              {currentReport ? "SHIFT OPEN" : "NO ACTIVE SHIFT"}
            </span>
          </div>

          {!currentReport ? (
            <div className="space-y-4">
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                Open a cash drawer shift to bind cash, KBZPay, and WavePay receipts to a Z-Report.
              </p>
              <div>
                <label
                  htmlFor="opening-cash-input"
                  className="mb-1.5 block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
                >
                  Opening Cash Float (MMK)
                </label>
                <input
                  id="opening-cash-input"
                  type="number"
                  min="0"
                  step="500"
                  value={openingCash}
                  onChange={(e) => setOpeningCash(e.target.value)}
                  className="font-mono-num min-h-[44px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm font-semibold dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
              <button
                type="button"
                disabled={openShiftMutation.isPending}
                onClick={() => openShiftMutation.mutate()}
                className="flex min-h-[46px] w-full items-center justify-center gap-2 rounded-lg bg-[#047857] text-sm font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98]"
              >
                <Unlock className="h-4 w-4" />
                {openShiftMutation.isPending ? "Opening..." : "Open Cash Shift"}
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-xs text-zinc-500">
                Opened: {formatYangonDateTime(currentReport.shift.opened_at)} (Yangon Time)
              </p>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-900">
                  <p className="text-zinc-500">Opening Cash</p>
                  <p className="font-mono-num mt-1 text-base font-bold">
                    {formatMMK(currentReport.shift.opening_cash)}
                  </p>
                </div>
                <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-900">
                  <p className="text-zinc-500">Expected Drawer Cash</p>
                  <p className="font-mono-num mt-1 text-base font-bold text-[#047857]">
                    {formatMMK(currentReport.shift.expected_cash)}
                  </p>
                </div>
                <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-900">
                  <p className="text-zinc-500">KBZPay Sales</p>
                  <p className="font-mono-num mt-1 text-sm font-bold">
                    {formatMMK(currentReport.kbzpay_sales)}
                  </p>
                </div>
                <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-900">
                  <p className="text-zinc-500">WavePay Sales</p>
                  <p className="font-mono-num mt-1 text-sm font-bold">
                    {formatMMK(currentReport.wavepay_sales)}
                  </p>
                </div>
              </div>

              <div className="border-t border-zinc-200 pt-4 dark:border-zinc-800">
                <label
                  htmlFor="counted-cash-input"
                  className="mb-1.5 block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
                >
                  Actual Counted Cash in Drawer (MMK)
                </label>
                <input
                  id="counted-cash-input"
                  type="number"
                  min="0"
                  step="100"
                  value={countedCash}
                  onChange={(e) => setCountedCash(e.target.value)}
                  placeholder={`Expected ${formatMMK(currentReport.shift.expected_cash)}`}
                  className="font-mono-num min-h-[44px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm font-semibold dark:border-zinc-700 dark:bg-zinc-900"
                />

                {variancePreview !== null && (
                  <p
                    className={`font-mono-num mt-2 text-xs font-bold ${
                      variancePreview === 0
                        ? "text-emerald-600"
                        : variancePreview > 0
                          ? "text-sky-600"
                          : "text-rose-600"
                    }`}
                  >
                    Variance Preview: {variancePreview > 0 ? "+" : ""}
                    {formatMMK(variancePreview)}
                  </p>
                )}

                <button
                  type="button"
                  disabled={countedCash.trim() === "" || closeShiftMutation.isPending}
                  onClick={() => closeShiftMutation.mutate(currentReport.shift.id)}
                  className="mt-3 flex min-h-[46px] w-full items-center justify-center gap-2 rounded-lg bg-zinc-900 text-sm font-bold text-white transition hover:bg-zinc-800 active:scale-[0.98] disabled:opacity-50 dark:bg-white dark:text-zinc-900"
                >
                  <Lock className="h-4 w-4" />
                  {closeShiftMutation.isPending ? "Closing Shift..." : "Close Shift & Run Z-Report"}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Daily Summary (Asia/Yangon +06:30) */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-base font-bold">
              <Calendar className="h-5 w-5 text-[#047857]" />
              Daily Sales Summary (Asia/Yangon)
            </h2>
            <input
              type="date"
              value={summaryDate}
              onChange={(e) => setSummaryDate(e.target.value)}
              aria-label="Summary date in Yangon timezone"
              className="font-mono-num min-h-[38px] rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
          </div>

          {dailySummaryQuery.data ? (
            <div className="space-y-4">
              <div className="rounded-xl bg-[#047857]/10 p-4 dark:bg-[#047857]/20">
                <p className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                  Total Revenue ({dailySummaryQuery.data.date_yangon})
                </p>
                <p className="font-mono-num mt-1 text-2xl font-bold text-[#047857]">
                  {formatMMK(dailySummaryQuery.data.total_sales)}
                </p>
                <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                  {dailySummaryQuery.data.paid_bill_count} paid bills,{" "}
                  {dailySummaryQuery.data.payment_count} payments,{" "}
                  {dailySummaryQuery.data.voided_item_count} voided items
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <p className="text-zinc-500">Cash</p>
                  <p className="font-mono-num mt-1 text-sm font-bold">
                    {formatMMK(dailySummaryQuery.data.cash_sales)}
                  </p>
                </div>
                <div className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <p className="text-zinc-500">KBZPay</p>
                  <p className="font-mono-num mt-1 text-sm font-bold">
                    {formatMMK(dailySummaryQuery.data.kbzpay_sales)}
                  </p>
                </div>
                <div className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <p className="text-zinc-500">WavePay</p>
                  <p className="font-mono-num mt-1 text-sm font-bold">
                    {formatMMK(dailySummaryQuery.data.wavepay_sales)}
                  </p>
                </div>
                <div className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <p className="text-zinc-500">Card</p>
                  <p className="font-mono-num mt-1 text-sm font-bold">
                    {formatMMK(dailySummaryQuery.data.card_sales)}
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="h-44 animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-800" />
          )}
        </div>
      </div>

      {/* Recent Shifts Table */}
      <div className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]">
        <h3 className="mb-3 text-sm font-bold">Recent Cash Shifts</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-200 text-zinc-500 dark:border-zinc-800">
                <th className="py-2 pr-3">Opened (Yangon)</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Opening</th>
                <th className="py-2 pr-3">Expected</th>
                <th className="py-2 pr-3">Counted</th>
                <th className="py-2 pr-3">Variance</th>
                <th className="py-2 pr-3">KBZPay</th>
                <th className="py-2">WavePay</th>
              </tr>
            </thead>
            <tbody>
              {(shiftsHistoryQuery.data ?? []).map((s) => (
                <tr
                  key={s.id}
                  className="border-b border-zinc-100 last:border-b-0 dark:border-zinc-800/70"
                >
                  <td className="py-2.5 pr-3">{formatYangonDateTime(s.opened_at)}</td>
                  <td className="py-2.5 pr-3">
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                        s.status === "OPEN"
                          ? "bg-emerald-100 text-emerald-900"
                          : "bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200"
                      }`}
                    >
                      {s.status}
                    </span>
                  </td>
                  <td className="font-mono-num py-2.5 pr-3">{formatMMK(s.opening_cash)}</td>
                  <td className="font-mono-num py-2.5 pr-3">{formatMMK(s.expected_cash)}</td>
                  <td className="font-mono-num py-2.5 pr-3">
                    {s.counted_cash !== null ? formatMMK(s.counted_cash) : "-"}
                  </td>
                  <td className="font-mono-num py-2.5 pr-3 font-semibold">
                    {s.variance !== null ? formatMMK(s.variance) : "-"}
                  </td>
                  <td className="font-mono-num py-2.5 pr-3">{formatMMK(s.total_kbzpay)}</td>
                  <td className="font-mono-num py-2.5">{formatMMK(s.total_wavepay)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
