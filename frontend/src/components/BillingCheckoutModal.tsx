import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Banknote,
  CheckCircle2,
  CreditCard,
  Plus,
  Printer,
  Receipt,
  Smartphone,
  Split,
  Trash2,
  X,
} from "lucide-react";

import { ApiError, billApi, branchApi } from "../lib/api";
import { formatMMK, generateClientUuid, toAmount, toFixedMoney } from "../lib/format";
import {
  generateBillOfflineSafe,
  recordPaymentOfflineSafe,
} from "../lib/offline/optimisticPos";
import { dispatchReceiptPrint } from "../lib/printing/printDispatcher";
import { usePosStore } from "../store/usePosStore";
import type { Bill, OrderItem, PaymentMethod, SessionDetail, SplitType } from "../types/pos";

interface PaymentDraftRow {
  rowId: string;
  clientUuid: string;
  method: PaymentMethod;
  amount: string;
  referenceNo: string;
}

interface BillingCheckoutModalProps {
  session: SessionDetail;
  onClose: () => void;
  onSessionSettled: () => void;
}

function getOrderItemUnitPrice(item: OrderItem): number {
  const mods = item.modifiers.reduce((sum, m) => sum + toAmount(m.price_delta_snapshot), 0);
  return toAmount(item.unit_price_snapshot) + mods;
}

