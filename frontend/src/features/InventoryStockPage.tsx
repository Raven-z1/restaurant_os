import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  History,
  Layers,
  Plus,
  Search,
  Scale,
  Trash2,
  X,
} from "lucide-react";

import { ApiError, ingredientApi, inventoryApi } from "../lib/api";
import { formatMMK, formatYangonDateTime, toAmount } from "../lib/format";
import { usePosStore } from "../store/usePosStore";
import type { BaseUnit, BranchStock } from "../types/pos";

const UOM_PRESETS: Record<BaseUnit, Array<{ label: string; factor: string }>> = {
  g: [
    { label: "kg", factor: "1000.0000" },
    { label: "Viss (ပိဿာ)", factor: "1632.9300" },
    { label: "Tical (ကျပ်သား)", factor: "16.3300" },
    { label: "Pyi (ပြည်)", factor: "2130.0000" },
  ],
  ml: [
    { label: "Liter (L)", factor: "1000.0000" },
    { label: "Viss (ပိဿာ)", factor: "1632.9300" },
  ],
  pcs: [
    { label: "Tray 30", factor: "30.0000" },
    { label: "Crate 24", factor: "24.0000" },
    { label: "Pack 10", factor: "10.0000" },
  ],
};

function formatQty(value: string | number): string {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return "0";
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(num);
}

