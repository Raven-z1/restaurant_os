import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ChefHat, Plus, Save, Search, Trash2, X } from "lucide-react";

import { ApiError, inventoryApi, recipeApi } from "../lib/api";
import { formatMMK, toAmount } from "../lib/format";
import { usePosStore } from "../store/usePosStore";
import type { BranchStock, RecipeTargetSummary } from "../types/pos";

interface DraftRecipeLine {
  key: string;
  ingredientId: string;
  qtyBase: string;
  yieldLossPct: string;
}

export function RecipeBuilderPage() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const queryClient = useQueryClient();

  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [draftLines, setDraftLines] = useState<DraftRecipeLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const recipesQuery = useQuery({
    queryKey: ["recipes", activeBranchId],
    queryFn: recipeApi.listAll,
    enabled: Boolean(activeBranchId),
  });

  const stockQuery = useQuery({
    queryKey: ["branch-stock", activeBranchId],
    queryFn: inventoryApi.listStock,
    enabled: Boolean(activeBranchId),
  });

  const targets = recipesQuery.data ?? [];
  const stocks = stockQuery.data ?? [];

  const stockMap = useMemo(() => {
    const m = new Map<string, BranchStock>();
    for (const s of stocks) m.set(s.ingredient_id, s);
    return m;
  }, [stocks]);

  const filteredTargets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return targets.filter((t) =>
      q ? t.target_name.toLowerCase().includes(q) : true,
    );
  }, [targets, search]);

  const selectedTarget: RecipeTargetSummary | null = useMemo(() => {
    if (!targets.length) return null;
    const found = targets.find((t) => `${t.target_type}:${t.target_id}` === selectedKey);
    return found ?? targets[0];
  }, [targets, selectedKey]);

  useEffect(() => {
    if (!selectedTarget) {
      setDraftLines([]);
      return;
    }
    setSelectedKey(`${selectedTarget.target_type}:${selectedTarget.target_id}`);
    setDraftLines(
      selectedTarget.items.map((item) => ({
        key: item.id,
        ingredientId: item.ingredient_id,
        qtyBase: String(toAmount(item.qty_base)),
        yieldLossPct: String(toAmount(item.yield_loss_pct)),
      })),
    );
  }, [selectedTarget]);

  const liveSummary = useMemo(() => {
    if (!selectedTarget) {
      return { totalCost: 0, sellingPrice: 0, margin: 0, foodCostPct: 0 };
    }
    let totalCost = 0;
    for (const line of draftLines) {
      const stock = stockMap.get(line.ingredientId);
      const avgCost = stock ? toAmount(stock.avg_unit_cost) : 0;
      const qty = toAmount(line.qtyBase);
      const loss = Math.min(99.9, Math.max(0, toAmount(line.yieldLossPct)));
      const effectiveQty = qty > 0 ? qty / (1 - loss / 100) : 0;
      totalCost += effectiveQty * avgCost;
    }
    const sellingPrice = toAmount(selectedTarget.selling_price);
    const margin = sellingPrice - totalCost;
    const foodCostPct = sellingPrice > 0 ? (totalCost / sellingPrice) * 100 : 0;
    return { totalCost, sellingPrice, margin, foodCostPct };
  }, [draftLines, selectedTarget, stockMap]);

  const saveMutation = useMutation({
    mutationFn: () => {
      if (!selectedTarget) throw new Error("No target selected");
      const items = draftLines.map((l) => ({
        ingredient_id: l.ingredientId,
        qty_base: toAmount(l.qtyBase).toFixed(4),
        yield_loss_pct: Math.min(99.99, Math.max(0, toAmount(l.yieldLossPct))).toFixed(2),
      }));
      if (selectedTarget.target_type === "MENU_ITEM") {
        return recipeApi.setMenuItem(selectedTarget.target_id, items);
      }
      return recipeApi.setModifierOption(selectedTarget.target_id, items);
    },
    onSuccess: async (res) => {
      setError(null);
      setSavedNotice(`Saved recipe for "${res.target_name}" (${res.food_cost_pct}% food cost)`);
      await queryClient.invalidateQueries({ queryKey: ["recipes"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to save recipe");
    },
  });

  const handleAddIngredient = () => {
    setSavedNotice(null);
    const firstIng = stocks[0]?.ingredient_id ?? "";
    setDraftLines((prev) => [
      ...prev,
      {
        key: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        ingredientId: firstIng,
        qtyBase: "50",
        yieldLossPct: "0",
      },
    ]);
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setSavedNotice(null);
    if (draftLines.some((l) => !l.ingredientId || toAmount(l.qtyBase) <= 0)) {
      setError("Each ingredient row requires a valid ingredient and qty > 0.");
      return;
    }
    const ids = draftLines.map((l) => l.ingredientId);
    if (new Set(ids).size !== ids.length) {
      setError("Combine duplicate ingredients into one line before saving.");
      return;
    }
    saveMutation.mutate();
  };

  const highCostWarning = liveSummary.foodCostPct > 35 && draftLines.length > 0;

  return (
    <div className="space-y-4">
      {error && (
        <div className="flex items-center justify-between rounded-xl border border-rose-300 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {savedNotice && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-[#047857]" />
            <span>{savedNotice}</span>
          </div>
          <button type="button" onClick={() => setSavedNotice(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Target List */}
        <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E] lg:col-span-5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-zinc-400" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search dishes or modifier options..."
              className="w-full rounded-lg border border-zinc-300 bg-white py-2 pl-9 pr-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            />
          </div>

          <div className="mt-3 max-h-[540px] space-y-1.5 overflow-y-auto pr-1">
            {recipesQuery.isLoading ? (
              <p className="py-8 text-center text-sm text-zinc-500">Loading menu recipes...</p>
            ) : (
              filteredTargets.map((t) => {
                const key = `${t.target_type}:${t.target_id}`;
                const active = selectedTarget
                  ? `${selectedTarget.target_type}:${selectedTarget.target_id}` === key
                  : false;
                const pct = toAmount(t.food_cost_pct);
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setSavedNotice(null);
                      setError(null);
                      setSelectedKey(key);
                    }}
                    className={`flex w-full items-center justify-between rounded-xl border px-3 py-2.5 text-left transition ${
                      active
                        ? "border-[#047857] bg-[#047857]/10 dark:bg-emerald-950/40"
                        : "border-zinc-200 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900"
                    }`}
                  >
                    <div className="min-w-0 pr-2">
                      <p className="truncate text-sm font-semibold">{t.target_name}</p>
                      <p className="text-[11px] text-zinc-500">
                        {t.target_type === "MODIFIER_OPTION" ? "Modifier Add-on" : "Dish"} |{" "}
                        {t.items.length} ingredient{t.items.length === 1 ? "" : "s"} | Price{" "}
                        {formatMMK(t.selling_price)}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="font-mono-num text-xs font-bold">
                        {formatMMK(t.total_cost)}
                      </p>
                      {t.items.length === 0 ? (
                        <span className="text-[10px] text-zinc-400">No BOM</span>
                      ) : (
                        <span
                          className={`font-mono-num rounded px-1.5 py-0.5 text-[10px] font-bold ${
                            pct > 35
                              ? "bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-200"
                              : pct > 25
                                ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                                : "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                          }`}
                        >
                          {pct.toFixed(1)}%
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Recipe Editor */}
        <form
          onSubmit={handleSave}
          className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E] lg:col-span-7"
        >
          {!selectedTarget ? (
            <p className="py-16 text-center text-sm text-zinc-500">
              Select a dish or modifier option on the left to build its Recipe BOM.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-zinc-200 pb-4 dark:border-zinc-800">
                <div className="flex items-center gap-2.5">
                  <ChefHat className="h-5 w-5 text-[#047857]" />
                  <div>
                    <h2 className="text-base font-bold">{selectedTarget.target_name}</h2>
                    <p className="text-xs text-zinc-500">
                      Automatic ingredient deduction per unit sold on POS
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleAddIngredient}
                  disabled={stocks.length === 0}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-semibold hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Ingredient
                </button>
              </div>

              {/* Margin KPI Strip */}
              <div className="mt-4 grid grid-cols-3 gap-3">
                <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-900">
                  <p className="text-[11px] font-medium text-zinc-500">Selling Price</p>
                  <p className="font-mono-num mt-0.5 text-base font-bold">
                    {formatMMK(liveSummary.sellingPrice)}
                  </p>
                </div>
                <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-900">
                  <p className="text-[11px] font-medium text-zinc-500">Recipe COGS</p>
                  <p className="font-mono-num mt-0.5 text-base font-bold text-[#047857] dark:text-emerald-400">
                    {formatMMK(liveSummary.totalCost)}
                  </p>
                </div>
                <div
                  className={`rounded-xl p-3 ${
                    highCostWarning
                      ? "bg-rose-50 dark:bg-rose-950/50"
                      : "bg-zinc-50 dark:bg-zinc-900"
                  }`}
                >
                  <p className="text-[11px] font-medium text-zinc-500">Food Cost %</p>
                  <p
                    className={`font-mono-num mt-0.5 text-base font-bold ${
                      highCostWarning
                        ? "text-rose-700 dark:text-rose-300"
                        : "text-zinc-900 dark:text-zinc-100"
                    }`}
                  >
                    {liveSummary.foodCostPct.toFixed(2)}%
                  </p>
                </div>
              </div>

              {highCostWarning && (
                <div className="mt-3 flex items-center gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>
                    Food Cost % exceeds 35% target margin ({liveSummary.foodCostPct.toFixed(1)}%).
                    Consider reviewing portion size or menu pricing.
                  </span>
                </div>
              )}

              {/* BOM Lines */}
              <div className="mt-4 space-y-2.5">
                {draftLines.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-zinc-300 py-8 text-center text-xs text-zinc-500 dark:border-zinc-700">
                    No ingredients linked yet. Orders for this item will record 0 COGS until a
                    recipe is saved.
                  </p>
                ) : (
                  draftLines.map((line) => {
                    const stock = stockMap.get(line.ingredientId);
                    const avgCost = stock ? toAmount(stock.avg_unit_cost) : 0;
                    const qty = toAmount(line.qtyBase);
                    const loss = Math.min(99.9, Math.max(0, toAmount(line.yieldLossPct)));
                    const effQty = qty > 0 ? qty / (1 - loss / 100) : 0;
                    const lineCost = effQty * avgCost;

                    return (
                      <div
                        key={line.key}
                        className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-900/40"
                      >
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12 sm:items-end">
                          <div className="sm:col-span-5">
                            <label className="text-[11px] font-semibold text-zinc-500">
                              Ingredient
                            </label>
                            <select
                              value={line.ingredientId}
                              onChange={(e) =>
                                setDraftLines((prev) =>
                                  prev.map((p) =>
                                    p.key === line.key
                                      ? { ...p, ingredientId: e.target.value }
                                      : p,
                                  ),
                                )
                              }
                              className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                            >
                              {stocks.map((s) => (
                                <option key={s.ingredient_id} value={s.ingredient_id}>
                                  {s.ingredient_name} ({s.base_unit} @{" "}
                                  {toAmount(s.avg_unit_cost).toFixed(2)} Ks)
                                </option>
                              ))}
                            </select>
                          </div>

                          <div className="sm:col-span-3">
                            <label className="text-[11px] font-semibold text-zinc-500">
                              Net Qty ({stock?.base_unit ?? "base"})
                            </label>
                            <input
                              type="number"
                              step="0.0001"
                              min="0.0001"
                              value={line.qtyBase}
                              onChange={(e) =>
                                setDraftLines((prev) =>
                                  prev.map((p) =>
                                    p.key === line.key
                                      ? { ...p, qtyBase: e.target.value }
                                      : p,
                                  ),
                                )
                              }
                              className="font-mono-num mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                            />
                          </div>

                          <div className="sm:col-span-3">
                            <label className="text-[11px] font-semibold text-zinc-500">
                              Yield Loss %
                            </label>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              max="99.9"
                              value={line.yieldLossPct}
                              onChange={(e) =>
                                setDraftLines((prev) =>
                                  prev.map((p) =>
                                    p.key === line.key
                                      ? { ...p, yieldLossPct: e.target.value }
                                      : p,
                                  ),
                                )
                              }
                              className="font-mono-num mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                            />
                          </div>

                          <div className="flex justify-end sm:col-span-1">
                            <button
                              type="button"
                              onClick={() =>
                                setDraftLines((prev) =>
                                  prev.filter((p) => p.key !== line.key),
                                )
                              }
                              className="rounded-lg border border-zinc-200 p-2 text-zinc-500 hover:bg-rose-50 hover:text-rose-600 dark:border-zinc-700"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </div>

                        {stock && (
                          <div className="mt-2 flex items-center justify-between text-xs text-zinc-500">
                            <span>
                              Gross Deducted:{" "}
                              <strong className="font-mono-num text-zinc-800 dark:text-zinc-200">
                                {effQty.toFixed(2)} {stock.base_unit}
                              </strong>
                            </span>
                            <span>
                              Line Cost:{" "}
                              <strong className="font-mono-num text-[#047857] dark:text-emerald-400">
                                {formatMMK(lineCost)}
                              </strong>
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              <div className="mt-5 flex justify-end border-t border-zinc-200 pt-4 dark:border-zinc-800">
                <button
                  type="submit"
                  disabled={saveMutation.isPending}
                  className="inline-flex min-h-[42px] items-center gap-2 rounded-xl bg-[#047857] px-5 text-sm font-bold text-white shadow-sm hover:bg-emerald-800 disabled:opacity-60"
                >
                  <Save className="h-4 w-4" />
                  {saveMutation.isPending ? "Saving..." : "Save Recipe BOM"}
                </button>
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  );
}
