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
      }
      await refreshSession();
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to generate bill");
    },
  });

  const voidBillMutation = useMutation({
    mutationFn: (billId: string) => billApi.voidBill(billId),
    onSuccess: async () => {
      setError(null);
      await refreshSession();
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to void bill");
    },
  });

  const payMutation = useMutation({
    mutationFn: async () => {
      if (!selectedBill) throw new Error("Select a bill first");
      const validRows = paymentRows.filter((r) => toAmount(r.amount) > 0);
      if (validRows.length === 0) {
        throw new Error("Enter at least one payment amount greater than 0");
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 backdrop-blur-xs sm:p-5">
      <div className="flex max-h-[92dvh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <Receipt className="h-5 w-5 text-[#047857]" />
            <div>
              <h2 className="text-base font-bold">
                Billing & Checkout ({session.tables.map((t) => t.name).join(" + ")})
              </h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Unbilled Subtotal: {formatMMK(unbilledSubtotal)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {settledBanner && (
            <div className="mb-4 flex items-center gap-2 rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-sm font-semibold text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-100">
              <CheckCircle2 className="h-5 w-5 text-emerald-600" />
              All bills settled. Table released back to Available.
            </div>
          )}

          {error && (
            <div className="mb-4 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
              {error}
            </div>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            {/* Left: Bill Generation & Split Controls */}
            <div className="space-y-4">
              <div className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-sm font-bold">
                    <Split className="h-4 w-4 text-[#047857]" />
                    Generate Bill / Split
                  </h3>
                  <span className="font-mono-num text-xs font-semibold text-zinc-500">
                    Unbilled: {formatMMK(unbilledSubtotal)}
                  </span>
                </div>

                {unbilledSubtotal <= 0 ? (
                  <p className="rounded-lg border border-zinc-200 bg-white p-3 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-[#161A1E] dark:text-zinc-400">
                    All session items have been assigned to bills. Complete payment on the right.
                  </p>
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-3 gap-1.5 rounded-lg bg-zinc-200/70 p-1 dark:bg-zinc-800">
                      {(
                        [
                          { id: "FULL", label: "Full Bill" },
                          { id: "BY_ITEM", label: "By Item" },
                          { id: "EVENLY", label: "Split Evenly" },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setSplitMode(tab.id)}
                          className={`min-h-[36px] rounded-md text-xs font-semibold transition ${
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
                      <div className="max-h-48 space-y-2 overflow-y-auto rounded-lg border border-zinc-200 bg-white p-2.5 dark:border-zinc-700 dark:bg-[#161A1E]">
                        {unbilledItems.map(({ item, remainingQty, unitPrice }) => {
                          const selectedQty = selectedQtyByItem[item.id] ?? 0;
                          return (
                            <div
                              key={item.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-zinc-100 px-2.5 py-2 text-xs dark:border-zinc-800"
                            >
                              <div className="min-w-0 flex-1">
                                <p className="truncate font-semibold">{item.item_name_snapshot}</p>
                                <p className="font-mono-num text-zinc-500">
                                  {formatMMK(unitPrice)} each (avail: {remainingQty})
                                </p>
                              </div>
                              <div className="flex items-center gap-1.5">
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
                                <span className="font-mono-num w-6 text-center font-bold">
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
                        <label className="mb-1.5 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                          Number of Guests / Bills
                        </label>
                        <div className="flex flex-wrap gap-1.5">
                          {[2, 3, 4, 5, 6, 8].map((n) => (
                            <button
                              key={n}
                              type="button"
                              onClick={() => setSplitCount(n)}
                              className={`font-mono-num min-h-[38px] min-w-[44px] rounded-lg border px-3 text-sm font-semibold ${
                                splitCount === n
                                  ? "border-[#047857] bg-[#047857] text-white"
                                  : "border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900"
                              }`}
                            >
                              {n}
                            </button>
                          ))}
                        </div>
                        <p className="font-mono-num mt-1.5 text-xs text-zinc-500">
                          Approx. per guest: {formatMMK(previewGrandTotal / splitCount)}
                        </p>
                      </div>
                    )}

                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <label className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
                          Discount (MMK)
                        </label>
                        <input
                          type="number"
                          min="0"
                          value={discountAmount}
                          onChange={(e) => setDiscountAmount(e.target.value)}
                          className="font-mono-num min-h-[38px] w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
                          Service %
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.5"
                          value={serviceRate}
                          onChange={(e) => setServiceRate(e.target.value)}
                          className="font-mono-num min-h-[38px] w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
                          Tax %
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.5"
                          value={taxRate}
                          onChange={(e) => setTaxRate(e.target.value)}
                          className="font-mono-num min-h-[38px] w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </div>
                    </div>

                    <div className="space-y-1 rounded-lg border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-[#161A1E]">
                      <div className="flex justify-between">
                        <span className="text-zinc-500">Subtotal</span>
                        <span className="font-mono-num font-medium">{formatMMK(previewSubtotal)}</span>
                      </div>
                      {previewDiscount > 0 && (
                        <div className="flex justify-between text-rose-600">
                          <span>Discount</span>
                          <span className="font-mono-num">-{formatMMK(previewDiscount)}</span>
                        </div>
                      )}
                      <div className="flex justify-between">
                        <span className="text-zinc-500">Service ({serviceRate}%)</span>
                        <span className="font-mono-num">{formatMMK(previewService)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-zinc-500">Tax ({taxRate}%)</span>
                        <span className="font-mono-num">{formatMMK(previewTax)}</span>
                      </div>
                      <div className="flex justify-between border-t border-zinc-200 pt-1.5 text-sm font-bold dark:border-zinc-700">
                        <span>Estimated Total</span>
                        <span className="font-mono-num text-[#047857]">
                          {formatMMK(previewGrandTotal)}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={generateMutation.isPending || previewSubtotal <= 0}
                      onClick={() => generateMutation.mutate()}
                      className="min-h-[44px] w-full rounded-lg bg-[#047857] px-4 text-sm font-semibold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
                    >
                      {generateMutation.isPending
                        ? "Generating..."
                        : splitMode === "EVENLY"
                          ? `Generate ${splitCount} Split Bills`
                          : "Create Bill"}
                    </button>
                  </div>
                )}
              </div>

              {/* Generated Bills List */}
              {activeBills.length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                    Session Bills ({activeBills.length})
                  </h4>
                  <div className="space-y-2">
                    {activeBills.map((bill) => {
                      const isSel = selectedBill?.id === bill.id;
                      return (
                        <div
                          key={bill.id}
                          onClick={() => setActiveBillId(bill.id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") setActiveBillId(bill.id);
                          }}
                          className={`cursor-pointer rounded-xl border p-3 transition ${
                            isSel
                              ? "border-[#047857] bg-emerald-50/40 dark:border-emerald-500 dark:bg-emerald-950/20"
                              : "border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900/40"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div>
                              <span className="font-mono-num text-sm font-bold">
                                {bill.bill_number}
                              </span>
                              <span className="ml-2 rounded-full bg-zinc-200 px-2 py-0.5 text-[10px] font-bold dark:bg-zinc-700">
                                {bill.split_type}
                              </span>
                            </div>
                            <div className="flex items-center gap-2">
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
                                className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800"
                                title="Print Receipt"
                              >
                                <Printer className="h-3.5 w-3.5" />
                              </button>
                              <span
                                className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
                                  bill.status === "PAID"
                                    ? "bg-emerald-600 text-white"
                                    : bill.status === "PARTIALLY_PAID"
                                      ? "bg-amber-500 text-zinc-950"
                                      : "bg-rose-600 text-white"
                                }`}
                              >
                                {bill.status}
                              </span>
                              {bill.status === "UNPAID" && bill.payments.length === 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    voidBillMutation.mutate(bill.id);
                                  }}
                                  className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                                  title="Void unpaid bill"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="mt-1.5 flex items-center justify-between text-xs text-zinc-600 dark:text-zinc-400">
                            <span>
                              Total: <strong className="font-mono-num">{formatMMK(bill.grand_total)}</strong>
                            </span>
                            <span>
                              Due: <strong className="font-mono-num text-rose-600 dark:text-rose-400">{formatMMK(bill.balance_due)}</strong>
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Right: Mixed Payment Checkout */}
            <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/40">
              {!selectedBill ? (
                <div className="flex h-full min-h-[280px] flex-col items-center justify-center text-center text-zinc-500">
                  <Receipt className="mb-2 h-8 w-8 opacity-40" />
                  <p className="text-sm font-semibold">No bill selected</p>
                  <p className="mt-1 text-xs">
                    Generate a Full or Split bill on the left to take payments.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-center justify-between border-b border-zinc-200 pb-3 dark:border-zinc-800">
                    <div>
                      <p className="font-mono-num text-base font-bold">{selectedBill.bill_number}</p>
                      <p className="text-xs text-zinc-500">
                        {selectedBill.items.length} line item(s)
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-zinc-500">Balance Due</p>
                      <p className="font-mono-num text-xl font-bold text-[#047857]">
                        {formatMMK(selectedBill.balance_due)}
                      </p>
                    </div>
                  </div>

                  <div className="max-h-32 space-y-1 overflow-y-auto text-xs">
                    {selectedBill.items.map((bi) => (
                      <div key={bi.id} className="flex justify-between gap-2">
                        <span className="truncate text-zinc-700 dark:text-zinc-300">
                          {bi.quantity}x {bi.description}
                        </span>
                        <span className="font-mono-num font-medium">{formatMMK(bi.line_total)}</span>
                      </div>
                    ))}
                  </div>

                  {selectedBill.payments.length > 0 && (
                    <div className="rounded-lg bg-zinc-50 p-2.5 text-xs dark:bg-zinc-900">
                      <p className="mb-1 font-semibold text-zinc-600 dark:text-zinc-400">
                        Recorded Payments
                      </p>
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
                    <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-4 text-center text-sm font-semibold text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200">
                      This bill is fully PAID.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                          Mixed Payment Split
                        </h4>
                        <button
                          type="button"
                          onClick={addPaymentRow}
                          className="flex items-center gap-1 rounded-lg border border-zinc-300 px-2.5 py-1 text-xs font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          Add Payment Method
                        </button>
                      </div>

                      <div className="space-y-2.5">
                        {paymentRows.map((row) => {
                          const needsRef = row.method === "KBZPAY" || row.method === "WAVEPAY" || row.method === "CARD";
                          return (
                            <div
                              key={row.rowId}
                              className="space-y-2 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-700 dark:bg-zinc-900/60"
                            >
                              <div className="grid grid-cols-4 gap-1.5">
                                {(
                                  [
                                    { id: "CASH", label: "Cash", icon: Banknote },
                                    { id: "KBZPAY", label: "KBZPay", icon: Smartphone },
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
                                      className={`flex min-h-[36px] items-center justify-center gap-1 rounded-md border text-xs font-semibold ${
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

                              <div className="flex gap-2">
                                <div className="flex-1">
                                  <label className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
                                    Amount (MMK)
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
                                    className="font-mono-num min-h-[38px] w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm font-semibold dark:border-zinc-700 dark:bg-zinc-900"
                                  />
                                </div>
                                {needsRef && (
                                  <div className="flex-1">
                                    <label className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
                                      Ref ID / Txn No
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
                                      placeholder="e.g. KBZ-90421"
                                      className="font-mono-num min-h-[38px] w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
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
                                    className="mt-5 self-center rounded-lg p-2 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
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
                        className="min-h-[48px] w-full rounded-lg bg-[#047857] px-4 text-sm font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
                      >
                        {payMutation.isPending
                          ? "Processing Payment..."
                          : `Record Payment (${formatMMK(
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