export function InventoryStockPage() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const queryClient = useQueryClient();

  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("ALL");
  const [alertsOnly, setAlertsOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Create ingredient modal state
  const [showNewModal, setShowNewModal] = useState(false);
  const [newName, setNewName] = useState("");
  const [newSku, setNewSku] = useState("");
  const [newCategory, setNewCategory] = useState("Dry Goods");
  const [newBaseUnit, setNewBaseUnit] = useState<BaseUnit>("g");
  const [newThreshold, setNewThreshold] = useState("1000");
  const [selectedPresets, setSelectedPresets] = useState<string[]>(["kg", "Viss (ပိဿာ)"]);

  // UOM modal state
  const [uomTarget, setUomTarget] = useState<BranchStock | null>(null);
  const [uomName, setUomName] = useState("");
  const [uomFactor, setUomFactor] = useState("");

  // Ledger slide-over drawer
  const [ledgerTarget, setLedgerTarget] = useState<BranchStock | null>(null);

  const stockQuery = useQuery({
    queryKey: ["branch-stock", activeBranchId],
    queryFn: inventoryApi.listStock,
    enabled: Boolean(activeBranchId),
  });

  const movementsQuery = useQuery({
    queryKey: ["stock-movements", activeBranchId, ledgerTarget?.ingredient_id],
    queryFn: () => inventoryApi.listMovements(ledgerTarget!.ingredient_id),
    enabled: Boolean(activeBranchId && ledgerTarget),
  });

  const createIngredientMutation = useMutation({
    mutationFn: () => {
      const presets = UOM_PRESETS[newBaseUnit].filter((p) =>
        selectedPresets.includes(p.label),
      );
      return ingredientApi.create({
        name: newName.trim(),
        sku: newSku.trim() || null,
        category: newCategory.trim(),
        base_unit: newBaseUnit,
        low_stock_threshold: newThreshold || "0",
        uoms: presets.map((p) => ({
          unit_name: p.label,
          to_base_factor: p.factor,
        })),
      });
    },
    onSuccess: async () => {
      setShowNewModal(false);
      setNewName("");
      setNewSku("");
      setNewThreshold("1000");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["ingredients"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to create ingredient");
    },
  });

  const addUomMutation = useMutation({
    mutationFn: () =>
      ingredientApi.addUom(uomTarget!.ingredient_id, {
        unit_name: uomName.trim(),
        to_base_factor: uomFactor,
      }),
    onSuccess: async () => {
      setUomName("");
      setUomFactor("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["ingredients"] });
      const fresh = await inventoryApi.listStock();
      const updated = fresh.find((s) => s.ingredient_id === uomTarget?.ingredient_id) ?? null;
      setUomTarget(updated);
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to add UOM");
    },
  });

  const deleteUomMutation = useMutation({
    mutationFn: ({ ingredientId, uomId }: { ingredientId: string; uomId: string }) =>
      ingredientApi.deleteUom(ingredientId, uomId),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["ingredients"] });
      const fresh = await inventoryApi.listStock();
      const updated = fresh.find((s) => s.ingredient_id === uomTarget?.ingredient_id) ?? null;
      setUomTarget(updated);
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to delete UOM");
    },
  });

  const stocks = stockQuery.data ?? [];

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const s of stocks) set.add(s.category);
    return ["ALL", ...Array.from(set).sort()];
  }, [stocks]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return stocks.filter((s) => {
      if (categoryFilter !== "ALL" && s.category !== categoryFilter) return false;
      if (alertsOnly && !s.is_low_stock && !s.is_negative) return false;
      if (!q) return true;
      return (
        s.ingredient_name.toLowerCase().includes(q) ||
        (s.sku ?? "").toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q)
      );
    });
  }, [stocks, categoryFilter, alertsOnly, search]);

  const summary = useMemo(() => {
    let totalValuation = 0;
    let lowCount = 0;
    let negativeCount = 0;
    for (const s of stocks) {
      totalValuation += toAmount(s.stock_value);
      if (s.is_negative) negativeCount += 1;
      else if (s.is_low_stock) lowCount += 1;
    }
    return {
      totalSkus: stocks.length,
      totalValuation,
      lowCount,
      negativeCount,
    };
  }, [stocks]);

  const handleBaseUnitChange = (unit: BaseUnit) => {
    setNewBaseUnit(unit);
    setSelectedPresets(UOM_PRESETS[unit].slice(0, 2).map((u) => u.label));
  };

  const togglePreset = (label: string) => {
    setSelectedPresets((prev) =>
      prev.includes(label) ? prev.filter((p) => p !== label) : [...prev, label],
    );
  };

  return (
    <div className="space-y-5">
      {error && (
        <div className="flex items-center justify-between rounded-xl border border-rose-300 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="p-1">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
            Active Ingredients
          </p>
          <p className="font-mono-num mt-1 text-2xl font-bold">{summary.totalSkus}</p>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
            Branch Stock Valuation
          </p>
          <p className="font-mono-num mt-1 text-2xl font-bold text-[#047857] dark:text-emerald-400">
            {formatMMK(summary.totalValuation)}
          </p>
        </div>
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-4 dark:border-amber-900/60 dark:bg-amber-950/30">
          <p className="text-xs font-medium text-amber-800 dark:text-amber-300">
            Low Stock Alerts
          </p>
          <p className="font-mono-num mt-1 text-2xl font-bold text-amber-700 dark:text-amber-200">
            {summary.lowCount}
          </p>
        </div>
        <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-4 dark:border-rose-900/60 dark:bg-rose-950/30">
          <p className="text-xs font-medium text-rose-800 dark:text-rose-300">
            Negative Balances
          </p>
          <p className="font-mono-num mt-1 text-2xl font-bold text-rose-700 dark:text-rose-200">
            {summary.negativeCount}
          </p>
        </div>
      </div>

      {/* Controls Bar */}
      <div className="flex flex-col gap-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E] md:flex-row md:items-center md:justify-between">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1 max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-zinc-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search ingredient or SKU..."
              className="w-full rounded-lg border border-zinc-300 bg-white py-2 pl-9 pr-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategoryFilter(cat)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  categoryFilter === cat
                    ? "bg-[#047857] text-white"
                    : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setAlertsOnly((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
              alertsOnly
                ? "border-amber-500 bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
                : "border-zinc-300 text-zinc-600 dark:border-zinc-700 dark:text-zinc-300"
            }`}
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            Alerts Only
          </button>
        </div>

        <button
          type="button"
          onClick={() => setShowNewModal(true)}
          className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg bg-[#047857] px-4 text-xs font-bold text-white shadow-sm hover:bg-emerald-800"
        >
          <Plus className="h-4 w-4" />
          New Ingredient
        </button>
      </div>

      {/* Stock Table */}
      <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50/80 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/50 dark:text-zinc-400">
              <tr>
                <th className="px-4 py-3">Ingredient</th>
                <th className="px-4 py-3">Category</th>
                <th className="px-4 py-3 text-right">On Hand</th>
                <th className="px-4 py-3 text-right">Avg Unit Cost (WAC)</th>
                <th className="px-4 py-3 text-right">Stock Value</th>
                <th className="px-4 py-3">Market UOMs</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {stockQuery.isLoading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-zinc-500">
                    Loading branch stock levels...
                  </td>
                </tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-zinc-500">
                    No matching ingredients found.
                  </td>
                </tr>
              ) : (
                filtered.map((s) => (
                  <tr
                    key={s.ingredient_id}
                    className="hover:bg-zinc-50/70 dark:hover:bg-zinc-900/40"
                  >
                    <td className="px-4 py-3">
                      <p className="font-semibold text-zinc-900 dark:text-zinc-100">
                        {s.ingredient_name}
                      </p>
                      <p className="text-xs text-zinc-500">
                        {s.sku ? `${s.sku} | ` : ""}Alert &le;{" "}
                        {formatQty(s.low_stock_threshold)} {s.base_unit}
                      </p>
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-zinc-600 dark:text-zinc-300">
                      {s.category}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex flex-col items-end gap-1">
                        <span
                          className={`font-mono-num text-sm font-bold ${
                            s.is_negative
                              ? "text-rose-600 dark:text-rose-400"
                              : s.is_low_stock
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-zinc-900 dark:text-zinc-100"
                          }`}
                        >
                          {formatQty(s.on_hand_qty)} {s.base_unit}
                        </span>
                        {s.is_negative ? (
                          <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-800 dark:bg-rose-950 dark:text-rose-200">
                            NEGATIVE
                          </span>
                        ) : s.is_low_stock ? (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                            LOW STOCK
                          </span>
                        ) : (
                          <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
                            HEALTHY
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="font-mono-num px-4 py-3 text-right text-xs">
                      {formatMMK(s.avg_unit_cost)} / {s.base_unit}
                    </td>
                    <td className="font-mono-num px-4 py-3 text-right font-semibold">
                      {formatMMK(s.stock_value)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1">
                        {s.uoms.map((u) => (
                          <span
                            key={u.id}
                            className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] dark:border-zinc-700 dark:bg-zinc-900"
                          >
                            {u.unit_name} ({formatQty(u.to_base_factor)}
                            {s.base_unit})
                          </span>
                        ))}
                        <button
                          type="button"
                          onClick={() => setUomTarget(s)}
                          className="inline-flex items-center gap-1 rounded-md border border-dashed border-zinc-300 px-2 py-0.5 text-[11px] font-semibold text-zinc-600 hover:border-[#047857] hover:text-[#047857] dark:border-zinc-700 dark:text-zinc-300"
                        >
                          <Scale className="h-3 w-3" />
                          UOMs
                        </button>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => setLedgerTarget(s)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                      >
                        <History className="h-3.5 w-3.5" />
                        Ledger
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* New Ingredient Modal */}
      {showNewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-2xl border border-zinc-200 bg-white p-5 shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E]">
            <div className="flex items-center justify-between border-b border-zinc-200 pb-3 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <Layers className="h-5 w-5 text-[#047857]" />
                <h3 className="text-base font-bold">New Ingredient & Market UOMs</h3>
              </div>
              <button type="button" onClick={() => setShowNewModal(false)}>
                <X className="h-5 w-5 text-zinc-400" />
              </button>
            </div>

            <form
              className="mt-4 space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (!newName.trim()) return;
                createIngredientMutation.mutate();
              }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                    Ingredient Name *
                  </label>
                  <input
                    required
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="e.g. Pork Belly"
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
                <div>
                  <label className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                    SKU (Optional)
                  </label>
                  <input
                    value={newSku}
                    onChange={(e) => setNewSku(e.target.value)}
                    placeholder="ING-MEAT-002"
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                    Category *
                  </label>
                  <input
                    required
                    value={newCategory}
                    onChange={(e) => setNewCategory(e.target.value)}
                    list="ing-cat-suggestions"
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                  <datalist id="ing-cat-suggestions">
                    <option value="Meat" />
                    <option value="Dry Goods" />
                    <option value="Beverage" />
                    <option value="Dairy" />
                    <option value="Produce" />
                    <option value="Packaging" />
                  </datalist>
                </div>
                <div>
                  <label className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                    Base Unit *
                  </label>
                  <select
                    value={newBaseUnit}
                    onChange={(e) => handleBaseUnitChange(e.target.value as BaseUnit)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    <option value="g">Gram (g)</option>
                    <option value="ml">Milliliter (ml)</option>
                    <option value="pcs">Piece (pcs)</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                    Low Stock Alert ({newBaseUnit})
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={newThreshold}
                    onChange={(e) => setNewThreshold(e.target.value)}
                    className="font-mono-num mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              </div>

              <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-900/50">
                <p className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                  Preset Market Conversion Units (auto-linked)
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {UOM_PRESETS[newBaseUnit].map((preset) => {
                    const active = selectedPresets.includes(preset.label);
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => togglePreset(preset.label)}
                        className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${
                          active
                            ? "border-[#047857] bg-[#047857]/10 text-[#047857] dark:text-emerald-300"
                            : "border-zinc-300 text-zinc-600 dark:border-zinc-700 dark:text-zinc-400"
                        }`}
                      >
                        {preset.label} = {formatQty(preset.factor)} {newBaseUnit}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowNewModal(false)}
                  className="rounded-lg border border-zinc-300 px-4 py-2 text-xs font-semibold dark:border-zinc-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={createIngredientMutation.isPending}
                  className="rounded-lg bg-[#047857] px-4 py-2 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-60"
                >
                  {createIngredientMutation.isPending ? "Saving..." : "Create Ingredient"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manage UOM Modal */}
      {uomTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white p-5 shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E]">
            <div className="flex items-center justify-between border-b border-zinc-200 pb-3 dark:border-zinc-800">
              <div>
                <h3 className="text-base font-bold">Market UOMs: {uomTarget.ingredient_name}</h3>
                <p className="text-xs text-zinc-500">
                  Base unit: <span className="font-bold">{uomTarget.base_unit}</span>
                </p>
              </div>
              <button type="button" onClick={() => setUomTarget(null)}>
                <X className="h-5 w-5 text-zinc-400" />
              </button>
            </div>

            <div className="mt-4 space-y-2">
              {uomTarget.uoms.length === 0 ? (
                <p className="text-xs text-zinc-500">
                  No custom market units configured yet.
                </p>
              ) : (
                uomTarget.uoms.map((u) => (
                  <div
                    key={u.id}
                    className="flex items-center justify-between rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
                  >
                    <div>
                      <span className="font-bold">{u.unit_name}</span>
                      <span className="ml-2 text-zinc-500">
                        = {formatQty(u.to_base_factor)} {uomTarget.base_unit}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        deleteUomMutation.mutate({
                          ingredientId: uomTarget.ingredient_id,
                          uomId: u.id,
                        })
                      }
                      className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800">
              <p className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                Quick Presets
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {UOM_PRESETS[uomTarget.base_unit].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => {
                      setUomName(p.label);
                      setUomFactor(p.factor);
                    }}
                    className="rounded border border-zinc-300 px-2 py-1 text-[11px] hover:border-[#047857] dark:border-zinc-700"
                  >
                    + {p.label} ({formatQty(p.factor)})
                  </button>
                ))}
              </div>

              <form
                className="mt-3 grid grid-cols-5 gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!uomName.trim() || Number(uomFactor) <= 0) return;
                  addUomMutation.mutate();
                }}
              >
                <input
                  required
                  value={uomName}
                  onChange={(e) => setUomName(e.target.value)}
                  placeholder="Unit name"
                  className="col-span-3 rounded-lg border border-zinc-300 px-2.5 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
                <input
                  required
                  type="number"
                  step="0.0001"
                  min="0.0001"
                  value={uomFactor}
                  onChange={(e) => setUomFactor(e.target.value)}
                  placeholder={`in ${uomTarget.base_unit}`}
                  className="font-mono-num col-span-2 rounded-lg border border-zinc-300 px-2.5 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
                <button
                  type="submit"
                  disabled={addUomMutation.isPending}
                  className="col-span-5 rounded-lg bg-[#047857] py-2 text-xs font-bold text-white hover:bg-emerald-800"
                >
                  {addUomMutation.isPending ? "Adding..." : "Add Conversion Unit"}
                </button>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* Movement Ledger Slide-over Drawer */}
      {ledgerTarget && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/50">
          <div className="flex h-full w-full max-w-xl flex-col border-l border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E]">
            <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-4 dark:border-zinc-800">
              <div>
                <h3 className="text-base font-bold">
                  Movement Ledger: {ledgerTarget.ingredient_name}
                </h3>
                <p className="text-xs text-zinc-500">
                  Current Stock: {formatQty(ledgerTarget.on_hand_qty)}{" "}
                  {ledgerTarget.base_unit} | WAC: {formatMMK(ledgerTarget.avg_unit_cost)}
                </p>
              </div>
              <button type="button" onClick={() => setLedgerTarget(null)}>
                <X className="h-5 w-5 text-zinc-400" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {movementsQuery.isLoading ? (
                <p className="py-8 text-center text-sm text-zinc-500">
                  Loading audit movements...
                </p>
              ) : (movementsQuery.data?.length ?? 0) === 0 ? (
                <p className="py-8 text-center text-sm text-zinc-500">
                  No stock movements recorded yet for this branch.
                </p>
              ) : (
                <div className="space-y-2">
                  {movementsQuery.data!.map((m) => {
                    const delta = toAmount(m.qty_delta);
                    const isPositive = delta > 0;
                    const isZeroVoidWastage = delta === 0;
                    return (
                      <div
                        key={m.id}
                        className="rounded-xl border border-zinc-200 p-3 text-xs dark:border-zinc-800"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="rounded bg-zinc-100 px-2 py-0.5 font-mono text-[11px] font-bold dark:bg-zinc-800">
                            {m.movement_type}
                          </span>
                          <span className="text-zinc-500">
                            {formatYangonDateTime(m.created_at)}
                          </span>
                        </div>
                        <div className="mt-2 flex items-baseline justify-between">
                          <span
                            className={`font-mono-num text-sm font-bold ${
                              isPositive
                                ? "text-emerald-700 dark:text-emerald-400"
                                : isZeroVoidWastage
                                  ? "text-amber-700 dark:text-amber-400"
                                  : "text-rose-700 dark:text-rose-400"
                            }`}
                          >
                            {isPositive ? "+" : ""}
                            {formatQty(m.qty_delta)} {m.base_unit ?? ledgerTarget.base_unit}
                          </span>
                          <span className="font-mono-num text-zinc-600 dark:text-zinc-300">
                            Total Cost: {formatMMK(m.total_cost)}
                          </span>
                        </div>
                        {m.reason && (
                          <p className="mt-1 text-zinc-600 dark:text-zinc-400">{m.reason}</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
