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
  unitKey: string;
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
      setError(err instanceof ApiError ? err.message : "Supplier failed");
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
        `${po.invoice_no || po.id.slice(0, 8)} ${po.status} (${formatMMK(po.total_amount)})`,
      );
      await queryClient.invalidateQueries({ queryKey: ["purchase-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["recipes"] });
      await queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Purchase failed");
    },
  });

  const receivePoMutation = useMutation({
    mutationFn: (poId: string) => purchaseApi.receive(poId),
    onSuccess: async (po) => {
      setError(null);
      setSuccessMsg(`${po.invoice_no || po.id.slice(0, 8)} received`);
      await queryClient.invalidateQueries({ queryKey: ["purchase-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
      await queryClient.invalidateQueries({ queryKey: ["recipes"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Receive failed");
    },
  });

  const updateLine = (key: string, patch: Partial<DraftPurchaseLine>) => {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSuccessMsg(null);
    if (lines.some((l) => !l.ingredientId || toAmount(l.inputQty) <= 0)) {
      setError("Pick ingredient & qty > 0");
      return;
    }
    createPurchaseMutation.mutate();
  };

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

      {successMsg && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-[#047857]" />
            <span>{successMsg}</span>
          </div>
          <button type="button" onClick={() => setSuccessMsg(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 pb-3 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <Truck className="h-4 w-4 text-[#047857]" />
            <h2 className="text-sm font-bold">Purchase</h2>
          </div>

          <button
            type="button"
            onClick={() => setShowSupplierForm((v) => !v)}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-300 px-2.5 text-xs font-semibold hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            <Plus className="h-3.5 w-3.5" />
            Supplier
          </button>
        </div>

        {showSupplierForm && (
          <div className="mt-3 flex flex-col gap-2 rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 sm:flex-row sm:items-end dark:border-emerald-900/50 dark:bg-emerald-950/30">
            <div className="min-w-0 flex-1">
              <label className="text-[11px] font-semibold">Supplier *</label>
              <input
                value={supName}
                onChange={(e) => setSupName(e.target.value)}
                placeholder="Wholesale name"
                className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <div className="w-full sm:w-40">
              <label className="text-[11px] font-semibold">Phone</label>
              <input
                value={supPhone}
                onChange={(e) => setSupPhone(e.target.value)}
                placeholder="09..."
                className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                if (supName.trim()) createSupplierMutation.mutate();
              }}
              disabled={createSupplierMutation.isPending}
              className="h-9 rounded-lg bg-[#047857] px-4 text-xs font-bold text-white"
            >
              Save
            </button>
          </div>
        )}

        <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-3">
          <div>
            <label className="text-[11px] font-semibold text-zinc-500">Supplier</label>
            <select
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            >
              <option value="">Market Cash</option>
              {(suppliersQuery.data ?? []).map((sup) => (
                <option key={sup.id} value={sup.id}>
                  {sup.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-[11px] font-semibold text-zinc-500">Invoice</label>
            <input
              value={invoiceNo}
              onChange={(e) => setInvoiceNo(e.target.value)}
              placeholder="INV-001"
              className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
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
              Receive now
            </label>
          </div>
        </div>

        <div className="mt-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-wide text-zinc-500">Items</p>
            <button
              type="button"
              onClick={() =>
                setLines((prev) => [...prev, makeEmptyLine(ingredients[0]?.id ?? "")])
              }
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-300 px-2.5 text-xs font-semibold hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <Plus className="h-3.5 w-3.5" />
              Row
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
                <div className="grid grid-cols-2 gap-2 md:grid-cols-12 md:items-end">
                  <div className="col-span-2 md:col-span-4">
                    <label className="text-[11px] font-semibold text-zinc-500">Item</label>
                    <select
                      required
                      value={line.ingredientId}
                      onChange={(e) =>
                        updateLine(line.key, {
                          ingredientId: e.target.value,
                          unitKey: "BASE",
                        })
                      }
                      className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="">Select...</option>
                      {ingredients.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name} ({item.base_unit})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="col-span-2 md:col-span-3">
                    <label className="text-[11px] font-semibold text-zinc-500">Unit</label>
                    <select
                      value={line.unitKey}
                      onChange={(e) => updateLine(line.key, { unitKey: e.target.value })}
                      className="mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="BASE">
                        {ing?.base_unit ?? "base"} x1
                      </option>
                      {(ing?.uoms ?? []).map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.unit_name} (x{toAmount(u.to_base_factor)})
                        </option>
                      ))}
                      <option value="CUSTOM">Custom...</option>
                    </select>
                  </div>

                  <div className="md:col-span-2">
                    <label className="text-[11px] font-semibold text-zinc-500">Qty</label>
                    <input
                      required
                      type="number"
                      step="0.0001"
                      min="0.0001"
                      value={line.inputQty}
                      onChange={(e) => updateLine(line.key, { inputQty: e.target.value })}
                      className="font-mono-num mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>

                  <div className="md:col-span-2">
                    <label className="text-[11px] font-semibold text-zinc-500">Cost</label>
                    <input
                      required
                      type="number"
                      step="0.01"
                      min="0"
                      value={line.lineTotalCost}
                      onChange={(e) =>
                        updateLine(line.key, { lineTotalCost: e.target.value })
                      }
                      className="font-mono-num mt-1 h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>

                  <div className="col-span-2 flex justify-end md:col-span-1">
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
                      placeholder="Unit label"
                      className="h-8 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                    <input
                      type="number"
                      step="0.0001"
                      min="0.0001"
                      value={line.customFactor}
                      onChange={(e) =>
                        updateLine(line.key, { customFactor: e.target.value })
                      }
                      placeholder={`to ${ing?.base_unit ?? "base"}`}
                      className="font-mono-num h-8 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </div>
                )}

                {ing && (
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-zinc-500">
                    <span>
                      Base:{" "}
                      <strong className="font-mono-num text-[#047857] dark:text-emerald-400">
                        {baseQty.toLocaleString("en-US", { maximumFractionDigits: 2 })}{" "}
                        {baseUnit}
                      </strong>
                    </span>
                    <span>
                      Rate:{" "}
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

        <div className="mt-4 flex flex-col items-stretch justify-between gap-3 border-t border-zinc-200 pt-3 sm:flex-row sm:items-center dark:border-zinc-800">
          <div>
            <p className="text-[11px] text-zinc-500">Total</p>
            <p className="font-mono-num text-lg font-bold text-[#047857] dark:text-emerald-400">
              {formatMMK(draftTotal)}
            </p>
          </div>
          <button
            type="submit"
            disabled={createPurchaseMutation.isPending}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl bg-[#047857] px-5 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-60"
          >
            <PackagePlus className="h-4 w-4" />
            {receiveImmediately ? "Receive" : "Save Draft"}
          </button>
        </div>
      </form>

      <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
        <h3 className="mb-3 text-xs font-bold uppercase tracking-wide text-zinc-500">
          Recent POs
        </h3>

        {/* Mobile PO Cards */}
        <div className="space-y-2 md:hidden">
          {purchasesQuery.isLoading ? (
            <p className="py-6 text-center text-xs text-zinc-500">Loading...</p>
          ) : (purchasesQuery.data?.length ?? 0) === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-400">None</p>
          ) : (
            purchasesQuery.data!.map((po) => (
              <div
                key={po.id}
                className="rounded-lg border border-zinc-200 p-3 text-xs dark:border-zinc-800"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold">{po.invoice_no || po.id.slice(0, 8)}</span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      po.status === "RECEIVED"
                        ? "bg-emerald-100 text-emerald-800"
                        : "bg-amber-100 text-amber-800"
                    }`}
                  >
                    {po.status}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-500">
                  {po.supplier_name || "Cash"} · {formatYangonDateTime(po.created_at)}
                </p>
                <div className="mt-2 flex items-center justify-between gap-2 border-t border-zinc-100 pt-2 dark:border-zinc-800">
                  <span className="font-mono-num font-bold">{formatMMK(po.total_amount)}</span>
                  {po.status === "DRAFT" && (
                    <button
                      type="button"
                      onClick={() => receivePoMutation.mutate(po.id)}
                      disabled={receivePoMutation.isPending}
                      className="rounded-lg bg-[#047857] px-2.5 py-1 text-[11px] font-bold text-white"
                    >
                      Receive
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Desktop Table */}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-200 text-zinc-500 dark:border-zinc-800">
              <tr>
                <th className="py-2 pr-3">Invoice</th>
                <th className="py-2 pr-3">Supplier</th>
                <th className="py-2 pr-3">Items</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3 text-right">Total</th>
                <th className="py-2 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {purchasesQuery.isLoading ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-zinc-500">
                    Loading...
                  </td>
                </tr>
              ) : (purchasesQuery.data?.length ?? 0) === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-zinc-500">
                    None
                  </td>
                </tr>
              ) : (
                purchasesQuery.data!.map((po) => (
                  <tr key={po.id} className="hover:bg-zinc-50/70 dark:hover:bg-zinc-900/40">
                    <td className="py-2.5 pr-3">
                      <p className="font-bold">{po.invoice_no || po.id.slice(0, 8)}</p>
                      <p className="text-[11px] text-zinc-500">
                        {formatYangonDateTime(po.created_at)}
                      </p>
                    </td>
                    <td className="py-2.5 pr-3">{po.supplier_name || "Cash"}</td>
                    <td className="py-2.5 pr-3 text-zinc-600 dark:text-zinc-300">
                      {po.items.map((item) => (
                        <div key={item.id}>
                          {item.ingredient_name}: {toAmount(item.input_qty)} {item.input_unit_name}
                        </div>
                      ))}
                    </td>
                    <td className="py-2.5 pr-3">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                          po.status === "RECEIVED"
                            ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                            : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                        }`}
                      >
                        {po.status}
                      </span>
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-right font-bold">
                      {formatMMK(po.total_amount)}
                    </td>
                    <td className="py-2.5 text-right">
                      {po.status === "DRAFT" && (
                        <button
                          type="button"
                          onClick={() => receivePoMutation.mutate(po.id)}
                          disabled={receivePoMutation.isPending}
                          className="rounded-lg bg-[#047857] px-2.5 py-1 text-xs font-bold text-white"
                        >
                          Receive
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
