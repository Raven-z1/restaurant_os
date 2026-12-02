import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, PackagePlus, Plus, Trash2, Truck, X } from "lucide-react";

import { ApiError, ingredientApi, purchaseApi, supplierApi } from "../lib/api";
import { formatMMK, formatYangonDateTime, toAmount } from "../lib/format";
import { usePosStore } from "../store/usePosStore";
import type { Ingredient } from "../types/pos";

interface DraftPurchaseLine {
  key: string;
  ingredientId: string;
  unitKey: string; // "BASE" or uom.id or "CUSTOM"
  customUnitName: string;
  customFactor: string;
  inputQty: string;
  lineTotalCost: string;
}

function makeEmptyLine(firstIngredientId = ""): DraftPurchaseLine {
  return {
    key: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ingredientId: firstIngredientId,
    unitKey: "BASE",
    customUnitName: "",
    customFactor: "1",
    inputQty: "1",
    lineTotalCost: "0",
  };
}

export function PurchaseReceivePage() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const queryClient = useQueryClient();

  const [supplierId, setSupplierId] = useState("");
  const [invoiceNo, setInvoiceNo] = useState("");
  const [receiveImmediately, setReceiveImmediately] = useState(true);
  const [lines, setLines] = useState<DraftPurchaseLine[]>([makeEmptyLine()]);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Quick supplier modal
  const [showSupplierForm, setShowSupplierForm] = useState(false);
  const [supName, setSupName] = useState("");
  const [supPhone, setSupPhone] = useState("");

  const suppliersQuery = useQuery({
    queryKey: ["suppliers"],
    queryFn: supplierApi.list,
  });

  const ingredientsQuery = useQuery({
    queryKey: ["ingredients"],
    queryFn: () => ingredientApi.list(false),
  });

  const purchasesQuery = useQuery({
    queryKey: ["purchase-orders", activeBranchId],
    queryFn: purchaseApi.list,
    enabled: Boolean(activeBranchId),
  });

  const ingredients = ingredientsQuery.data ?? [];
  const ingredientMap = useMemo(() => {
    const m = new Map<string, Ingredient>();
    for (const ing of ingredients) m.set(ing.id, ing);
    return m;
  }, [ingredients]);

  const resolveLineUnit = (line: DraftPurchaseLine) => {
    const ing = ingredientMap.get(line.ingredientId);
    if (!ing) {
      return { unitName: "unit", factor: 1, baseUnit: "" };
    }
    if (line.unitKey === "BASE") {
      return { unitName: ing.base_unit, factor: 1, baseUnit: ing.base_unit };
    }
    if (line.unitKey === "CUSTOM") {
      return {
        unitName: line.customUnitName.trim() || ing.base_unit,
        factor: Math.max(0.0001, toAmount(line.customFactor) || 1),
        baseUnit: ing.base_unit,
      };
    }
    const found = ing.uoms.find((u) => u.id === line.unitKey);
    if (!found) {
      return { unitName: ing.base_unit, factor: 1, baseUnit: ing.base_unit };
    }
    return {
      unitName: found.unit_name,
      factor: toAmount(found.to_base_factor),
      baseUnit: ing.base_unit,
    };
  };

  const draftTotal = useMemo(
    () => lines.reduce((sum, l) => sum + toAmount(l.lineTotalCost), 0),
    [lines],
  );

  const createSupplierMutation = useMutation({
    mutationFn: () =>
      supplierApi.create({
        name: supName.trim(),
        phone: supPhone.trim() || null,
      }),
    onSuccess: async (created) => {
      setSupName("");
      setSupPhone("");
      setShowSupplierForm(false);
      setSupplierId(created.id);
      await queryClient.invalidateQueries({ queryKey: ["suppliers"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to create supplier");
    },
  });

  const createPurchaseMutation = useMutation({
    mutationFn: () => {
      const payloadItems = lines.map((line) => {
        const { unitName, factor } = resolveLineUnit(line);
        return {
          ingredient_id: line.ingredientId,
          input_qty: String(toAmount(line.inputQty)),
          input_unit_name: unitName,
          to_base_factor: factor.toFixed(4),
          line_total_cost: toAmount(line.lineTotalCost).toFixed(2),
        };
      });
      return purchaseApi.create({
        supplier_id: supplierId || null,
        invoice_no: invoiceNo.trim() || null,
        receive_immediately: receiveImmediately,
        items: payloadItems,
      });
    },
    onSuccess: async (po) => {
      setInvoiceNo("");
      setLines([makeEmptyLine(ingredients[0]?.id ?? "")]);
      setError(null);
      setSuccessMsg(
        `Purchase ${po.invoice_no || po.id.slice(0, 8)} ${po.status === "RECEIVED" ? "received into stock" : "saved as draft"} (${formatMMK(po.total_amount)})`,
      );
      await queryClient.invalidateQueries({ queryKey: ["purchase-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["recipes"] });
      await queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to record purchase");
    },
  });

  const receivePoMutation = useMutation({
    mutationFn: (poId: string) => purchaseApi.receive(poId),
    onSuccess: async (po) => {
      setError(null);
      setSuccessMsg(`Draft PO ${po.invoice_no || po.id.slice(0, 8)} received into branch stock.`);
      await queryClient.invalidateQueries({ queryKey: ["purchase-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["recipes"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to receive draft PO");
    },
  });

  const updateLine = (key: string, patch: Partial<DraftPurchaseLine>) => {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSuccessMsg(null);
    if (lines.some((l) => !l.ingredientId || toAmount(l.inputQty) <= 0)) {
      setError("Every purchase line needs an ingredient and quantity > 0.");
      return;
    }
    createPurchaseMutation.mutate();
  };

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

      {successMsg && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-[#047857]" />
            <span>{successMsg}</span>
          </div>
          <button type="button" onClick={() => setSuccessMsg(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Create Purchase Order Card */}
      <form
        onSubmit={handleSubmit}
        className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-4 dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <Truck className="h-5 w-5 text-[#047857]" />
            <div>
              <h2 className="text-base font-bold">Market Purchase Receiving</h2>
              <p className="text-xs text-zinc-500">
                Buy in Viss, Tical, kg, or Trays and update Moving Weighted Average Cost automatically
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowSupplierForm((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-semibold hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            <Plus className="h-3.5 w-3.5" />
            Quick Add Supplier
          </button>
        </div>

        {showSupplierForm && (
          <div className="mt-4 flex flex-wrap items-end gap-2 rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 dark:border-emerald-900/50 dark:bg-emerald-950/30">
            <div className="flex-1 min-w-[180px]">
              <label className="text-xs font-semibold">Supplier Name *</label>
              <input
                value={supName}
                onChange={(e) => setSupName(e.target.value)}
                placeholder="e.g. Mingalar Market Wholesale"
                className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <div className="w-44">
              <label className="text-xs font-semibold">Phone</label>
              <input
                value={supPhone}
                onChange={(e) => setSupPhone(e.target.value)}
                placeholder="09..."
                className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                if (supName.trim()) createSupplierMutation.mutate();
              }}
              disabled={createSupplierMutation.isPending}
              className="rounded-lg bg-[#047857] px-4 py-2 text-xs font-bold text-white"
            >
              Save Supplier
            </button>
          </div>
        )}

        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
          <div>
            <label className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
              Supplier
            </label>
            <select
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            >
              <option value="">Walk-in / Market Cash Purchase</option>
              {(suppliersQuery.data ?? []).map((sup) => (
                <option key={sup.id} value={sup.id}>
                  {sup.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
              Invoice / Receipt No.
            </label>
            <input
              value={invoiceNo}
              onChange={(e) => setInvoiceNo(e.target.value)}
              placeholder="e.g. INV-2026-0142"
              className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            />
          </div>

          <div className="flex items-end pb-1">
            <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold">
              <input
                type="checkbox"
                checked={receiveImmediately}
                onChange={(e) => setReceiveImmediately(e.target.checked)}
                className="h-4 w-4 rounded accent-[#047857]"
              />
              Receive into branch stock immediately (updates WAC)
            </label>
          </div>
        </div>

        {/* Line Items */}
        <div className="mt-5 space-y-2.5">
          <div className="flex items-center justify-between">
            <p className="text-xs font-bold uppercase tracking-wide text-zinc-500">
              Purchase Line Items
            </p>
            <button
              type="button"
              onClick={() =>
                setLines((prev) => [...prev, makeEmptyLine(ingredients[0]?.id ?? "")])
              }
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-semibold hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Row
            </button>
          </div>

          {lines.map((line) => {
            const ing = ingredientMap.get(line.ingredientId);
            const { factor, baseUnit } = resolveLineUnit(line);
            const qty = toAmount(line.inputQty);
            const totalCost = toAmount(line.lineTotalCost);
            const baseQty = qty * factor;
            const unitCostPerBase = baseQty > 0 ? totalCost / baseQty : 0;

            return (
              <div
                key={line.key}
                className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-900/40"
              >
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-12 md:items-end">
                  <div className="md:col-span-4">
                    <label className="text-[11px] font-semibold text-zinc-500">
                      Ingredient
                    </label>
                    <select
                      required
                      value={line.ingredientId}
                      onChange={(e) =>
                        updateLine(line.key, {
                          ingredientId: e.target.value,
                          unitKey: "BASE",
                        })
                      }
                      className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="">Select ingredient...</option>
                      {ingredients.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name} ({item.base_unit})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="md:col-span-3">
                    <label className="text-[11px] font-semibold text-zinc-500">
                      Purchase Unit
                    </label>
                    <select
                      value={line.unitKey}
                      onChange={(e) => updateLine(line.key, { unitKey: e.target.value })}
                      className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="BASE">
                        Base ({ing?.base_unit ?? "unit"}) x1
                      </option>
                      {(ing?.uoms ?? []).map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.unit_name} (x{toAmount(u.to_base_factor)})
                        </option>
                      ))}
                      <option value="CUSTOM">Custom Unit Factor...</option>
                    </select>
                  </div>

                  <div className="md:col-span-2">
                    <label className="text-[11px] font-semibold text-zinc-500">
                      Qty
                    </label>
                    <input
                      required
                      type="number"
                      step="0.0001"
                      min="0.0001"
                      value={line.inputQty}
                      onChange={(e) => updateLine(line.key, { inputQty: e.target.value })}
                      className="font-mono-num mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>

                  <div className="md:col-span-2">
                    <label className="text-[11px] font-semibold text-zinc-500">
                      Line Total (MMK)
                    </label>
                    <input
                      required
                      type="number"
                      step="0.01"
                      min="0"
                      value={line.lineTotalCost}
                      onChange={(e) =>
                        updateLine(line.key, { lineTotalCost: e.target.value })
                      }
                      className="font-mono-num mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>

                  <div className="flex justify-end md:col-span-1">
                    <button
                      type="button"
                      disabled={lines.length === 1}
                      onClick={() =>
                        setLines((prev) => prev.filter((p) => p.key !== line.key))
                      }
                      className="rounded-lg border border-zinc-200 p-2 text-zinc-500 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30 dark:border-zinc-700"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {line.unitKey === "CUSTOM" && (
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <input
                      value={line.customUnitName}
                      onChange={(e) =>
                        updateLine(line.key, { customUnitName: e.target.value })
                      }
                      placeholder="Custom unit label (e.g. 5L Tin)"
                      className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                    <input
                      type="number"
                      step="0.0001"
                      min="0.0001"
                      value={line.customFactor}
                      onChange={(e) =>
                        updateLine(line.key, { customFactor: e.target.value })
                      }
                      placeholder={`Factor to ${ing?.base_unit ?? "base"}`}
                      className="font-mono-num rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                )}

                {ing && (
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-zinc-600 dark:text-zinc-300">
                    <span>
                      Base Qty Added:{" "}
                      <strong className="font-mono-num text-[#047857] dark:text-emerald-400">
                        {baseQty.toLocaleString("en-US", { maximumFractionDigits: 2 })}{" "}
                        {baseUnit}
                      </strong>
                    </span>
                    <span>
                      Purchase Rate:{" "}
                      <strong className="font-mono-num">
                        {unitCostPerBase.toLocaleString("en-US", {
                          maximumFractionDigits: 2,
                        })}{" "}
                        Ks/{baseUnit}
                      </strong>
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="mt-5 flex flex-col items-stretch justify-between gap-3 border-t border-zinc-200 pt-4 sm:flex-row sm:items-center dark:border-zinc-800">
          <div>
            <p className="text-xs text-zinc-500">Purchase Order Total</p>
            <p className="font-mono-num text-xl font-bold text-[#047857] dark:text-emerald-400">
              {formatMMK(draftTotal)}
            </p>
          </div>
          <button
            type="submit"
            disabled={createPurchaseMutation.isPending}
            className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl bg-[#047857] px-5 text-sm font-bold text-white shadow-sm hover:bg-emerald-800 disabled:opacity-60"
          >
            <PackagePlus className="h-4 w-4" />
            {createPurchaseMutation.isPending
              ? "Recording..."
              : receiveImmediately
                ? "Confirm & Receive Stock"
                : "Save as Draft PO"}
          </button>
        </div>
      </form>

      {/* Recent Purchase Orders Table */}
      <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
          <h3 className="text-sm font-bold">Recent Branch Purchase Orders</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50/70 text-xs font-semibold uppercase text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/40">
              <tr>
                <th className="px-4 py-3">Date / Invoice</th>
                <th className="px-4 py-3">Supplier</th>
                <th className="px-4 py-3">Items</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Total Cost</th>
                <th className="px-4 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {purchasesQuery.isLoading ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-zinc-500">
                    Loading purchase history...
                  </td>
                </tr>
              ) : (purchasesQuery.data?.length ?? 0) === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-zinc-500">
                    No purchase orders recorded for this branch yet.
                  </td>
                </tr>
              ) : (
                purchasesQuery.data!.map((po) => (
                  <tr key={po.id} className="hover:bg-zinc-50/70 dark:hover:bg-zinc-900/40">
                    <td className="px-4 py-3 text-xs">
                      <p className="font-bold">{po.invoice_no || po.id.slice(0, 8)}</p>
                      <p className="text-zinc-500">{formatYangonDateTime(po.created_at)}</p>
                    </td>
                    <td className="px-4 py-3 text-xs font-medium">
                      {po.supplier_name || "Market Cash"}
                    </td>
                    <td className="px-4 py-3 text-xs text-zinc-600 dark:text-zinc-300">
                      {po.items.map((item) => (
                        <div key={item.id}>
                          {item.ingredient_name}: {toAmount(item.input_qty)}{" "}
                          {item.input_unit_name} ({toAmount(item.base_qty)} {item.base_unit})
                        </div>
                      ))}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                          po.status === "RECEIVED"
                            ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                            : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                        }`}
                      >
                        {po.status}
                      </span>
                    </td>
                    <td className="font-mono-num px-4 py-3 text-right font-bold">
                      {formatMMK(po.total_amount)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {po.status === "DRAFT" && (
                        <button
                          type="button"
                          onClick={() => receivePoMutation.mutate(po.id)}
                          disabled={receivePoMutation.isPending}
                          className="rounded-lg bg-[#047857] px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-800"
                        >
                          Receive Stock
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
