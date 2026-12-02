import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeft, CheckCircle2, ClipboardCheck, Flame, X } from "lucide-react";

import { ApiError, branchApi, inventoryApi } from "../lib/api";
import { formatMMK, formatYangonDateTime, toAmount } from "../lib/format";
import { usePosStore } from "../store/usePosStore";

export function StockOperationsPage() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const queryClient = useQueryClient();

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Wastage state
  const [wasteIngId, setWasteIngId] = useState("");
  const [wasteQty, setWasteQty] = useState("");
  const [wasteReason, setWasteReason] = useState("");

  // Inter-branch transfer state
  const [transferToBranchId, setTransferToBranchId] = useState("");
  const [transferIngId, setTransferIngId] = useState("");
  const [transferQty, setTransferQty] = useState("");
  const [transferNotes, setTransferNotes] = useState("");

  // Stocktake state
  const [stocktakeNotes, setStocktakeNotes] = useState("");
  const [countedMap, setCountedMap] = useState<Record<string, string>>({});

  const stockQuery = useQuery({
    queryKey: ["branch-stock", activeBranchId],
    queryFn: inventoryApi.listStock,
    enabled: Boolean(activeBranchId),
  });

  const branchesQuery = useQuery({
    queryKey: ["branches"],
    queryFn: branchApi.list,
  });

  const stocktakesQuery = useQuery({
    queryKey: ["stocktakes", activeBranchId],
    queryFn: inventoryApi.listStocktakes,
    enabled: Boolean(activeBranchId),
  });

  const stocks = stockQuery.data ?? [];
  const otherBranches = useMemo(
    () => (branchesQuery.data ?? []).filter((b) => b.id !== activeBranchId),
    [branchesQuery.data, activeBranchId],
  );

  const wasteIng = stocks.find((s) => s.ingredient_id === wasteIngId) ?? stocks[0] ?? null;
  const transferIng =
    stocks.find((s) => s.ingredient_id === transferIngId) ?? stocks[0] ?? null;

  const wastageMutation = useMutation({
    mutationFn: () =>
      inventoryApi.recordWastage({
        ingredient_id: wasteIng!.ingredient_id,
        qty_base: toAmount(wasteQty).toFixed(4),
        reason: wasteReason.trim(),
      }),
    onSuccess: async (mv) => {
      setWasteQty("");
      setWasteReason("");
      setError(null);
      setNotice(
        `Logged wastage for ${mv.ingredient_name}: ${formatMMK(mv.total_cost)}`,
      );
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      await queryClient.invalidateQueries({ queryKey: ["pnl"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to record wastage");
    },
  });

  const transferMutation = useMutation({
    mutationFn: () =>
      inventoryApi.createTransfer({
        from_branch_id: activeBranchId,
        to_branch_id: transferToBranchId || otherBranches[0]?.id,
        ingredient_id: transferIng!.ingredient_id,
        qty_base: toAmount(transferQty).toFixed(4),
        notes: transferNotes.trim() || null,
      }),
    onSuccess: async (res) => {
      setTransferQty("");
      setTransferNotes("");
      setError(null);
      setNotice(
        `Transferred ${Math.abs(toAmount(res.in_movement.qty_delta))} ${res.in_movement.base_unit ?? ""} (${formatMMK(res.in_movement.total_cost)})`,
      );
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to transfer stock");
    },
  });

  const stocktakeMutation = useMutation({
    mutationFn: () => {
      const items = Object.entries(countedMap)
        .filter(([, val]) => val.trim() !== "")
        .map(([ingredient_id, val]) => ({
          ingredient_id,
          counted_qty: Math.max(0, toAmount(val)).toFixed(4),
        }));
      return inventoryApi.createStocktake({
        notes: stocktakeNotes.trim() || null,
        items,
      });
    },
    onSuccess: async (st) => {
      setCountedMap({});
      setStocktakeNotes("");
      setError(null);
      setNotice(
        `Reconciled physical stocktake across ${st.items.length} ingredient(s).`,
      );
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["stocktakes"] });
      await queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      await queryClient.invalidateQueries({ queryKey: ["pnl"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to reconcile stocktake");
    },
  });

  const enteredStocktakeCount = Object.values(countedMap).filter(
    (v) => v.trim() !== "",
  ).length;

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

      {notice && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-[#047857]" />
            <span>{notice}</span>
          </div>
          <button type="button" onClick={() => setNotice(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Daily Wastage Form */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!wasteIng || toAmount(wasteQty) <= 0 || wasteReason.trim().length < 2) {
              setError("Enter ingredient, quantity > 0, and wastage reason.");
              return;
            }
            wastageMutation.mutate();
          }}
          className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]"
        >
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-3 dark:border-zinc-800">
            <Flame className="h-5 w-5 text-rose-600" />
            <div>
              <h3 className="text-base font-bold">Record Wastage / Spoilage</h3>
              <p className="text-xs text-zinc-500">
                Directly hits P&L Wastage & Shrinkage at current branch WAC
              </p>
            </div>
          </div>

          <div className="mt-4 space-y-3">
            <div>
              <label className="text-xs font-semibold">Ingredient</label>
              <select
                value={wasteIng?.ingredient_id ?? ""}
                onChange={(e) => setWasteIngId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              >
                {stocks.map((s) => (
                  <option key={s.ingredient_id} value={s.ingredient_id}>
                    {s.ingredient_name} ({toAmount(s.on_hand_qty).toFixed(2)} {s.base_unit} on hand)
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-semibold">
                  Qty Wasted ({wasteIng?.base_unit ?? "base"})
                </label>
                <input
                  required
                  type="number"
                  step="0.0001"
                  min="0.0001"
                  value={wasteQty}
                  onChange={(e) => setWasteQty(e.target.value)}
                  className="font-mono-num mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
              <div className="flex flex-col justify-end rounded-lg bg-zinc-50 px-3 py-2 dark:bg-zinc-900">
                <span className="text-[11px] text-zinc-500">Estimated Cost Impact</span>
                <span className="font-mono-num text-sm font-bold text-rose-600 dark:text-rose-400">
                  {formatMMK(
                    toAmount(wasteQty) *
                      (wasteIng ? toAmount(wasteIng.avg_unit_cost) : 0),
                  )}
                </span>
              </div>
            </div>

            <div>
              <label className="text-xs font-semibold">Reason *</label>
              <input
                required
                value={wasteReason}
                onChange={(e) => setWasteReason(e.target.value)}
                placeholder="e.g. Spoiled in chiller, spilled pot, staff meal"
                className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>

            <button
              type="submit"
              disabled={wastageMutation.isPending || !wasteIng}
              className="w-full rounded-xl bg-rose-600 py-2.5 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-60"
            >
              {wastageMutation.isPending ? "Recording..." : "Deduct & Log Wastage"}
            </button>
          </div>
        </form>

        {/* Inter-Branch Transfer Form */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!transferIng || toAmount(transferQty) <= 0 || otherBranches.length === 0) {
              setError("Select destination branch, ingredient, and qty > 0.");
              return;
            }
            transferMutation.mutate();
          }}
          className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]"
        >
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-3 dark:border-zinc-800">
            <ArrowRightLeft className="h-5 w-5 text-[#047857]" />
            <div>
              <h3 className="text-base font-bold">Inter-Branch Stock Transfer</h3>
              <p className="text-xs text-zinc-500">
                Moves stock at source branch WAC and blends into destination WAC
              </p>
            </div>
          </div>

          {otherBranches.length === 0 ? (
            <p className="py-12 text-center text-xs text-zinc-500">
              Create at least 2 active branches under Admin to transfer stock between locations.
            </p>
          ) : (
            <div className="mt-4 space-y-3">
              <div>
                <label className="text-xs font-semibold">Destination Branch</label>
                <select
                  value={transferToBranchId || otherBranches[0]?.id || ""}
                  onChange={(e) => setTransferToBranchId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                >
                  {otherBranches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold">Ingredient</label>
                  <select
                    value={transferIng?.ingredient_id ?? ""}
                    onChange={(e) => setTransferIngId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    {stocks.map((s) => (
                      <option key={s.ingredient_id} value={s.ingredient_id}>
                        {s.ingredient_name} ({s.base_unit})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="text-xs font-semibold">
                    Qty ({transferIng?.base_unit ?? "base"})
                  </label>
                  <input
                    required
                    type="number"
                    step="0.0001"
                    min="0.0001"
                    value={transferQty}
                    onChange={(e) => setTransferQty(e.target.value)}
                    className="font-mono-num mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs font-semibold">Transfer Note (Optional)</label>
                <input
                  value={transferNotes}
                  onChange={(e) => setTransferNotes(e.target.value)}
                  placeholder="e.g. Weekend kitchen restock"
                  className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>

              <button
                type="submit"
                disabled={transferMutation.isPending || !transferIng}
                className="w-full rounded-xl bg-[#047857] py-2.5 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-60"
              >
                {transferMutation.isPending ? "Transferring..." : "Execute Branch Transfer"}
              </button>
            </div>
          )}
        </form>
      </div>

      {/* Physical Stocktake Reconciliation */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (enteredStocktakeCount === 0) {
            setError("Enter at least one physical count before reconciling.");
            return;
          }
          stocktakeMutation.mutate();
        }}
        className="overflow-hidden rounded-2xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#161A1E]"
      >
        <div className="flex flex-col gap-3 border-b border-zinc-200 p-5 sm:flex-row sm:items-center sm:justify-between dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <ClipboardCheck className="h-5 w-5 text-[#047857]" />
            <div>
              <h3 className="text-base font-bold">Physical Stocktake Count Sheet</h3>
              <p className="text-xs text-zinc-500">
                Leave blank for items not counted; negative variance is recorded as shrinkage
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              value={stocktakeNotes}
              onChange={(e) => setStocktakeNotes(e.target.value)}
              placeholder="Stocktake note (e.g. Closing count)"
              className="rounded-lg border border-zinc-300 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <button
              type="submit"
              disabled={stocktakeMutation.isPending || enteredStocktakeCount === 0}
              className="rounded-xl bg-[#047857] px-4 py-2 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
            >
              Reconcile ({enteredStocktakeCount})
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50/70 text-xs font-semibold uppercase text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/40">
              <tr>
                <th className="px-4 py-3">Ingredient</th>
                <th className="px-4 py-3 text-right">System Qty</th>
                <th className="px-4 py-3 text-right">Physical Count</th>
                <th className="px-4 py-3 text-right">Variance Qty</th>
                <th className="px-4 py-3 text-right">Variance Value</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {stocks.map((s) => {
                const rawVal = countedMap[s.ingredient_id] ?? "";
                const hasVal = rawVal.trim() !== "";
                const sys = toAmount(s.on_hand_qty);
                const counted = hasVal ? Math.max(0, toAmount(rawVal)) : sys;
                const variance = hasVal ? counted - sys : 0;
                const varianceCost = variance * toAmount(s.avg_unit_cost);

                return (
                  <tr key={s.ingredient_id}>
                    <td className="px-4 py-2.5 font-medium">
                      {s.ingredient_name}{" "}
                      <span className="text-xs text-zinc-400">({s.base_unit})</span>
                    </td>
                    <td className="font-mono-num px-4 py-2.5 text-right text-xs">
                      {sys.toLocaleString("en-US", { maximumFractionDigits: 2 })} {s.base_unit}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={rawVal}
                        onChange={(e) =>
                          setCountedMap((prev) => ({
                            ...prev,
                            [s.ingredient_id]: e.target.value,
                          }))
                        }
                        placeholder="Count..."
                        className="font-mono-num w-32 rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-right text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </td>
                    <td
                      className={`font-mono-num px-4 py-2.5 text-right text-xs font-bold ${
                        !hasVal || Math.abs(variance) < 0.001
                          ? "text-zinc-400"
                          : variance < 0
                            ? "text-rose-600 dark:text-rose-400"
                            : "text-emerald-700 dark:text-emerald-400"
                      }`}
                    >
                      {!hasVal
                        ? "-"
                        : `${variance > 0 ? "+" : ""}${variance.toFixed(2)} ${s.base_unit}`}
                    </td>
                    <td
                      className={`font-mono-num px-4 py-2.5 text-right text-xs font-semibold ${
                        !hasVal || Math.abs(variance) < 0.001
                          ? "text-zinc-400"
                          : variance < 0
                            ? "text-rose-600 dark:text-rose-400"
                            : "text-emerald-700 dark:text-emerald-400"
                      }`}
                    >
                      {!hasVal ? "-" : formatMMK(varianceCost)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </form>

      {/* Recent Stocktakes */}
      {(stocktakesQuery.data?.length ?? 0) > 0 && (
        <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <h4 className="text-xs font-bold uppercase text-zinc-500">
            Recent Stocktakes
          </h4>
          <div className="mt-2 space-y-2">
            {stocktakesQuery.data!.slice(0, 5).map((st) => (
              <div
                key={st.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
              >
                <div>
                  <span className="font-semibold">
                    {st.notes || "Physical Reconciliation"}
                  </span>
                  <span className="ml-2 text-zinc-500">
                    {formatYangonDateTime(st.created_at)}
                  </span>
                </div>
                <span className="font-mono-num text-zinc-600 dark:text-zinc-300">
                  {st.items.length} item(s) counted
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
