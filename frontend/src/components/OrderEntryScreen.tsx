import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Ban,
  Check,
  ChefHat,
  Minus,
  Plus,
  Receipt,
  Search,
  Send,
  ShoppingBag,
  SlidersHorizontal,
  Trash2,
  UtensilsCrossed,
  X,
} from "lucide-react";

import { ApiError, orderApi, sessionApi } from "../lib/api";
import { formatMMK, generateClientUuid, toAmount } from "../lib/format";
import {
  fetchCategoriesWithOfflineFallback,
  fetchMenuItemsWithOfflineFallback,
  fetchSessionWithOfflineFallback,
  placeOrderOfflineSafe,
  voidOrderItemOfflineSafe,
} from "../lib/offline/optimisticPos";
import type { KotRenderItem } from "../lib/printing/canvasRenderer";
import { dispatchKotPrintJobs } from "../lib/printing/printDispatcher";
import { usePosStore } from "../store/usePosStore";
import type { MenuItem, ModifierOption, OrderItemStatus, Station } from "../types/pos";
import { BillingCheckoutModal } from "./BillingCheckoutModal";

const NEXT_STATUS: Partial<Record<OrderItemStatus, { next: OrderItemStatus; label: string }>> = {
  PENDING: { next: "PREPARING", label: "Prep" },
  PREPARING: { next: "READY", label: "Ready" },
  READY: { next: "SERVED", label: "Serve" },
};

const ITEM_STATUS_STYLE: Record<OrderItemStatus, string> = {
  PENDING: "bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-200",
  PREPARING: "bg-sky-100 text-sky-900 dark:bg-sky-900/40 dark:text-sky-200",
  READY: "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200",
  SERVED: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
  VOIDED: "bg-rose-100 text-rose-800 line-through dark:bg-rose-900/40 dark:text-rose-200",
};