export function BillingCheckoutModal({
  session,
  onClose,
  onSessionSettled,
}: BillingCheckoutModalProps) {
  const user = usePosStore((s) => s.user);
  const taxRateDefault = usePosStore((s) => s.taxRateDefault);
  const serviceChargeDefault = usePosStore((s) => s.serviceChargeDefault);
  const tenantName = usePosStore((s) => s.tenantName) || "RestaurantOS";
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const queryClient = useQueryClient();

  const branchesQuery = useQuery({
    queryKey: ["branches"],
    queryFn: async () => {
      try {
        return await branchApi.list();
      } catch {
        return [];
      }
    },
  });
  const activeBranch =
    branchesQuery.data?.find((b) => b.id === activeBranchId) ?? null;

  const [splitMode, setSplitMode] = useState<SplitType>("FULL");
  const [splitCount, setSplitCount] = useState(2);
  const [discountAmount, setDiscountAmount] = useState("0");
  const [serviceRate, setServiceRate] = useState(serviceChargeDefault);
  const [taxRate, setTaxRate] = useState(taxRateDefault);
  const [selectedQtyByItem, setSelectedQtyByItem] = useState<Record<string, number>>({});
  const [activeBillId, setActiveBillId] = useState<string | null>(null);
  const [paymentRows, setPaymentRows] = useState<PaymentDraftRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [settledBanner, setSettledBanner] = useState(false);
  const [mobilePane, setMobilePane] = useState<"split" | "pay">(() =>
    toAmount(session.unbilled_subtotal) <= 0 ? "pay" : "split",
  );

  const billedQtyByItem = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const bill of session.bills) {
      if (bill.status === "VOIDED") continue;
      for (const bi of bill.items) {
        if (bi.order_item_id) {
          counts[bi.order_item_id] = (counts[bi.order_item_id] ?? 0) + bi.quantity;
        }
      }
    }
    return counts;
  }, [session.bills]);

  const unbilledItems = useMemo(() => {
    const list: Array<{ item: OrderItem; remainingQty: number; unitPrice: number }> = [];
    for (const order of session.orders) {
      for (const item of order.items) {
        if (item.status === "VOIDED") continue;
        const remaining = item.quantity - (billedQtyByItem[item.id] ?? 0);
        if (remaining > 0) {
          list.push({
            item,
            remainingQty: remaining,
            unitPrice: getOrderItemUnitPrice(item),
          });
        }
      }
    }
    return list;
  }, [session.orders, billedQtyByItem]);

  const unbilledSubtotal = toAmount(session.unbilled_subtotal);
  const activeBills = session.bills.filter((b) => b.status !== "VOIDED");
  const unpaidBills = activeBills.filter((b) => b.status !== "PAID");

  useEffect(() => {
    if (!activeBillId || !unpaidBills.some((b) => b.id === activeBillId)) {
      const next = unpaidBills[0] ?? activeBills[0] ?? null;
      setActiveBillId(next ? next.id : null);
    }
  }, [activeBillId, unpaidBills, activeBills]);

  const selectedBill: Bill | null =
    activeBills.find((b) => b.id === activeBillId) ?? null;

  useEffect(() => {
    if (selectedBill && selectedBill.status !== "PAID") {
      setPaymentRows([
        {
          rowId: `pay-row-${Date.now()}`,
          clientUuid: generateClientUuid(),
          method: "CASH",
          amount: toAmount(selectedBill.balance_due).toString(),
          referenceNo: "",
        },
      ]);
    } else {
      setPaymentRows([]);
    }
  }, [selectedBill?.id, selectedBill?.balance_due, selectedBill?.status]);

  const previewSubtotal = useMemo(() => {
    if (splitMode === "BY_ITEM") {
      return unbilledItems.reduce((sum, entry) => {
        const qty = selectedQtyByItem[entry.item.id] ?? 0;
        return sum + entry.unitPrice * qty;
      }, 0);
    }
    return unbilledSubtotal;
  }, [splitMode, unbilledItems, selectedQtyByItem, unbilledSubtotal]);

  const previewDiscount = Math.min(Math.max(0, toAmount(discountAmount)), previewSubtotal);
  const previewNet = Math.max(0, previewSubtotal - previewDiscount);
  const previewService = (previewNet * toAmount(serviceRate)) / 100;
  const previewTax = (previewNet * toAmount(taxRate)) / 100;
  const previewGrandTotal = previewNet + previewService + previewTax;

  const refreshSession = async () => {
    await queryClient.invalidateQueries({ queryKey: ["session", session.id] });
    await queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    await queryClient.invalidateQueries({ queryKey: ["shift-current"] });
    await queryClient.invalidateQueries({ queryKey: ["daily-summary"] });
  };

  const generateMutation = useMutation({
    mutationFn: async () => {
      const selectedItems =
        splitMode === "BY_ITEM"
          ? Object.entries(selectedQtyByItem)
              .filter(([, qty]) => qty > 0)
              .map(([order_item_id, quantity]) => ({ order_item_id, quantity }))
          : undefined;
      const res = await generateBillOfflineSafe({
        branchId: activeBranchId ?? session.branch_id,
        session,
        splitType: splitMode,
        selectedItems,
        splitCount: splitMode === "EVENLY" ? splitCount : undefined,
        discountAmount: toFixedMoney(previewDiscount),
        serviceChargeRate: toFixedMoney(toAmount(serviceRate)),
        taxRate: toFixedMoney(toAmount(taxRate)),
        userId: user?.id ?? "",
      });
      return res.bills;
    },
    onSuccess: async (bills) => {
      setError(null);
      setSelectedQtyByItem({});
      setDiscountAmount("0");
      if (bills.length > 0) {
        setActiveBillId(bills[0].id);
        setMobilePane("pay");
      }
      await refreshSession();
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed");
    },
  });

  const voidBillMutation = useMutation({
    mutationFn: (billId: string) => billApi.voidBill(billId),
    onSuccess: async () => {
      setError(null);
      await refreshSession();
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Void failed");
    },
  });

  const payMutation = useMutation({
    mutationFn: async () => {
      if (!selectedBill) throw new Error("Select bill");
      const validRows = paymentRows.filter((r) => toAmount(r.amount) > 0);
      if (validRows.length === 0) {
        throw new Error("Enter payment amount");
      }
      let sessionClosed = false;
      let latestBill = selectedBill;
      const hasCash = validRows.some((r) => r.method === "CASH");
      for (const row of validRows) {
        const res = await recordPaymentOfflineSafe({
          branchId: activeBranchId ?? session.branch_id,
          session,
          bill: latestBill,
          method: row.method,
          amount: toFixedMoney(toAmount(row.amount)),
          referenceNo: row.referenceNo.trim() || null,
          clientUuid: row.clientUuid,
          userId: user?.id ?? "",
        });
        latestBill = res.bill;
        if (res.session_closed) {
          sessionClosed = true;
        }
      }
      return { sessionClosed, latestBill, hasCash };
    },
    onSuccess: async ({ sessionClosed, latestBill, hasCash }) => {
      setError(null);
      if (latestBill.status === "PAID") {
        void dispatchReceiptPrint({
          bill: latestBill,
          tenantName,
          branch: activeBranch,
          tableNames: session.tables.map((t) => t.name),
          openCashDrawer: hasCash,
        });
      }
      await refreshSession();
      if (sessionClosed) {
        setSettledBanner(true);
        window.setTimeout(() => {
          onSessionSettled();
        }, 900);
      }
    },
    onError: (err) => {
      setError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Payment failed",
      );
    },
  });

  const addPaymentRow = () => {
    if (!selectedBill) return;
    const allocated = paymentRows.reduce((s, r) => s + toAmount(r.amount), 0);
    const remaining = Math.max(0, toAmount(selectedBill.balance_due) - allocated);
    setPaymentRows((prev) => [
      ...prev,
      {
        rowId: `pay-row-${Date.now()}-${prev.length}`,
        clientUuid: generateClientUuid(),
        method: "KBZPAY",
        amount: remaining > 0 ? remaining.toString() : "",
        referenceNo: "",
      },
    ]);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-0 backdrop-blur-xs sm:items-center sm:p-4">
      <div className="flex h-[93dvh] w-full max-w-5xl flex-col overflow-hidden rounded-t-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E] sm:h-auto sm:max-h-[90dvh] sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <Receipt className="h-4 w-4 shrink-0 text-[#047857]" />
            <div className="min-w-0">
              <h2 className="truncate text-sm font-bold sm:text-base">
                Checkout ({session.tables.map((t) => t.name).join(" + ")})
              </h2>
              <p className="font-mono-num text-[11px] text-zinc-500">
                Unbilled: {formatMMK(unbilledSubtotal)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Mobile Split / Pay Tabs */}
        <div className="border-b border-zinc-200 px-4 py-2 dark:border-zinc-800 lg:hidden">
          <div className="grid grid-cols-2 gap-1.5 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
            <button
              type="button"
              onClick={() => setMobilePane("split")}
              className={`h-8 rounded-md text-xs font-bold ${
                mobilePane === "split"
                  ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-500"
              }`}
            >
              1. Split ({activeBills.length})
            </button>
            <button
              type="button"
              onClick={() => setMobilePane("pay")}
              className={`h-8 rounded-md text-xs font-bold ${
                mobilePane === "pay"
                  ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-500"
              }`}
            >
              2. Pay ({unpaidBills.length})
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 sm:p-5">
          {settledBanner && (
            <div className="mb-3 flex items-center gap-2 rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-semibold text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-100">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              Settled. Table released.
            </div>
          )}

          {error && (
            <div className="mb-3 rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
              {error}
            </div>
          )}

          <div className="grid gap-5 lg:grid-cols-2">
            {/* Bill Generation & Split Controls */}
            <div className={`${mobilePane === "pay" ? "hidden lg:block" : "block"} space-y-4`}>
              <div className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/50">
                <div className="mb-2.5 flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide">
                    <Split className="h-3.5 w-3.5 text-[#047857]" />
                    Split
                  </h3>
                  <span className="font-mono-num text-xs font-semibold text-zinc-500">
                    {formatMMK(unbilledSubtotal)}
                  </span>
                </div>

                {unbilledSubtotal <= 0 ? (
                  <p className="rounded-lg border border-zinc-200 bg-white p-3 text-xs text-zinc-500 dark:border-zinc-800 dark:bg-[#161A1E]">
                    All items billed. Select a bill to pay.
                  </p>
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-3 gap-1 rounded-lg bg-zinc-200/70 p-1 dark:bg-zinc-800">
                      {(
                        [
                          { id: "FULL", label: "Full" },
                          { id: "BY_ITEM", label: "Items" },
                          { id: "EVENLY", label: "Even" },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setSplitMode(tab.id)}
                          className={`h-8 rounded-md text-xs font-semibold transition ${
                            splitMode === tab.id
                              ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-700 dark:text-white"
                              : "text-zinc-600 dark:text-zinc-300"
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {splitMode === "BY_ITEM" && (
                      <div className="max-h-44 space-y-1.5 overflow-y-auto rounded-lg border border-zinc-200 bg-white p-2 dark:border-zinc-700 dark:bg-[#161A1E]">
                        {unbilledItems.map(({ item, remainingQty, unitPrice }) => {
                          const selectedQty = selectedQtyByItem[item.id] ?? 0;
                          return (
                            <div
                              key={item.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-zinc-100 px-2 py-1.5 text-xs dark:border-zinc-800"
                            >
                              <div className="min-w-0 flex-1">
                                <p className="truncate font-semibold">{item.item_name_snapshot}</p>
                                <p className="font-mono-num text-[11px] text-zinc-500">
                                  {formatMMK(unitPrice)} · {remainingQty} left
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSelectedQtyByItem((prev) => ({
                                      ...prev,
                                      [item.id]: Math.max(0, selectedQty - 1),
                                    }))
                                  }
                                  className="h-7 w-7 rounded border border-zinc-300 font-bold dark:border-zinc-600"
                                >
                                  -
                                </button>
                                <span className="font-mono-num w-5 text-center font-bold">
                                  {selectedQty}
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSelectedQtyByItem((prev) => ({
                                      ...prev,
                                      [item.id]: Math.min(remainingQty, selectedQty + 1),
                                    }))
                                  }
                                  className="h-7 w-7 rounded border border-zinc-300 font-bold dark:border-zinc-600"
                                >
                                  +
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {splitMode === "EVENLY" && (
                      <div>
                        <label className="mb-1 block text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                          Split ways
                        </label>
                        <div className="flex flex-wrap gap-1.5">
                          {[2, 3, 4, 5, 6, 8].map((n) => (
                            <button
                              key={n}
                              type="button"
                              onClick={() => setSplitCount(n)}
                              className={`font-mono-num h-9 min-w-[40px] rounded-lg border px-2.5 text-xs font-bold ${
                                splitCount === n
                                  ? "border-[#047857] bg-[#047857] text-white"
                                  : "border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900"
                              }`}
                            >
                              {n}
                            </button>
                          ))}
                        </div>
                        <p className="font-mono-num mt-1 text-[11px] text-zinc-500">
                          ~{formatMMK(previewGrandTotal / splitCount)} / bill
                        </p>
                      </div>
                    )}

                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <label className="mb-1 block text-[11px] font-semibold text-zinc-500">
                          Disc
                        </label>
                        <input
                          type="number"
                          min="0"
                          value={discountAmount}
                          onChange={(e) => setDiscountAmount(e.target.value)}
                          className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] font-semibold text-zinc-500">
                          Svc %
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.5"
                          value={serviceRate}
                          onChange={(e) => setServiceRate(e.target.value)}
                          className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] font-semibold text-zinc-500">
                          Tax %
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.5"
                          value={taxRate}
                          onChange={(e) => setTaxRate(e.target.value)}
                          className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </div>
                    </div>

                    <div className="space-y-1 rounded-lg border border-zinc-200 bg-white p-2.5 text-xs dark:border-zinc-800 dark:bg-[#161A1E]">
                      <div className="flex justify-between">
                        <span className="text-zinc-500">Subtotal</span>
                        <span className="font-mono-num">{formatMMK(previewSubtotal)}</span>
                      </div>
                      {previewDiscount > 0 && (
                        <div className="flex justify-between text-rose-600">
                          <span>Discount</span>
                          <span className="font-mono-num">-{formatMMK(previewDiscount)}</span>
                        </div>
                      )}
                      <div className="flex justify-between">
                        <span className="text-zinc-500">Svc ({serviceRate}%)</span>
                        <span className="font-mono-num">{formatMMK(previewService)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-zinc-500">Tax ({taxRate}%)</span>
                        <span className="font-mono-num">{formatMMK(previewTax)}</span>
                      </div>
                      <div className="flex justify-between border-t border-zinc-200 pt-1.5 text-sm font-bold dark:border-zinc-700">
                        <span>Total</span>
                        <span className="font-mono-num text-[#047857]">
                          {formatMMK(previewGrandTotal)}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={generateMutation.isPending || previewSubtotal <= 0}
                      onClick={() => generateMutation.mutate()}
                      className="h-11 w-full rounded-xl bg-[#047857] px-4 text-xs font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
                    >
                      {generateMutation.isPending
                        ? "Creating..."
                        : splitMode === "EVENLY"
                          ? `Split ${splitCount} Bills`
                          : "Create Bill"}
                    </button>
                  </div>
                )}
              </div>

              {activeBills.length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                    Bills ({activeBills.length})
                  </h4>
                  <div className="space-y-2">
                    {activeBills.map((bill) => {
                      const isSel = selectedBill?.id === bill.id;
                      return (
                        <div
                          key={bill.id}
                          onClick={() => {
                            setActiveBillId(bill.id);
                            setMobilePane("pay");
                          }}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              setActiveBillId(bill.id);
                              setMobilePane("pay");
                            }
                          }}
                          className={`cursor-pointer rounded-xl border p-3 transition ${
                            isSel
                              ? "border-[#047857] bg-emerald-50/40 dark:border-emerald-500 dark:bg-emerald-950/20"
                              : "border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900/40"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <span className="font-mono-num text-xs font-bold sm:text-sm">
                                {bill.bill_number}
                              </span>
                              <span className="ml-1.5 rounded bg-zinc-200 px-1.5 py-0.5 text-[10px] font-bold dark:bg-zinc-700">
                                {bill.split_type}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void dispatchReceiptPrint({
                                    bill,
                                    tenantName,
                                    branch: activeBranch,
                                    tableNames: session.tables.map((t) => t.name),
                                    openCashDrawer: false,
                                  });
                                }}
                                className="rounded p-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                title="Print"
                              >
                                <Printer className="h-3.5 w-3.5" />
                              </button>
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                  bill.status === "PAID"
                                    ? "bg-emerald-600 text-white"
                                    : bill.status === "PARTIALLY_PAID"
                                      ? "bg-amber-500 text-zinc-950"
                                      : "bg-rose-600 text-white"
                                }`}
                              >
                                {bill.status === "PARTIALLY_PAID" ? "PARTIAL" : bill.status}
                              </span>
                              {bill.status === "UNPAID" && bill.payments.length === 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    voidBillMutation.mutate(bill.id);
                                  }}
                                  className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                                  title="Void"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="mt-1.5 flex items-center justify-between text-xs text-zinc-600 dark:text-zinc-400">
                            <span>
                              Total <strong className="font-mono-num">{formatMMK(bill.grand_total)}</strong>
                            </span>
                            <span>
                              Due <strong className="font-mono-num text-rose-600 dark:text-rose-400">{formatMMK(bill.balance_due)}</strong>
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Mixed Payment Checkout */}
            <div
              className={`${
                mobilePane === "split" ? "hidden lg:block" : "block"
              } rounded-xl border border-zinc-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900/40 sm:p-4`}
            >
              {!selectedBill ? (
                <div className="flex min-h-[220px] flex-col items-center justify-center text-center text-zinc-400">
                  <Receipt className="mb-2 h-7 w-7 opacity-40" />
                  <p className="text-xs font-semibold">Create a bill first</p>
                </div>
              ) : (
                <div className="space-y-3.5">
                  {activeBills.length > 1 && (
                    <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-1 lg:hidden">
                      {activeBills.map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          onClick={() => setActiveBillId(b.id)}
                          className={`font-mono-num h-8 shrink-0 rounded-lg border px-2.5 text-[11px] font-bold ${
                            b.id === selectedBill.id
                              ? "border-[#047857] bg-[#047857] text-white"
                              : "border-zinc-300 dark:border-zinc-700"
                          }`}
                        >
                          {b.bill_number}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="flex items-center justify-between border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
                    <div>
                      <p className="font-mono-num text-sm font-bold">{selectedBill.bill_number}</p>
                      <p className="text-[11px] text-zinc-500">{selectedBill.items.length} items</p>
                    </div>
                    <div className="text-right">
                      <p className="text-[11px] text-zinc-500">Due</p>
                      <p className="font-mono-num text-lg font-bold text-[#047857]">
                        {formatMMK(selectedBill.balance_due)}
                      </p>
                    </div>
                  </div>

                  <div className="max-h-28 space-y-1 overflow-y-auto text-xs">
                    {selectedBill.items.map((bi) => (
                      <div key={bi.id} className="flex justify-between gap-2">
                        <span className="truncate text-zinc-700 dark:text-zinc-300">
                          {bi.quantity}x {bi.description}
                        </span>
                        <span className="font-mono-num shrink-0 font-medium">{formatMMK(bi.line_total)}</span>
                      </div>
                    ))}
                  </div>

                  {selectedBill.payments.length > 0 && (
                    <div className="rounded-lg bg-zinc-50 p-2 text-xs dark:bg-zinc-900">
                      {selectedBill.payments.map((p) => (
                        <div key={p.id} className="flex justify-between py-0.5">
                          <span>
                            {p.method} {p.reference_no ? `(${p.reference_no})` : ""}
                          </span>
                          <span className="font-mono-num font-semibold">{formatMMK(p.amount)}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {selectedBill.status === "PAID" ? (
                    <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-center text-xs font-semibold text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200">
                      Paid
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between">
                        <h4 className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                          Payment
                        </h4>
                        <button
                          type="button"
                          onClick={addPaymentRow}
                          className="flex items-center gap-1 rounded-lg border border-zinc-300 px-2 py-1 text-[11px] font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                        >
                          <Plus className="h-3 w-3" />
                          Split Pay
                        </button>
                      </div>

                      <div className="space-y-2">
                        {paymentRows.map((row) => {
                          const needsRef =
                            row.method === "KBZPAY" || row.method === "WAVEPAY" || row.method === "CARD";
                          return (
                            <div
                              key={row.rowId}
                              className="space-y-2 rounded-lg border border-zinc-200 bg-zinc-50/70 p-2.5 dark:border-zinc-700 dark:bg-zinc-900/60"
                            >
                              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                                {(
                                  [
                                    { id: "CASH", label: "Cash", icon: Banknote },
                                    { id: "KBZPAY", label: "KBZ", icon: Smartphone },
                                    { id: "WAVEPAY", label: "Wave", icon: Smartphone },
                                    { id: "CARD", label: "Card", icon: CreditCard },
                                  ] as const
                                ).map((m) => {
                                  const Icon = m.icon;
                                  return (
                                    <button
                                      key={m.id}
                                      type="button"
                                      onClick={() =>
                                        setPaymentRows((prev) =>
                                          prev.map((r) =>
                                            r.rowId === row.rowId ? { ...r, method: m.id } : r,
                                          ),
                                        )
                                      }
                                      className={`flex h-9 items-center justify-center gap-1 rounded-md border text-xs font-semibold ${
                                        row.method === m.id
                                          ? "border-[#047857] bg-[#047857] text-white"
                                          : "border-zinc-300 bg-white text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                                      }`}
                                    >
                                      <Icon className="h-3.5 w-3.5" />
                                      {m.label}
                                    </button>
                                  );
                                })}
                              </div>

                              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                                <div className="flex-1">
                                  <label className="mb-1 block text-[11px] font-semibold text-zinc-500">
                                    Amount
                                  </label>
                                  <input
                                    type="number"
                                    min="0"
                                    step="100"
                                    value={row.amount}
                                    onChange={(e) =>
                                      setPaymentRows((prev) =>
                                        prev.map((r) =>
                                          r.rowId === row.rowId
                                            ? { ...r, amount: e.target.value }
                                            : r,
                                        ),
                                      )
                                    }
                                    className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm font-semibold dark:border-zinc-700 dark:bg-zinc-900"
                                  />
                                </div>
                                {needsRef && (
                                  <div className="flex-1">
                                    <label className="mb-1 block text-[11px] font-semibold text-zinc-500">
                                      Ref ID
                                    </label>
                                    <input
                                      type="text"
                                      value={row.referenceNo}
                                      onChange={(e) =>
                                        setPaymentRows((prev) =>
                                          prev.map((r) =>
                                            r.rowId === row.rowId
                                              ? { ...r, referenceNo: e.target.value }
                                              : r,
                                          ),
                                        )
                                      }
                                      placeholder="Ref no."
                                      className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                                    />
                                  </div>
                                )}
                                {paymentRows.length > 1 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPaymentRows((prev) =>
                                        prev.filter((r) => r.rowId !== row.rowId),
                                      )
                                    }
                                    className="self-end rounded-lg p-2 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                                  >
                                    <Trash2 className="h-4 w-4" />
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <button
                        type="button"
                        disabled={payMutation.isPending}
                        onClick={() => payMutation.mutate()}
                        className="h-11 w-full rounded-xl bg-[#047857] px-4 text-xs font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
                      >
                        {payMutation.isPending
                          ? "Paying..."
                          : `Pay (${formatMMK(
                              paymentRows.reduce((s, r) => s + toAmount(r.amount), 0),
                            )})`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
