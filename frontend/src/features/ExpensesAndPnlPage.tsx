import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Award,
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
    label: "Margin",
    style: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200",
  },
  HIGH_VOLUME: {
    label: "Volume",
    style: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  },
  LOW_MARGIN: {
    label: "Low",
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
      setError(err instanceof ApiError ? err.message : "Failed");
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
      setError(err instanceof ApiError ? err.message : "Save failed");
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
      setError(err instanceof ApiError ? err.message : "Delete failed");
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
    <div className="space-y-4">
      {error && (
        <div className="flex items-center justify-between rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Compact Filters */}
      <div className="flex flex-col gap-2.5 rounded-xl border border-zinc-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-[#161A1E] lg:flex-row lg:items-center lg:justify-between">
        <h1 className="text-base font-bold tracking-tight sm:text-lg">P&L</h1>

        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="flex items-center gap-1 rounded-lg bg-zinc-100 p-1 text-xs font-semibold dark:bg-zinc-900">
            <button
              type="button"
              onClick={() => {
                setStartDate(today);
                setEndDate(today);
              }}
              className={`flex-1 rounded-md px-2.5 py-1 sm:flex-none ${
                startDate === today && endDate === today
                  ? "bg-white shadow-xs dark:bg-zinc-800"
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
              className="flex-1 rounded-md px-2.5 py-1 text-zinc-600 hover:bg-white/60 sm:flex-none dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              7D
            </button>
            <button
              type="button"
              onClick={() => {
                setStartDate(monthStartIso(today));
                setEndDate(today);
              }}
              className={`flex-1 rounded-md px-2.5 py-1 sm:flex-none ${
                startDate === monthStartIso(today) && endDate === today
                  ? "bg-white shadow-xs dark:bg-zinc-800"
                  : "text-zinc-600 dark:text-zinc-400"
              }`}
            >
              Month
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1.5 text-xs sm:flex sm:items-center">
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="h-9 min-w-0 rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="h-9 min-w-0 rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
          </div>

          <select
            aria-label="Branch scope"
            disabled={Boolean(user.branch_id)}
            value={branchFilter}
            onChange={(e) => setBranchFilter(e.target.value)}
            className="h-9 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs font-semibold disabled:opacity-75 dark:border-zinc-700 dark:bg-zinc-900"
          >
            {!user.branch_id && <option value="ALL">All Branches</option>}
            {(branchesQuery.data ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-[#161A1E]">
          <p className="text-[11px] font-medium text-zinc-500">Net Sales</p>
          <p className="font-mono-num mt-0.5 text-base font-bold sm:text-xl">
            {formatMMK(pnl?.net_sales)}
          </p>
          <p className="mt-0.5 text-[10px] text-zinc-500">{pnl?.paid_bill_count ?? 0} bills</p>
        </div>

        <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-[#161A1E]">
          <p className="text-[11px] font-medium text-zinc-500">Food Cost</p>
          <p className="font-mono-num mt-0.5 text-base font-bold text-amber-700 sm:text-xl dark:text-amber-300">
            {formatMMK(pnl?.total_food_cost)}
          </p>
          <p className="mt-0.5 text-[10px] text-zinc-500">{pnl?.food_cost_pct ?? "0.00"}%</p>
        </div>

        <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-[#161A1E]">
          <p className="text-[11px] font-medium text-zinc-500">Gross Profit</p>
          <p className="font-mono-num mt-0.5 text-base font-bold text-[#047857] sm:text-xl dark:text-emerald-400">
            {formatMMK(pnl?.gross_profit)}
          </p>
          <p className="mt-0.5 text-[10px] text-zinc-500">{pnl?.gross_margin_pct ?? "0.00"}%</p>
        </div>

        <div
          className={`rounded-xl border p-3 ${
            netPositive
              ? "border-emerald-200 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/30"
              : "border-rose-200 bg-rose-50/70 dark:border-rose-900/60 dark:bg-rose-950/30"
          }`}
        >
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
              Net Profit
            </p>
            {netPositive ? (
              <TrendingUp className="h-3.5 w-3.5 text-[#047857]" />
            ) : (
              <TrendingDown className="h-3.5 w-3.5 text-rose-600" />
            )}
          </div>
          <p
            className={`font-mono-num mt-0.5 text-base font-bold sm:text-xl ${
              netPositive
                ? "text-[#047857] dark:text-emerald-300"
                : "text-rose-700 dark:text-rose-300"
            }`}
          >
            {formatMMK(pnl?.net_profit)}
          </p>
          <p className="mt-0.5 text-[10px] text-zinc-600 dark:text-zinc-400">
            {pnl?.net_margin_pct ?? "0.00"}% · OpEx {formatMMK(pnl?.total_operating_expenses)}
          </p>
        </div>
      </div>

      {/* Main Split */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E] lg:col-span-7">
          <div className="flex items-center justify-between gap-2 border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
            <h2 className="truncate text-sm font-bold">
              {pnl?.branch_name ?? "All Branches"}
            </h2>
            <span className="shrink-0 text-[11px] text-zinc-500">
              {startDate} · {endDate}
            </span>
          </div>

          {pnlQuery.isLoading ? (
            <p className="py-8 text-center text-xs text-zinc-500">Loading...</p>
          ) : (
            <div className="mt-2.5 divide-y divide-zinc-100 text-xs sm:text-sm dark:divide-zinc-800">
              <div className="flex justify-between py-2">
                <span>Gross Sales</span>
                <span className="font-mono-num font-medium">{formatMMK(pnl?.gross_sales)}</span>
              </div>
              <div className="flex justify-between py-2 text-zinc-500">
                <span>Discounts</span>
                <span className="font-mono-num">({formatMMK(pnl?.total_discounts)})</span>
              </div>
              <div className="flex justify-between bg-zinc-50 px-2 py-2 font-bold dark:bg-zinc-900">
                <span>Net Sales</span>
                <span className="font-mono-num">{formatMMK(pnl?.net_sales)}</span>
              </div>
              <div className="flex justify-between py-2 text-zinc-500">
                <span>COGS</span>
                <span className="font-mono-num">({formatMMK(pnl?.cogs)})</span>
              </div>
              <div className="flex justify-between py-2 text-zinc-500">
                <span>Wastage</span>
                <span className="font-mono-num">({formatMMK(pnl?.wastage_and_shrinkage)})</span>
              </div>
              <div className="flex justify-between py-2 font-semibold">
                <span>Food Cost ({pnl?.food_cost_pct ?? "0.00"}%)</span>
                <span className="font-mono-num text-amber-700 dark:text-amber-300">
                  ({formatMMK(pnl?.total_food_cost)})
                </span>
              </div>
              <div className="flex justify-between bg-zinc-50 px-2 py-2 font-bold dark:bg-zinc-900">
                <span>Gross Profit ({pnl?.gross_margin_pct ?? "0.00"}%)</span>
                <span className="font-mono-num text-[#047857] dark:text-emerald-400">
                  {formatMMK(pnl?.gross_profit)}
                </span>
              </div>
              <div className="py-2">
                <div className="flex justify-between font-semibold">
                  <span>OpEx</span>
                  <span className="font-mono-num">
                    ({formatMMK(pnl?.total_operating_expenses)})
                  </span>
                </div>
                {(pnl?.operating_expenses_by_category ?? []).length > 0 && (
                  <div className="mt-1 space-y-0.5 pl-3 text-[11px] text-zinc-500">
                    {pnl!.operating_expenses_by_category.map((cat) => (
                      <div key={cat.category_id} className="flex justify-between">
                        <span>{cat.category_name}</span>
                        <span className="font-mono-num">{formatMMK(cat.total_amount)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex justify-between rounded-b-lg bg-emerald-50/70 px-2 py-2.5 text-sm font-bold sm:text-base dark:bg-emerald-950/30">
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
              <div className="flex justify-between gap-2 pt-2 text-[11px] text-zinc-500">
                <span>Tax: {formatMMK(pnl?.tax_collected)}</span>
                <span>Svc: {formatMMK(pnl?.service_charge_collected)}</span>
              </div>
            </div>
          )}
        </div>

        {/* Operating Expense Form + List */}
        <div className="space-y-4 lg:col-span-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!selectedCategoryId || toAmount(expAmount) <= 0 || !expDesc.trim()) {
                setError("Category, amount > 0, description required");
                return;
              }
              createExpenseMutation.mutate();
            }}
            className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
          >
            <div className="flex items-center justify-between border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <Receipt className="h-4 w-4 text-[#047857]" />
                <h2 className="text-sm font-bold">Add Expense</h2>
              </div>
              <button
                type="button"
                onClick={() => setShowNewCat((v) => !v)}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-300 px-2 text-[11px] font-semibold dark:border-zinc-700"
              >
                <Plus className="h-3 w-3" />
                Cat
              </button>
            </div>

            {showNewCat && (
              <div className="mt-2.5 flex gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 p-2 dark:border-zinc-800 dark:bg-zinc-900">
                <input
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  placeholder="Category"
                  className="h-8 min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (newCategoryName.trim()) createCategoryMutation.mutate();
                  }}
                  className="h-8 rounded-md bg-[#047857] px-3 text-xs font-bold text-white"
                >
                  Add
                </button>
              </div>
            )}

            <div className="mt-2.5 space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] font-semibold text-zinc-500">Category</label>
                  <select
                    value={selectedCategoryId}
                    onChange={(e) => setCategoryId(e.target.value)}
                    className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="text-[11px] font-semibold text-zinc-500">Amount</label>
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={expAmount}
                    onChange={(e) => setExpAmount(e.target.value)}
                    placeholder="50000"
                    className="font-mono-num mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] font-semibold text-zinc-500">Date</label>
                  <input
                    required
                    type="date"
                    value={expDate}
                    onChange={(e) => setExpDate(e.target.value)}
                    className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>

                <div>
                  <label className="text-[11px] font-semibold text-zinc-500">Method</label>
                  <select
                    value={expMethod}
                    onChange={(e) =>
                      setExpMethod(e.target.value as ExpensePaymentMethod)
                    }
                    className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    <option value="CASH">Cash</option>
                    <option value="KBZPAY">KBZPay</option>
                    <option value="WAVEPAY">WavePay</option>
                    <option value="BANK">Bank</option>
                  </select>
                </div>
              </div>

              <input
                required
                value={expDesc}
                onChange={(e) => setExpDesc(e.target.value)}
                placeholder="Description"
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />

              <input
                value={expRef}
                onChange={(e) => setExpRef(e.target.value)}
                placeholder="Ref (optional)"
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />

              <button
                type="submit"
                disabled={createExpenseMutation.isPending || !activeBranchId}
                className="h-10 w-full rounded-xl bg-[#047857] text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-60"
              >
                Save Expense
              </button>
            </div>
          </form>

          <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">
              Expenses ({expensesQuery.data?.length ?? 0})
            </h3>
            <div className="mt-2 max-h-60 space-y-2 overflow-y-auto pr-1">
              {(expensesQuery.data ?? []).length === 0 ? (
                <p className="py-5 text-center text-xs text-zinc-400">None</p>
              ) : (
                expensesQuery.data!.map((e) => (
                  <div
                    key={e.id}
                    className="flex items-start justify-between gap-2 rounded-lg border border-zinc-200 p-2.5 text-xs dark:border-zinc-800"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-semibold">
                        {e.category_name} · {e.description}
                      </p>
                      <p className="text-[11px] text-zinc-500">
                        {e.expense_date} · {branchNameMap.get(e.branch_id) ?? "Branch"}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono-num font-bold">{formatMMK(e.amount)}</span>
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

      {/* Multi-Branch P&L */}
      {branchFilter === "ALL" && branchRows.length > 0 && (
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <h3 className="mb-3 text-xs font-bold uppercase tracking-wide text-zinc-500">
            Branches
          </h3>

          <div className="space-y-2 md:hidden">
            {branchRows.map((b) => (
              <div
                key={b.branch_id ?? b.branch_name}
                className="rounded-lg border border-zinc-200 p-3 text-xs dark:border-zinc-800"
              >
                <div className="flex items-center justify-between font-bold">
                  <span>{b.branch_name}</span>
                  <span
                    className={`font-mono-num ${
                      toAmount(b.net_profit) >= 0 ? "text-[#047857]" : "text-rose-600"
                    }`}
                  >
                    {formatMMK(b.net_profit)}
                  </span>
                </div>
                <div className="mt-1.5 flex justify-between text-[11px] text-zinc-500">
                  <span>Sales {formatMMK(b.net_sales)}</span>
                  <span>Food {b.food_cost_pct}%</span>
                  <span>OpEx {formatMMK(b.total_operating_expenses)}</span>
                </div>
              </div>
            ))}
          </div>

          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-zinc-200 text-zinc-500 dark:border-zinc-800">
                <tr>
                  <th className="py-2 pr-3">Branch</th>
                  <th className="py-2 pr-3 text-right">Sales</th>
                  <th className="py-2 pr-3 text-right">Food</th>
                  <th className="py-2 pr-3 text-right">%</th>
                  <th className="py-2 pr-3 text-right">Gross</th>
                  <th className="py-2 pr-3 text-right">OpEx</th>
                  <th className="py-2 text-right">Net</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {branchRows.map((b) => (
                  <tr key={b.branch_id ?? b.branch_name}>
                    <td className="py-2.5 pr-3 font-semibold">{b.branch_name}</td>
                    <td className="font-mono-num py-2.5 pr-3 text-right">
                      {formatMMK(b.net_sales)}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-right text-amber-700 dark:text-amber-300">
                      {formatMMK(b.total_food_cost)}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-right">
                      {b.food_cost_pct}%
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-right font-medium">
                      {formatMMK(b.gross_profit)}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-right">
                      {formatMMK(b.total_operating_expenses)}
                    </td>
                    <td
                      className={`font-mono-num py-2.5 text-right font-bold ${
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

      {/* Menu Profitability */}
      <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Award className="h-4 w-4 text-[#047857]" />
            <h3 className="text-sm font-bold">Menu Profit</h3>
          </div>

          <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto">
            {(["ALL", "STAR", "HIGH_MARGIN", "HIGH_VOLUME", "LOW_MARGIN"] as const).map(
              (cls) => (
                <button
                  key={cls}
                  type="button"
                  onClick={() => setClassFilter(cls)}
                  className={`h-7 shrink-0 rounded-lg px-2.5 text-[11px] font-semibold ${
                    classFilter === cls
                      ? "bg-[#047857] text-white"
                      : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {cls === "ALL" ? "All" : CLASS_BADGES[cls].label}
                </button>
              ),
            )}
          </div>
        </div>

        {/* Mobile Cards */}
        <div className="space-y-2 md:hidden">
          {menuProfitQuery.isLoading ? (
            <p className="py-6 text-center text-xs text-zinc-500">Loading...</p>
          ) : profitabilityRows.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-400">No sales</p>
          ) : (
            profitabilityRows.map((row) => {
              const badge = CLASS_BADGES[row.classification];
              return (
                <div
                  key={row.menu_item_id}
                  className="rounded-lg border border-zinc-200 p-3 text-xs dark:border-zinc-800"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-bold">{row.item_name}</span>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${badge.style}`}>
                      {badge.label}
                    </span>
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-500">
                    <span>{row.qty_sold}x · Rev {formatMMK(row.revenue)}</span>
                    <strong className="font-mono-num text-[#047857]">
                      {formatMMK(row.gross_profit)} ({row.margin_pct}%)
                    </strong>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Desktop Table */}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-200 text-zinc-500 dark:border-zinc-800">
              <tr>
                <th className="py-2 pr-3">Item</th>
                <th className="py-2 pr-3">Class</th>
                <th className="py-2 pr-3 text-right">Qty</th>
                <th className="py-2 pr-3 text-right">Rev</th>
                <th className="py-2 pr-3 text-right">COGS</th>
                <th className="py-2 pr-3 text-right">Profit</th>
                <th className="py-2 pr-3 text-right">Cost %</th>
                <th className="py-2 text-right">Margin</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {menuProfitQuery.isLoading ? (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-zinc-500">
                    Loading...
                  </td>
                </tr>
              ) : profitabilityRows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-zinc-500">
                    No sales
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
                      <td className="py-2.5 pr-3 font-semibold">{row.item_name}</td>
                      <td className="py-2.5 pr-3">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badge.style}`}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td className="font-mono-num py-2.5 pr-3 text-right">{row.qty_sold}</td>
                      <td className="font-mono-num py-2.5 pr-3 text-right">
                        {formatMMK(row.revenue)}
                      </td>
                      <td className="font-mono-num py-2.5 pr-3 text-right text-amber-700 dark:text-amber-300">
                        {formatMMK(row.total_cogs)}
                      </td>
                      <td className="font-mono-num py-2.5 pr-3 text-right font-bold text-[#047857] dark:text-emerald-400">
                        {formatMMK(row.gross_profit)}
                      </td>
                      <td className="font-mono-num py-2.5 pr-3 text-right">
                        {row.food_cost_pct}%
                      </td>
                      <td className="font-mono-num py-2.5 text-right font-semibold">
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
