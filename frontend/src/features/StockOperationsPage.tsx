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

  const [wasteIngId, setWasteIngId] = useState("");
  const [wasteQty, setWasteQty] = useState("");
  const [wasteReason, setWasteReason] = useState("");

  const [transferToBranchId, setTransferToBranchId] = useState("");
  const [transferIngId, setTransferIngId] = useState("");
  const [transferQty, setTransferQty] = useState("");
  const [transferNotes, setTransferNotes] = useState("");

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
      setNotice(`Wastage: ${mv.ingredient_name} (${formatMMK(mv.total_cost)})`);
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      await queryClient.invalidateQueries({ queryKey: ["pnl"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Wastage failed");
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
        `Moved ${Math.abs(toAmount(res.in_movement.qty_delta))} ${res.in_movement.base_unit ?? ""}`,
      );
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Transfer failed");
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
      setNotice(`Counted ${st.items.length} items`);
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["stocktakes"] });
      await queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      await queryClient.invalidateQueries({ queryKey: ["pnl"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Stocktake failed");
    },
  });

  const enteredStocktakeCount = Object.values(countedMap).filter(
    (v) => v.trim() !== "",
  ).length;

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

      {notice && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-[#047857]" />
            <span>{notice}</span>
          </div>
          <button type="button" onClick={() => setNotice(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!wasteIng || toAmount(wasteQty) <= 0 || wasteReason.trim().length < 2) {
              setError("Pick item, qty > 0, reason");
              return;
            }
            wastageMutation.mutate();
          }}
          className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
        >
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
            <Flame className="h-4 w-4 text-rose-600" />
            <h3 className="text-sm font-bold">Wastage</h3>
          </div>

          <div className="mt-3 space-y-2.5">
            <select
              value={wasteIng?.ingredient_id ?? ""}
              onChange={(e) => setWasteIngId(e.target.value)}
              className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            >
              {stocks.map((s) => (
                <option key={s.ingredient_id} value={s.ingredient_id}>
                  {s.ingredient_name} ({toAmount(s.on_hand_qty).toFixed(2)} {s.base_unit})
                </option>
              ))}
            </select>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="text-[11px] font-semibold text-zinc-500">
                  Qty ({wasteIng?.base_unit ?? "base"})
                </label>
                <input
                  required
                  type="number"
                  step="0.0001"
                  min="0.0001"
                  value={wasteQty}
                  onChange={(e) => setWasteQty(e.target.value)}
                  className="font-mono-num mt-1 h-9 w-full rounded-lg border border-zinc-300 px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
              <div className="flex flex-col justify-end rounded-lg bg-zinc-50 px-3 py-1.5 dark:bg-zinc-900">
                <span className="text-[10px] text-zinc-500">Cost</span>
                <span className="font-mono-num text-xs font-bold text-rose-600 dark:text-rose-400">
                  {formatMMK(
                    toAmount(wasteQty) *
                      (wasteIng ? toAmount(wasteIng.avg_unit_cost) : 0),
                  )}
                </span>
              </div>
            </div>

            <input
              required
              value={wasteReason}
              onChange={(e) => setWasteReason(e.target.value)}
              placeholder="Reason..."
              className="h-9 w-full rounded-lg border border-zinc-300 px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />

            <button
              type="submit"
              disabled={wastageMutation.isPending || !wasteIng}
              className="h-10 w-full rounded-xl bg-rose-600 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-60"
            >
              Log Wastage
            </button>
          </div>
        </form>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!transferIng || toAmount(transferQty) <= 0 || otherBranches.length === 0) {
              setError("Pick branch, item, qty > 0");
              return;
            }
            transferMutation.mutate();
          }}
          className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
        >
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
            <ArrowRightLeft className="h-4 w-4 text-[#047857]" />
            <h3 className="text-sm font-bold">Transfer</h3>
          </div>

          {otherBranches.length === 0 ? (
            <p className="py-8 text-center text-xs text-zinc-500">Need 2+ branches</p>
          ) : (
            <div className="mt-3 space-y-2.5">
              <select
                value={transferToBranchId || otherBranches[0]?.id || ""}
                onChange={(e) => setTransferToBranchId(e.target.value)}
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              >
                {otherBranches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.code})
                  </option>
                ))}
              </select>

              <div className="grid grid-cols-2 gap-2.5">
                <select
                  value={transferIng?.ingredient_id ?? ""}
                  onChange={(e) => setTransferIngId(e.target.value)}
                  className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                >
                  {stocks.map((s) => (
                    <option key={s.ingredient_id} value={s.ingredient_id}>
                      {s.ingredient_name} ({s.base_unit})
                    </option>
                  ))}
                </select>

                <input
                  required
                  type="number"
                  step="0.0001"
                  min="0.0001"
                  value={transferQty}
                  onChange={(e) => setTransferQty(e.target.value)}
                  placeholder={`Qty (${transferIng?.base_unit ?? "base"})`}
                  className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>

              <input
                value={transferNotes}
                onChange={(e) => setTransferNotes(e.target.value)}
                placeholder="Note..."
                className="h-9 w-full rounded-lg border border-zinc-300 px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />

              <button
                type="submit"
                disabled={transferMutation.isPending || !transferIng}
                className="h-10 w-full rounded-xl bg-[#047857] text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-60"
              >
                Transfer
              </button>
            </div>
          )}
        </form>
      </div>

      {/* Physical Stocktake */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (enteredStocktakeCount === 0) {
            setError("Enter count first");
            return;
          }
          stocktakeMutation.mutate();
        }}
        className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#161A1E]"
      >
        <div className="flex flex-col gap-2.5 border-b border-zinc-200 p-4 sm:flex-row sm:items-center sm:justify-between dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <ClipboardCheck className="h-4 w-4 text-[#047857]" />
            <h3 className="text-sm font-bold">Stocktake</h3>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              value={stocktakeNotes}
              onChange={(e) => setStocktakeNotes(e.target.value)}
              placeholder="Note..."
              className="h-9 rounded-lg border border-zinc-300 px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <button
              type="submit"
              disabled={stocktakeMutation.isPending || enteredStocktakeCount === 0}
              className="h-9 rounded-xl bg-[#047857] px-4 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
            >
              Reconcile ({enteredStocktakeCount})
            </button>
          </div>
        </div>

        {/* Mobile Stocktake Cards */}
        <div className="divide-y divide-zinc-200 md:hidden dark:divide-zinc-800">
          {stocks.map((s) => {
            const rawVal = countedMap[s.ingredient_id] ?? "";
            const hasVal = rawVal.trim() !== "";
            const sys = toAmount(s.on_hand_qty);
            const counted = hasVal ? Math.max(0, toAmount(rawVal)) : sys;
            const variance = hasVal ? counted - sys : 0;
            return (
              <div key={s.ingredient_id} className="flex items-center justify-between gap-3 p-3 text-xs">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold">{s.ingredient_name}</p>
                  <p className="font-mono-num text-[11px] text-zinc-500">
                    Sys {sys.toLocaleString("en-US", { maximumFractionDigits: 2 })} {s.base_unit}
                    {hasVal && (
                      <span
                        className={`ml-2 font-bold ${
                          variance < 0 ? "text-rose-600" : "text-emerald-600"
                        }`}
                      >
                        ({variance > 0 ? "+" : ""}
                        {variance.toFixed(1)})
                      </span>
                    )}
                  </p>
                </div>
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
                  placeholder={s.base_unit}
                  className="font-mono-num h-9 w-24 shrink-0 rounded-lg border border-zinc-300 bg-white px-2 text-right text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
            );
          })}
        </div>

        {/* Desktop Table */}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-200 bg-zinc-50/70 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/40">
              <tr>
                <th className="px-4 py-2.5">Item</th>
                <th className="px-4 py-2.5 text-right">System</th>
                <th className="px-4 py-2.5 text-right">Count</th>
                <th className="px-4 py-2.5 text-right">Diff</th>
                <th className="px-4 py-2.5 text-right">Value</th>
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
                    <td className="px-4 py-2 font-medium">
                      {s.ingredient_name}{" "}
                      <span className="text-zinc-400">({s.base_unit})</span>
                    </td>
                    <td className="font-mono-num px-4 py-2 text-right">
                      {sys.toLocaleString("en-US", { maximumFractionDigits: 2 })} {s.base_unit}
                    </td>
                    <td className="px-4 py-2 text-right">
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
                        placeholder="0"
                        className="font-mono-num w-28 rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-right text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </td>
                    <td
                      className={`font-mono-num px-4 py-2 text-right font-bold ${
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
                      className={`font-mono-num px-4 py-2 text-right font-semibold ${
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

      {(stocktakesQuery.data?.length ?? 0) > 0 && (
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <h4 className="text-[11px] font-bold uppercase text-zinc-500">Recent Counts</h4>
          <div className="mt-2 space-y-1.5">
            {stocktakesQuery.data!.slice(0, 5).map((st) => (
              <div
                key={st.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
              >
                <span className="font-semibold">
                  {st.notes || "Count"} ·{" "}
                  <span className="font-normal text-zinc-500">
                    {formatYangonDateTime(st.created_at)}
                  </span>
                </span>
                <span className="font-mono-num text-zinc-600 dark:text-zinc-300">
                  {st.items.length} items
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