export function OrderEntryScreen() {
  const activeSessionId = usePosStore((s) => s.activeSessionId);
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const user = usePosStore((s) => s.user);
  const setActiveScreen = usePosStore((s) => s.setActiveScreen);
  const cart = usePosStore((s) => s.cart);
  const addToCart = usePosStore((s) => s.addToCart);
  const updateCartQuantity = usePosStore((s) => s.updateCartQuantity);
  const removeFromCart = usePosStore((s) => s.removeFromCart);
  const clearCart = usePosStore((s) => s.clearCart);
  const queryClient = useQueryClient();

  const [selectedCategoryId, setSelectedCategoryId] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [mobileTab, setMobileTab] = useState<"menu" | "ticket">("menu");
  const [drawerItem, setDrawerItem] = useState<MenuItem | null>(null);
  const [drawerQty, setDrawerQty] = useState(1);
  const [drawerNotes, setDrawerNotes] = useState("");
  const [drawerOptionIds, setDrawerOptionIds] = useState<string[]>([]);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [pendingClientUuid, setPendingClientUuid] = useState<string>(() => generateClientUuid());
  const [voidTargetId, setVoidTargetId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [showBillingModal, setShowBillingModal] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});

  const sessionQuery = useQuery({
    queryKey: ["session", activeSessionId],
    queryFn: () => fetchSessionWithOfflineFallback(activeBranchId!, activeSessionId!),
    enabled: Boolean(activeSessionId && activeBranchId),
  });

  const categoriesQuery = useQuery({
    queryKey: ["menu-categories", activeBranchId],
    queryFn: () => fetchCategoriesWithOfflineFallback(activeBranchId!),
    enabled: Boolean(activeBranchId),
  });

  const itemsQuery = useQuery({
    queryKey: ["menu-items", activeBranchId],
    queryFn: () => fetchMenuItemsWithOfflineFallback(activeBranchId!),
    enabled: Boolean(activeBranchId),
  });

  const sendOrderMutation = useMutation({
    mutationFn: async () => {
      if (!activeSessionId || !activeBranchId || !sessionQuery.data) {
        throw new Error("No session");
      }
      const res = await placeOrderOfflineSafe({
        branchId: activeBranchId,
        session: sessionQuery.data,
        cart,
        clientUuid: pendingClientUuid,
        userId: user?.id ?? "",
      });
      return res.order;
    },
    onSuccess: async (createdOrder) => {
      clearCart();
      setPendingClientUuid(generateClientUuid());
      setErrorBanner(null);

      const categoryStation = new Map<string, Station>(
        (categoriesQuery.data ?? []).map((c) => [c.id, c.station]),
      );
      const itemCategory = new Map<string, string>(
        (itemsQuery.data ?? []).map((m) => [m.id, m.category_id]),
      );
      const itemsByStation: Partial<Record<Station, KotRenderItem[]>> = {};
      for (const line of createdOrder.items) {
        const catId = itemCategory.get(line.menu_item_id);
        const st = (catId ? categoryStation.get(catId) : undefined) ?? "KITCHEN";
        if (st === "NONE") continue;
        const list = itemsByStation[st] ?? [];
        list.push({
          name: line.item_name_snapshot,
          quantity: line.quantity,
          modifiers: line.modifiers.map((m) => m.modifier_name_snapshot),
          notes: line.notes,
        });
        itemsByStation[st] = list;
      }

      void dispatchKotPrintJobs({
        orderId: createdOrder.id,
        orderNumber: createdOrder.order_number,
        tableNames: sessionQuery.data?.tables.map((t) => t.name) ?? ["Table"],
        waiterName: user?.full_name ?? "Waiter",
        createdAtIso: createdOrder.created_at,
        itemsByStation,
        isVoid: false,
      });

      await queryClient.invalidateQueries({ queryKey: ["session", activeSessionId] });
      await queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    },
    onError: (err) => {
      setErrorBanner(err instanceof ApiError ? err.message : "Order failed");
    },
  });

  const itemStatusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: OrderItemStatus }) =>
      orderApi.updateItemStatus(id, status),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["session", activeSessionId] });
    },
  });

  const voidItemMutation = useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason: string }) => {
      if (!activeBranchId || !activeSessionId || !sessionQuery.data) {
        return orderApi.voidItem(id, reason);
      }
      const target = sessionQuery.data.orders
        .flatMap((o) => o.items)
        .find((oi) => oi.id === id);
      if (!target) {
        return orderApi.voidItem(id, reason);
      }
      const res = await voidOrderItemOfflineSafe({
        branchId: activeBranchId,
        sessionId: activeSessionId,
        item: target,
        voidReason: reason,
        userId: user?.id ?? "",
      });
      return res.item;
    },
    onSuccess: async (voidedItem) => {
      setVoidTargetId(null);
      setVoidReason("");
      setErrorBanner(null);

      const categoryStation = new Map<string, Station>(
        (categoriesQuery.data ?? []).map((c) => [c.id, c.station]),
      );
      const itemCategory = new Map<string, string>(
        (itemsQuery.data ?? []).map((m) => [m.id, m.category_id]),
      );
      const catId = itemCategory.get(voidedItem.menu_item_id);
      const st = (catId ? categoryStation.get(catId) : undefined) ?? "KITCHEN";
      const parentOrder = sessionQuery.data?.orders.find((o) => o.id === voidedItem.order_id);

      if (st !== "NONE") {
        void dispatchKotPrintJobs({
          orderId: voidedItem.order_id,
          orderNumber: parentOrder?.order_number ?? "ORD",
          tableNames: sessionQuery.data?.tables.map((t) => t.name) ?? ["Table"],
          waiterName: user?.full_name ?? "Staff",
          createdAtIso: voidedItem.voided_at ?? new Date().toISOString(),
          itemsByStation: {
            [st]: [
              {
                name: voidedItem.item_name_snapshot,
                quantity: voidedItem.quantity,
                modifiers: voidedItem.modifiers.map((m) => m.modifier_name_snapshot),
                notes: voidedItem.notes,
                voidReason: voidedItem.void_reason,
              },
            ],
          },
          isVoid: true,
        });
      }

      await queryClient.invalidateQueries({ queryKey: ["session", activeSessionId] });
      await queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    },
    onError: (err) => {
      setErrorBanner(err instanceof ApiError ? err.message : "Void failed");
    },
  });

  const requestBillMutation = useMutation({
    mutationFn: () => sessionApi.requestBill(activeSessionId!),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["session", activeSessionId] });
      await queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
      setShowBillingModal(true);
    },
  });

  const filteredItems = useMemo(() => {
    const items = itemsQuery.data ?? [];
    return items.filter((item) => {
      const matchCat = selectedCategoryId === "ALL" || item.category_id === selectedCategoryId;
      const q = searchQuery.trim().toLowerCase();
      const matchSearch =
        !q ||
        item.name.toLowerCase().includes(q) ||
        (item.description?.toLowerCase().includes(q) ?? false);
      return matchCat && matchSearch;
    });
  }, [itemsQuery.data, selectedCategoryId, searchQuery]);

  const cartQty = useMemo(() => cart.reduce((s, c) => s + c.quantity, 0), [cart]);

  const cartSubtotal = useMemo(() => {
    return cart.reduce((sum, entry) => {
      const modSum = entry.modifiers.reduce((m, opt) => m + toAmount(opt.price_delta), 0);
      return sum + (toAmount(entry.menuItem.price) + modSum) * entry.quantity;
    }, 0);
  }, [cart]);

  if (!activeSessionId) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-6 text-center dark:border-zinc-800 dark:bg-[#161A1E]">
        <p className="text-sm font-semibold">No table open</p>
        <button
          type="button"
          onClick={() => setActiveScreen("tables")}
          className="mt-3 h-10 rounded-lg bg-[#047857] px-4 text-xs font-bold text-white"
        >
          Tables
        </button>
      </div>
    );
  }

  const openItemDrawer = (item: MenuItem) => {
    setDrawerItem(item);
    setDrawerQty(1);
    setDrawerNotes("");
    const defaults: string[] = [];
    for (const grp of item.modifier_groups) {
      if (grp.is_required && grp.options.length > 0) {
        defaults.push(grp.options[0].id);
      }
    }
    setDrawerOptionIds(defaults);
    setDrawerError(null);
  };

  const handleCardTap = (item: MenuItem) => {
    const hasRequired = item.modifier_groups.some((g) => g.is_required);
    if (item.modifier_groups.length > 0 || hasRequired) {
      openItemDrawer(item);
      return;
    }
    addToCart(item, 1, "", []);
  };

  const toggleModifierOption = (groupId: string, optionId: string, maxSelect: number) => {
    if (!drawerItem) return;
    const grp = drawerItem.modifier_groups.find((g) => g.id === groupId);
    if (!grp) return;
    const groupOptionIds = new Set(grp.options.map((o) => o.id));
    setDrawerOptionIds((prev) => {
      const currentlyInGroup = prev.filter((id) => groupOptionIds.has(id));
      const others = prev.filter((id) => !groupOptionIds.has(id));
      if (currentlyInGroup.includes(optionId)) {
        return [...others, ...currentlyInGroup.filter((id) => id !== optionId)];
      }
      if (maxSelect === 1) {
        return [...others, optionId];
      }
      if (currentlyInGroup.length >= maxSelect) {
        setDrawerError(`Max ${maxSelect}`);
        return prev;
      }
      setDrawerError(null);
      return [...prev, optionId];
    });
  };

  const confirmDrawerAdd = () => {
    if (!drawerItem) return;
    const selectedOpts: ModifierOption[] = [];
    for (const grp of drawerItem.modifier_groups) {
      const chosen = grp.options.filter((o) => drawerOptionIds.includes(o.id));
      if (grp.is_required && chosen.length === 0) {
        setDrawerError(`Pick ${grp.name}`);
        return;
      }
      selectedOpts.push(...chosen);
    }
    addToCart(drawerItem, drawerQty, drawerNotes, selectedOpts);
    setDrawerItem(null);
  };

  const session = sessionQuery.data;

  return (
    <div className="space-y-3">
      {/* Compact Session Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={() => setActiveScreen("tables")}
            aria-label="Back to tables"
            className="flex h-9 shrink-0 items-center gap-1 rounded-lg border border-zinc-300 px-2.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden sm:inline">Tables</span>
          </button>
          {session && (
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h2 className="truncate text-sm font-bold sm:text-base">
                  {session.tables.map((t) => t.name).join(" + ")}
                </h2>
                <span className="shrink-0 rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-semibold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                  {session.guest_count}p
                </span>
              </div>
              <p className="font-mono-num text-[11px] text-zinc-500">
                {formatMMK(session.items_subtotal)}
              </p>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={!session || requestBillMutation.isPending}
            onClick={() => requestBillMutation.mutate()}
            className="h-9 rounded-lg border border-amber-400 bg-amber-50 px-2.5 text-xs font-bold text-amber-950 transition hover:bg-amber-100 active:scale-[0.98] sm:px-3 dark:border-amber-600/60 dark:bg-amber-950/40 dark:text-amber-100"
          >
            Bill
          </button>
          <button
            type="button"
            disabled={!session}
            onClick={() => setShowBillingModal(true)}
            className="flex h-9 items-center gap-1 rounded-lg bg-[#047857] px-3 text-xs font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98]"
          >
            <Receipt className="h-3.5 w-3.5" />
            Pay
          </button>
        </div>
      </div>

      {/* Mobile Tab Switcher */}
      <div className="grid grid-cols-2 gap-1.5 rounded-lg bg-zinc-200/70 p-1 dark:bg-zinc-800 lg:hidden">
        <button
          type="button"
          onClick={() => setMobileTab("menu")}
          className={`h-9 rounded-md text-xs font-bold ${
            mobileTab === "menu" ? "bg-white text-zinc-900 dark:bg-zinc-700 dark:text-white" : ""
          }`}
        >
          Menu
        </button>
        <button
          type="button"
          onClick={() => setMobileTab("ticket")}
          className={`h-9 rounded-md text-xs font-bold ${
            mobileTab === "ticket" ? "bg-white text-zinc-900 dark:bg-zinc-700 dark:text-white" : ""
          }`}
        >
          Ticket ({cartQty})
        </button>
      </div>

      {errorBanner && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2 text-xs font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {errorBanner}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_370px]">
        {/* Menu Browser */}
        <div className={`${mobileTab === "ticket" ? "hidden lg:block" : "block"} min-w-0 space-y-3`}>
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
              <button
                type="button"
                onClick={() => setSelectedCategoryId("ALL")}
                className={`h-9 shrink-0 rounded-lg px-3 text-xs font-semibold whitespace-nowrap transition ${
                  selectedCategoryId === "ALL"
                    ? "bg-[#047857] text-white"
                    : "border border-zinc-200 bg-white text-zinc-700 dark:border-zinc-800 dark:bg-[#161A1E] dark:text-zinc-200"
                }`}
              >
                All
              </button>
              {(categoriesQuery.data ?? []).map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCategoryId(cat.id)}
                  className={`h-9 shrink-0 rounded-lg px-3 text-xs font-semibold whitespace-nowrap transition ${
                    selectedCategoryId === cat.id
                      ? "bg-[#047857] text-white"
                      : "border border-zinc-200 bg-white text-zinc-700 dark:border-zinc-800 dark:bg-[#161A1E] dark:text-zinc-200"
                  }`}
                >
                  {cat.name}
                </button>
              ))}
            </div>

            <div className="relative w-full shrink-0 sm:w-52">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-zinc-400" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search..."
                aria-label="Search menu"
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white pr-3 pl-9 text-xs dark:border-zinc-700 dark:bg-[#161A1E]"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 md:grid-cols-3 md:gap-3">
            {filteredItems.map((item) => {
              const showImg = Boolean(item.image_url) && !failedImages[item.id];
              return (
                <div
                  key={item.id}
                  className="group flex flex-col justify-between overflow-hidden rounded-xl border border-zinc-200 bg-white transition hover:border-[#047857] dark:border-zinc-800 dark:bg-[#161A1E]"
                >
                  <button
                    type="button"
                    onClick={() => handleCardTap(item)}
                    className="flex flex-1 flex-col text-left active:scale-[0.98]"
                  >
                    <div className="relative aspect-[4/3] w-full overflow-hidden bg-zinc-100 dark:bg-zinc-900">
                      {showImg ? (
                        <img
                          src={item.image_url!}
                          alt={item.name}
                          loading="lazy"
                          onError={() =>
                            setFailedImages((prev) => ({ ...prev, [item.id]: true }))
                          }
                          className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-zinc-300 dark:text-zinc-700">
                          <UtensilsCrossed className="h-7 w-7" />
                        </div>
                      )}
                    </div>
                    <div className="px-2.5 pt-2 sm:px-3 sm:pt-2.5">
                      <p className="line-clamp-2 text-xs font-bold leading-snug text-zinc-900 sm:text-sm dark:text-zinc-100">
                        {item.name}
                      </p>
                    </div>
                  </button>
                  <div className="mt-2 flex items-center justify-between gap-1 border-t border-zinc-100 px-2.5 py-2 sm:px-3 dark:border-zinc-800">
                    <span className="font-mono-num text-xs font-bold text-[#047857] sm:text-sm">
                      {formatMMK(item.price)}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => openItemDrawer(item)}
                        aria-label={`Customize ${item.name}`}
                        className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCardTap(item)}
                        aria-label={`Add ${item.name}`}
                        className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#047857] text-white transition hover:bg-[#065F46] active:scale-[0.95]"
                      >
                        <Plus className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Sticky Mobile Cart Bar */}
          {cartQty > 0 && mobileTab === "menu" && (
            <button
              type="button"
              onClick={() => setMobileTab("ticket")}
              className="flex h-12 w-full items-center justify-between rounded-xl bg-[#047857] px-4 text-xs font-bold text-white shadow-lg lg:hidden"
            >
              <span className="flex items-center gap-2">
                <ShoppingBag className="h-4 w-4" />
                {cartQty} item{cartQty > 1 ? "s" : ""}
              </span>
              <span className="font-mono-num">{formatMMK(cartSubtotal)} · View</span>
            </button>
          )}
        </div>

        {/* Ticket Column */}
        <div
          className={`${
            mobileTab === "menu" ? "hidden lg:flex" : "flex"
          } min-w-0 flex-col gap-3.5 rounded-xl border border-zinc-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-[#161A1E]`}
        >
          <div>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">
                Draft ({cartQty})
              </h3>
              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={clearCart}
                  className="text-xs font-semibold text-rose-600 hover:underline"
                >
                  Clear
                </button>
              )}
            </div>

            {cart.length === 0 ? (
              <p className="rounded-lg border border-dashed border-zinc-200 p-4 text-center text-xs text-zinc-400 dark:border-zinc-700">
                Empty draft
              </p>
            ) : (
              <div className="space-y-2">
                {cart.map((entry) => {
                  const unitPrice =
                    toAmount(entry.menuItem.price) +
                    entry.modifiers.reduce((s, m) => s + toAmount(m.price_delta), 0);
                  return (
                    <div
                      key={entry.cartId}
                      className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-2.5 dark:border-zinc-800 dark:bg-zinc-900/50"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-bold">{entry.menuItem.name}</p>
                          {entry.modifiers.length > 0 && (
                            <p className="text-[11px] text-zinc-500">
                              + {entry.modifiers.map((m) => m.name).join(", ")}
                            </p>
                          )}
                          {entry.notes && (
                            <p className="text-[11px] italic text-amber-700 dark:text-amber-400">
                              {entry.notes}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeFromCart(entry.cartId)}
                          className="p-1 text-zinc-400 hover:text-rose-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="mt-2 flex items-center justify-between">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => updateCartQuantity(entry.cartId, -1)}
                            className="flex h-7 w-7 items-center justify-center rounded border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-800"
                          >
                            <Minus className="h-3.5 w-3.5" />
                          </button>
                          <span className="font-mono-num w-6 text-center text-xs font-bold">
                            {entry.quantity}
                          </span>
                          <button
                            type="button"
                            onClick={() => updateCartQuantity(entry.cartId, 1)}
                            className="flex h-7 w-7 items-center justify-center rounded border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-800"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        <span className="font-mono-num text-xs font-bold">
                          {formatMMK(unitPrice * entry.quantity)}
                        </span>
                      </div>
                    </div>
                  );
                })}

                <div className="flex items-center justify-between pt-1 text-sm font-bold">
                  <span>Total</span>
                  <span className="font-mono-num">{formatMMK(cartSubtotal)}</span>
                </div>

                <button
                  type="button"
                  disabled={sendOrderMutation.isPending}
                  onClick={() => sendOrderMutation.mutate()}
                  className="flex h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-[#047857] text-xs font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
                >
                  <Send className="h-4 w-4" />
                  {sendOrderMutation.isPending ? "Sending..." : "Send"}
                </button>
              </div>
            )}
          </div>

          <div className="border-t border-zinc-200 pt-3 dark:border-zinc-800">
            <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-zinc-500">
              <ChefHat className="h-3.5 w-3.5 text-[#047857]" />
              Sent ({session?.orders.length ?? 0})
            </h3>
            {!session || session.orders.length === 0 ? (
              <p className="text-xs text-zinc-400">No sent orders</p>
            ) : (
              <div className="max-h-[380px] space-y-2.5 overflow-y-auto pr-1">
                {session.orders.map((order) => (
                  <div
                    key={order.id}
                    className="rounded-lg border border-zinc-200 p-2.5 dark:border-zinc-800"
                  >
                    <p className="font-mono-num mb-1.5 text-[11px] font-bold text-zinc-500">
                      {order.order_number}
                    </p>
                    <div className="space-y-2">
                      {order.items.map((item) => {
                        const unit =
                          toAmount(item.unit_price_snapshot) +
                          item.modifiers.reduce(
                            (s, m) => s + toAmount(m.price_delta_snapshot),
                            0,
                          );
                        const nextStep = NEXT_STATUS[item.status];
                        return (
                          <div
                            key={item.id}
                            className="border-t border-zinc-100 pt-2 first:border-t-0 first:pt-0 dark:border-zinc-800"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <p
                                  className={`text-xs font-semibold ${
                                    item.status === "VOIDED" ? "line-through opacity-60" : ""
                                  }`}
                                >
                                  {item.quantity}x {item.item_name_snapshot}
                                </p>
                                {item.modifiers.length > 0 && (
                                  <p className="text-[11px] text-zinc-500">
                                    {item.modifiers
                                      .map((m) => m.modifier_name_snapshot)
                                      .join(", ")}
                                  </p>
                                )}
                                {item.notes && (
                                  <p className="text-[11px] italic text-zinc-500">{item.notes}</p>
                                )}
                                {item.void_reason && (
                                  <p className="text-[11px] text-rose-600">{item.void_reason}</p>
                                )}
                              </div>
                              <div className="shrink-0 text-right">
                                <span className="font-mono-num block text-xs font-bold">
                                  {item.status === "VOIDED"
                                    ? "0 Ks"
                                    : formatMMK(unit * item.quantity)}
                                </span>
                                <span
                                  className={`mt-0.5 inline-block rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                    ITEM_STATUS_STYLE[item.status]
                                  }`}
                                >
                                  {item.status}
                                </span>
                              </div>
                            </div>

                            {item.status !== "VOIDED" && (
                              <div className="mt-1.5 flex items-center justify-end gap-1.5">
                                {nextStep && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      itemStatusMutation.mutate({
                                        id: item.id,
                                        status: nextStep.next,
                                      })
                                    }
                                    className="flex items-center gap-1 rounded border border-zinc-300 px-2 py-0.5 text-[11px] font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                                  >
                                    <Check className="h-3 w-3" />
                                    {nextStep.label}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setVoidTargetId(item.id);
                                    setVoidReason("");
                                  }}
                                  className="flex items-center gap-1 rounded border border-rose-200 px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 dark:border-rose-800 dark:text-rose-300"
                                >
                                  <Ban className="h-3 w-3" />
                                  Void
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Modifier & Note Drawer */}
      {drawerItem && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 backdrop-blur-xs sm:items-center sm:p-4">
          <div className="w-full max-w-md rounded-t-2xl border border-zinc-200 bg-white p-4 shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E] sm:rounded-2xl sm:p-5">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                {drawerItem.image_url && !failedImages[drawerItem.id] && (
                  <img
                    src={drawerItem.image_url}
                    alt={drawerItem.name}
                    onError={() =>
                      setFailedImages((prev) => ({ ...prev, [drawerItem.id]: true }))
                    }
                    className="h-12 w-12 shrink-0 rounded-lg object-cover"
                  />
                )}
                <div className="min-w-0">
                  <h3 className="truncate text-base font-bold">{drawerItem.name}</h3>
                  <p className="font-mono-num text-sm font-semibold text-[#047857]">
                    {formatMMK(drawerItem.price)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDrawerItem(null)}
                className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {drawerError && (
              <div className="mb-3 rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
                {drawerError}
              </div>
            )}

            <div className="max-h-[50dvh] space-y-3 overflow-y-auto pr-1">
              {drawerItem.modifier_groups.map((grp) => (
                <div key={grp.id}>
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-xs font-bold">{grp.name}</span>
                    <span className="text-[11px] text-zinc-500">
                      {grp.is_required ? "Required" : "Optional"} · {grp.max_select}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-1.5">
                    {grp.options.map((opt) => {
                      const active = drawerOptionIds.includes(opt.id);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => toggleModifierOption(grp.id, opt.id, grp.max_select)}
                          className={`flex h-10 items-center justify-between rounded-lg border px-3 text-xs font-semibold transition ${
                            active
                              ? "border-[#047857] bg-emerald-50 text-emerald-950 dark:border-emerald-500 dark:bg-emerald-950/40 dark:text-emerald-100"
                              : "border-zinc-200 bg-white dark:border-zinc-700 dark:bg-zinc-900"
                          }`}
                        >
                          <span>{opt.name}</span>
                          <span className="font-mono-num">
                            {toAmount(opt.price_delta) > 0
                              ? `+${formatMMK(opt.price_delta)}`
                              : "Free"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}

              <div>
                <label
                  htmlFor="item-special-note"
                  className="mb-1 block text-xs font-bold text-zinc-600 dark:text-zinc-300"
                >
                  Note
                </label>
                <input
                  id="item-special-note"
                  type="text"
                  value={drawerNotes}
                  onChange={(e) => setDrawerNotes(e.target.value)}
                  placeholder="Less spicy, no ice..."
                  className="h-10 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
            </div>

            <div className="mt-4 flex items-center gap-3">
              <div className="flex items-center gap-2 rounded-lg border border-zinc-300 px-2 py-1 dark:border-zinc-700">
                <button
                  type="button"
                  onClick={() => setDrawerQty((q) => Math.max(1, q - 1))}
                  className="p-1.5"
                >
                  <Minus className="h-4 w-4" />
                </button>
                <span className="font-mono-num w-6 text-center text-sm font-bold">{drawerQty}</span>
                <button
                  type="button"
                  onClick={() => setDrawerQty((q) => q + 1)}
                  className="p-1.5"
                >
                  <Plus className="h-4 w-4" />
                </button>
              </div>
              <button
                type="button"
                onClick={confirmDrawerAdd}
                className="h-11 flex-1 rounded-xl bg-[#047857] text-sm font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98]"
              >
                Add
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Void Modal */}
      {voidTargetId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-sm rounded-2xl border border-zinc-200 bg-white p-4 shadow-xl dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="text-sm font-bold">Void Item</h3>
            <div className="mt-3">
              <input
                id="void-reason-input"
                type="text"
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder="Reason..."
                className="h-10 w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setVoidTargetId(null)}
                className="h-9 rounded-lg border border-zinc-300 px-3 text-xs font-semibold dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={voidReason.trim().length < 2 || voidItemMutation.isPending}
                onClick={() =>
                  voidItemMutation.mutate({ id: voidTargetId, reason: voidReason.trim() })
                }
                className="h-9 rounded-lg bg-rose-600 px-4 text-xs font-bold text-white disabled:opacity-50"
              >
                Void
              </button>
            </div>
          </div>
        </div>
      )}

      {showBillingModal && session && (
        <BillingCheckoutModal
          session={session}
          onClose={() => setShowBillingModal(false)}
          onSessionSettled={() => {
            setShowBillingModal(false);
            setActiveScreen("tables");
          }}
        />
      )}
    </div>
  );
}
