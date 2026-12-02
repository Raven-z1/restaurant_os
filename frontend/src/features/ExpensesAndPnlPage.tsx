import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Award,
  Calendar,
  Plus,
  Receipt,
  Trash2,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";

import { analyticsApi, ApiError, branchApi, expenseApi } from "../lib/api";
import { formatMMK, getTodayYangonDate, toAmount } from "../lib/format";
import { usePosStore } from "../store/usePosStore";
import type { ExpensePaymentMethod, ProfitabilityClassification } from "../types/pos";

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function monthStartIso(isoDate: string): string {
  return `${isoDate.slice(0, 8)}01`;
}

const CLASS_BADGES: Record<
  ProfitabilityClassification,
  { label: string; style: string }
> = {
  STAR: {
    label: "Star",
    style: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  },
  HIGH_MARGIN: {
    label: "High Margin",
    style: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200",
  },
  HIGH_VOLUME: {
    label: "High Volume",
    style: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  },
  LOW_MARGIN: {
    label: "Low Margin",
    style: "bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-200",
  },
};

export function ExpensesAndPnlPage() {
  const user = usePosStore((s) => s.user)!;
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const queryClient = useQueryClient();

  const today = getTodayYangonDate();
  const [startDate, setStartDate] = useState(monthStartIso(today));
  const [endDate, setEndDate] = useState(today);
  const [branchFilter, setBranchFilter] = useState<string>(
    user.branch_id ? user.branch_id : "ALL",
  );
  const [classFilter, setClassFilter] = useState<string>("ALL");
  const [error, setError] = useState<string | null>(null);

  // Expense form state
  const [categoryId, setCategoryId] = useState("");
  const [expAmount, setExpAmount] = useState("");
  const [expDate, setExpDate] = useState(today);
  const [expMethod, setExpMethod] = useState<ExpensePaymentMethod>("CASH");
  const [expDesc, setExpDesc] = useState("");
  const [expRef, setExpRef] = useState("");
  const [newCategoryName, setNewCategoryName] = useState("");
  const [showNewCat, setShowNewCat] = useState(false);

  const effectiveBranchId =
    branchFilter === "ALL" ? null : branchFilter || activeBranchId || null;

  const branchesQuery = useQuery({
    queryKey: ["branches"],
    queryFn: branchApi.list,
  });

  const categoriesQuery = useQuery({
    queryKey: ["expense-categories"],
    queryFn: expenseApi.listCategories,
  });

  const pnlQuery = useQuery({
    queryKey: ["pnl", startDate, endDate, effectiveBranchId ?? "ALL"],
    queryFn: () =>
      analyticsApi.getPnl({
        startDate,
        endDate,
        branchId: effectiveBranchId,
      }),
  });

  const menuProfitQuery = useQuery({
    queryKey: ["menu-profitability", startDate, endDate, effectiveBranchId ?? "ALL"],
    queryFn: () =>
      analyticsApi.getMenuProfitability({
        startDate,
        endDate,
        branchId: effectiveBranchId,
      }),
  });

  const expensesQuery = useQuery({
    queryKey: ["expenses", startDate, endDate, effectiveBranchId ?? "ALL"],
    queryFn: () =>
      expenseApi.list({
        startDate,
        endDate,
        branchId: effectiveBranchId,
      }),
  });

  const branchNameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const b of branchesQuery.data ?? []) m.set(b.id, b.name);
    return m;
  }, [branchesQuery.data]);

  const categories = categoriesQuery.data ?? [];
  const selectedCategoryId = categoryId || categories[0]?.id || "";

  const createCategoryMutation = useMutation({
    mutationFn: () => expenseApi.createCategory(newCategoryName.trim()),
    onSuccess: async (created) => {
      setNewCategoryName("");
      setShowNewCat(false);
      setCategoryId(created.id);
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["expense-categories"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to create category");
    },
  });

  const createExpenseMutation = useMutation({
    mutationFn: () =>
      expenseApi.create({
        category_id: selectedCategoryId,
        amount: toAmount(expAmount).toFixed(2),
        expense_date: expDate,
        payment_method: expMethod,
        description: expDesc.trim(),
        reference_no: expRef.trim() || null,
      }),
    onSuccess: async () => {
      setExpAmount("");
      setExpDesc("");
      setExpRef("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["expenses"] });
      await queryClient.invalidateQueries({ queryKey: ["pnl"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to record expense");
    },
  });

  const deleteExpenseMutation = useMutation({
    mutationFn: (id: string) => expenseApi.remove(id),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["expenses"] });
      await queryClient.invalidateQueries({ queryKey: ["pnl"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to delete expense");
    },
  });

  const pnl = pnlQuery.data?.consolidated;
  const branchRows = pnlQuery.data?.branches ?? [];
  const profitabilityRows = useMemo(() => {
    const rows = menuProfitQuery.data?.items ?? [];
    if (classFilter === "ALL") return rows;
    return rows.filter((r) => r.classification === classFilter);
  }, [menuProfitQuery.data, classFilter]);

  const netPositive = toAmount(pnl?.net_profit) >= 0;

  return (
    <div className="space-y-6">
      {error && (
        <div className="flex items-center justify-between rounded-xl border border-rose-300 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Header & Filters */}
      <div className="flex flex-col gap-4 rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E] lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h1 className="text-xl font-bold tracking-tight">
            Operating Expenses & P&L Statement
          </h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Financial performance aggregated on Asia/Yangon (+06:30) business days
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg bg-zinc-100 p-1 text-xs font-semibold dark:bg-zinc-900">
            <button
              type="button"
              onClick={() => {
                setStartDate(today);
                setEndDate(today);
              }}
              className={`rounded-md px-2.5 py-1 ${
                startDate === today && endDate === today
                  ? "bg-white shadow-sm dark:bg-zinc-800"
                  : "text-zinc-600 dark:text-zinc-400"
              }`}
            >
              Today
            </button>
            <button
              type="button"
              onClick={() => {
                setStartDate(shiftIsoDate(today, -6));
                setEndDate(today);
              }}
              className="rounded-md px-2.5 py-1 text-zinc-600 hover:bg-white/60 dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              7 Days
            </button>
            <button
              type="button"
              onClick={() => {
                setStartDate(monthStartIso(today));
                setEndDate(today);
              }}
              className={`rounded-md px-2.5 py-1 ${
                startDate === monthStartIso(today) && endDate === today
                  ? "bg-white shadow-sm dark:bg-zinc-800"
                  : "text-zinc-600 dark:text-zinc-400"
              }`}
            >
              This Month
            </button>
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            <Calendar className="h-3.5 w-3.5 text-zinc-400" />
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <span className="text-zinc-400">to</span>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
          </div>

          <select
            aria-label="P&L branch scope"
            disabled={Boolean(user.branch_id)}
            value={branchFilter}
            onChange={(e) => setBranchFilter(e.target.value)}
            className="rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-semibold disabled:opacity-75 dark:border-zinc-700 dark:bg-zinc-900"
          >
            {!user.branch_id && <option value="ALL">All Branches (Consolidated)</option>}
            {(branchesQuery.data ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <p className="text-xs font-medium text-zinc-500">Net Sales (excl. Tax/SC)</p>
          <p className="font-mono-num mt-1 text-2xl font-bold">
            {formatMMK(pnl?.net_sales)}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">
            {pnl?.paid_bill_count ?? 0} settled bill(s) | Discounts{" "}
            {formatMMK(pnl?.total_discounts)}
          </p>
        </div>

        <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <p className="text-xs font-medium text-zinc-500">Total Food Cost (COGS + Waste)</p>
          <p className="font-mono-num mt-1 text-2xl font-bold text-amber-700 dark:text-amber-300">
            {formatMMK(pnl?.total_food_cost)}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">
            Food Cost %:{" "}
            <strong className="font-mono-num">{pnl?.food_cost_pct ?? "0.00"}%</strong> (Wastage{" "}
            {formatMMK(pnl?.wastage_and_shrinkage)})
          </p>
        </div>

        <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <p className="text-xs font-medium text-zinc-500">Gross Profit</p>
          <p className="font-mono-num mt-1 text-2xl font-bold text-[#047857] dark:text-emerald-400">
            {formatMMK(pnl?.gross_profit)}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">
            Gross Margin:{" "}
            <strong className="font-mono-num">{pnl?.gross_margin_pct ?? "0.00"}%</strong>
          </p>
        </div>

        <div
          className={`rounded-2xl border p-4 ${
            netPositive
              ? "border-emerald-200 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/30"
              : "border-rose-200 bg-rose-50/70 dark:border-rose-900/60 dark:bg-rose-950/30"
          }`}
        >
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
              Net Operating Profit
            </p>
            {netPositive ? (
              <TrendingUp className="h-4 w-4 text-[#047857]" />
            ) : (
              <TrendingDown className="h-4 w-4 text-rose-600" />
            )}
          </div>
          <p
            className={`font-mono-num mt-1 text-2xl font-bold ${
              netPositive
                ? "text-[#047857] dark:text-emerald-300"
                : "text-rose-700 dark:text-rose-300"
            }`}
          >
            {formatMMK(pnl?.net_profit)}
          </p>
          <p className="mt-1 text-[11px] text-zinc-600 dark:text-zinc-400">
            Net Margin:{" "}
            <strong className="font-mono-num">{pnl?.net_margin_pct ?? "0.00"}%</strong> | OpEx{" "}
            {formatMMK(pnl?.total_operating_expenses)}
          </p>
        </div>
      </div>

      {/* Main Split: P&L Accounting Table + Operating Expense Logger */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Accounting P&L Statement */}
        <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E] lg:col-span-7">
          <div className="flex items-center justify-between border-b border-zinc-200 pb-3 dark:border-zinc-800">
            <h2 className="text-base font-bold">
              Profit & Loss Statement ({pnl?.branch_name ?? "All Branches"})
            </h2>
            <span className="text-xs text-zinc-500">
              {startDate} to {endDate}
            </span>
          </div>

          {pnlQuery.isLoading ? (
            <p className="py-10 text-center text-sm text-zinc-500">Calculating P&L...</p>
          ) : (
            <div className="mt-3 divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
              <div className="flex justify-between py-2">
                <span>Gross Sales (Menu Subtotal)</span>
                <span className="font-mono-num font-medium">
                  {formatMMK(pnl?.gross_sales)}
                </span>
              </div>
              <div className="flex justify-between py-2 text-zinc-600 dark:text-zinc-400">
                <span>Less: Discounts</span>
                <span className="font-mono-num">
                  ({formatMMK(pnl?.total_discounts)})
                </span>
              </div>
              <div className="flex justify-between bg-zinc-50 px-2 py-2.5 font-bold dark:bg-zinc-900">
                <span>Net Sales Revenue</span>
                <span className="font-mono-num">{formatMMK(pnl?.net_sales)}</span>
              </div>

              <div className="flex justify-between py-2 text-zinc-600 dark:text-zinc-400">
                <span>Less: Recipe COGS (Sold Items)</span>
                <span className="font-mono-num">({formatMMK(pnl?.cogs)})</span>
              </div>
              <div className="flex justify-between py-2 text-zinc-600 dark:text-zinc-400">
                <span>Less: Wastage & Stocktake Shrinkage</span>
                <span className="font-mono-num">
                  ({formatMMK(pnl?.wastage_and_shrinkage)})
                </span>
              </div>
              <div className="flex justify-between py-2 font-semibold">
                <span>
                  Total Food Cost ({pnl?.food_cost_pct ?? "0.00"}% of Net Sales)
                </span>
                <span className="font-mono-num text-amber-700 dark:text-amber-300">
                  ({formatMMK(pnl?.total_food_cost)})
                </span>
              </div>

              <div className="flex justify-between bg-zinc-50 px-2 py-2.5 font-bold dark:bg-zinc-900">
                <span>Gross Profit ({pnl?.gross_margin_pct ?? "0.00"}%)</span>
                <span className="font-mono-num text-[#047857] dark:text-emerald-400">
                  {formatMMK(pnl?.gross_profit)}
                </span>
              </div>

              <div className="py-2">
                <div className="flex justify-between font-semibold">
                  <span>Less: Operating Expenses</span>
                  <span className="font-mono-num">
                    ({formatMMK(pnl?.total_operating_expenses)})
                  </span>
                </div>
                {(pnl?.operating_expenses_by_category ?? []).length > 0 && (
                  <div className="mt-1.5 space-y-1 pl-4 text-xs text-zinc-500">
                    {pnl!.operating_expenses_by_category.map((cat) => (
                      <div key={cat.category_id} className="flex justify-between">
                        <span>{cat.category_name}</span>
                        <span className="font-mono-num">{formatMMK(cat.total_amount)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex justify-between rounded-b-lg bg-emerald-50/70 px-2 py-3 text-base font-bold dark:bg-emerald-950/30">
                <span>Net Profit ({pnl?.net_margin_pct ?? "0.00"}%)</span>
                <span
                  className={`font-mono-num ${
                    netPositive
                      ? "text-[#047857] dark:text-emerald-300"
                      : "text-rose-700 dark:text-rose-300"
                  }`}
                >
                  {formatMMK(pnl?.net_profit)}
                </span>
              </div>

              <div className="flex flex-wrap justify-between gap-2 pt-3 text-xs text-zinc-500">
                <span>
                  Tax Collected (Excluded from Revenue):{" "}
                  <strong className="font-mono-num">{formatMMK(pnl?.tax_collected)}</strong>
                </span>
                <span>
                  Service Charge Collected:{" "}
                  <strong className="font-mono-num">
                    {formatMMK(pnl?.service_charge_collected)}
                  </strong>
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Record Operating Expense + Recent Entries */}
        <div className="space-y-5 lg:col-span-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!selectedCategoryId || toAmount(expAmount) <= 0 || !expDesc.trim()) {
                setError("Category, amount > 0, and description are required.");
                return;
              }
              createExpenseMutation.mutate();
            }}
            className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]"
          >
            <div className="flex items-center justify-between border-b border-zinc-200 pb-3 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <Receipt className="h-5 w-5 text-[#047857]" />
                <h2 className="text-base font-bold">Record Operating Expense</h2>
              </div>
              <button
                type="button"
                onClick={() => setShowNewCat((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-300 px-2.5 py-1 text-[11px] font-semibold dark:border-zinc-700"
              >
                <Plus className="h-3 w-3" />
                Category
              </button>
            </div>

            {showNewCat && (
              <div className="mt-3 flex gap-2 rounded-xl border border-zinc-200 bg-zinc-50 p-2.5 dark:border-zinc-800 dark:bg-zinc-900">
                <input
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  placeholder="New category name (e.g. Marketing)"
                  className="flex-1 rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (newCategoryName.trim()) createCategoryMutation.mutate();
                  }}
                  className="rounded-lg bg-[#047857] px-3 py-1.5 text-xs font-bold text-white"
                >
                  Add
                </button>
              </div>
            )}

            <div className="mt-3 space-y-2.5">
              <p className="text-[11px] text-zinc-500">
                Logging for active branch:{" "}
                <strong className="text-zinc-800 dark:text-zinc-200">
                  {branchNameMap.get(activeBranchId ?? "") ?? "Current Branch"}
                </strong>
              </p>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-xs font-semibold">Category *</label>
                  <select
                    value={selectedCategoryId}
                    onChange={(e) => setCategoryId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="text-xs font-semibold">Amount (MMK) *</label>
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={expAmount}
                    onChange={(e) => setExpAmount(e.target.value)}
                    placeholder="e.g. 500000"
                    className="font-mono-num mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-xs font-semibold">Expense Date *</label>
                  <input
                    required
                    type="date"
                    value={expDate}
                    onChange={(e) => setExpDate(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>

                <div>
                  <label className="text-xs font-semibold">Payment Method</label>
                  <select
                    value={expMethod}
                    onChange={(e) =>
                      setExpMethod(e.target.value as ExpensePaymentMethod)
                    }
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    <option value="CASH">Cash</option>
                    <option value="KBZPAY">KBZPay</option>
                    <option value="WAVEPAY">WavePay</option>
                    <option value="BANK">Bank Transfer</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="text-xs font-semibold">Description *</label>
                <input
                  required
                  value={expDesc}
                  onChange={(e) => setExpDesc(e.target.value)}
                  placeholder="e.g. Monthly shop rent or generator fuel"
                  className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>

              <div>
                <label className="text-xs font-semibold">Reference No. (Optional)</label>
                <input
                  value={expRef}
                  onChange={(e) => setExpRef(e.target.value)}
                  placeholder="Voucher / KBZPay ref"
                  className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>

              <button
                type="submit"
                disabled={createExpenseMutation.isPending || !activeBranchId}
                className="w-full rounded-xl bg-[#047857] py-2.5 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-60"
              >
                {createExpenseMutation.isPending ? "Saving..." : "Save Operating Expense"}
              </button>
            </div>
          </form>

          {/* Expense History in Date Range */}
          <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="text-sm font-bold">
              Recorded Expenses ({expensesQuery.data?.length ?? 0})
            </h3>
            <div className="mt-2.5 max-h-[260px] space-y-2 overflow-y-auto pr-1">
              {(expensesQuery.data ?? []).length === 0 ? (
                <p className="py-6 text-center text-xs text-zinc-500">
                  No expenses logged for selected branch & dates.
                </p>
              ) : (
                expensesQuery.data!.map((e) => (
                  <div
                    key={e.id}
                    className="flex items-start justify-between gap-2 rounded-xl border border-zinc-200 p-2.5 text-xs dark:border-zinc-800"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold">
                        {e.category_name} | {e.description}
                      </p>
                      <p className="text-[11px] text-zinc-500">
                        {e.expense_date} | {branchNameMap.get(e.branch_id) ?? "Branch"} |{" "}
                        {e.payment_method}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono-num font-bold">
                        {formatMMK(e.amount)}
                      </span>
                      <button
                        type="button"
                        onClick={() => deleteExpenseMutation.mutate(e.id)}
                        className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Multi-Branch Comparison */}
      {branchFilter === "ALL" && branchRows.length > 0 && (
        <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#161A1E]">
          <div className="border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
            <h3 className="text-sm font-bold">Multi-Branch P&L Comparison</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-zinc-200 bg-zinc-50/70 text-xs font-semibold uppercase text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/40">
                <tr>
                  <th className="px-4 py-3">Branch</th>
                  <th className="px-4 py-3 text-right">Net Sales</th>
                  <th className="px-4 py-3 text-right">Food Cost</th>
                  <th className="px-4 py-3 text-right">Food %</th>
                  <th className="px-4 py-3 text-right">Gross Profit</th>
                  <th className="px-4 py-3 text-right">OpEx</th>
                  <th className="px-4 py-3 text-right">Net Profit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {branchRows.map((b) => (
                  <tr key={b.branch_id ?? b.branch_name}>
                    <td className="px-4 py-3 font-semibold">{b.branch_name}</td>
                    <td className="font-mono-num px-4 py-3 text-right">
                      {formatMMK(b.net_sales)}
                    </td>
                    <td className="font-mono-num px-4 py-3 text-right text-amber-700 dark:text-amber-300">
                      {formatMMK(b.total_food_cost)}
                    </td>
                    <td className="font-mono-num px-4 py-3 text-right text-xs">
                      {b.food_cost_pct}%
                    </td>
                    <td className="font-mono-num px-4 py-3 text-right font-medium">
                      {formatMMK(b.gross_profit)}
                    </td>
                    <td className="font-mono-num px-4 py-3 text-right">
                      {formatMMK(b.total_operating_expenses)}
                    </td>
                    <td
                      className={`font-mono-num px-4 py-3 text-right font-bold ${
                        toAmount(b.net_profit) >= 0
                          ? "text-[#047857] dark:text-emerald-400"
                          : "text-rose-600 dark:text-rose-400"
                      }`}
                    >
                      {formatMMK(b.net_profit)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Menu Profitability Engineering Matrix */}
      <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <Award className="h-5 w-5 text-[#047857]" />
            <div>
              <h3 className="text-sm font-bold">Menu Profitability Leaderboard</h3>
              <p className="text-xs text-zinc-500">
                Sorted by Gross Profit contribution across settled bills
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-1">
            {(["ALL", "STAR", "HIGH_MARGIN", "HIGH_VOLUME", "LOW_MARGIN"] as const).map(
              (cls) => (
                <button
                  key={cls}
                  type="button"
                  onClick={() => setClassFilter(cls)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${
                    classFilter === cls
                      ? "bg-[#047857] text-white"
                      : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {cls === "ALL" ? "All Items" : CLASS_BADGES[cls].label}
                </button>
              ),
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50/70 text-xs font-semibold uppercase text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/40">
              <tr>
                <th className="px-4 py-3">Menu Item</th>
                <th className="px-4 py-3">Class</th>
                <th className="px-4 py-3 text-right">Qty Sold</th>
                <th className="px-4 py-3 text-right">Net Revenue</th>
                <th className="px-4 py-3 text-right">Total COGS</th>
                <th className="px-4 py-3 text-right">Gross Profit</th>
                <th className="px-4 py-3 text-right">Food Cost %</th>
                <th className="px-4 py-3 text-right">Margin %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {menuProfitQuery.isLoading ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-zinc-500">
                    Computing dish profitability...
                  </td>
                </tr>
              ) : profitabilityRows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-zinc-500">
                    No settled dish sales found in this window.
                  </td>
                </tr>
              ) : (
                profitabilityRows.map((row) => {
                  const badge = CLASS_BADGES[row.classification];
                  return (
                    <tr
                      key={row.menu_item_id}
                      className="hover:bg-zinc-50/70 dark:hover:bg-zinc-900/40"
                    >
                      <td className="px-4 py-3 font-semibold">{row.item_name}</td>
                      <td className="px-4 py-3">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${badge.style}`}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td className="font-mono-num px-4 py-3 text-right">
                        {row.qty_sold}
                      </td>
                      <td className="font-mono-num px-4 py-3 text-right">
                        {formatMMK(row.revenue)}
                      </td>
                      <td className="font-mono-num px-4 py-3 text-right text-amber-700 dark:text-amber-300">
                        {formatMMK(row.total_cogs)}
                      </td>
                      <td className="font-mono-num px-4 py-3 text-right font-bold text-[#047857] dark:text-emerald-400">
                        {formatMMK(row.gross_profit)}
                      </td>
                      <td className="font-mono-num px-4 py-3 text-right text-xs">
                        {row.food_cost_pct}%
                      </td>
                      <td className="font-mono-num px-4 py-3 text-right text-xs font-semibold">
                        {row.margin_pct}%
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
