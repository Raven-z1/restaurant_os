import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building, Grid3X3, Image as ImageIcon, Plus, Trash2, Users, Utensils } from "lucide-react";

import { ApiError, branchApi, floorApi, menuApi, staffApi } from "../lib/api";
import { formatMMK, toFixedMoney, toAmount } from "../lib/format";
import { usePosStore } from "../store/usePosStore";
import type { Station, UserRole } from "../types/pos";

type AdminTab = "branches" | "menu" | "staff" | "tables";

export function OwnerAdminScreen() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<AdminTab>("branches");
  const [error, setError] = useState<string | null>(null);

  const [branchName, setBranchName] = useState("");
  const [branchCode, setBranchCode] = useState("");
  const [branchAddress, setBranchAddress] = useState("");

  const [catName, setCatName] = useState("");
  const [catStation, setCatStation] = useState<Station>("KITCHEN");
  const [itemName, setItemName] = useState("");
  const [itemCategoryId, setItemCategoryId] = useState("");
  const [itemPrice, setItemPrice] = useState("4500");
  const [itemImageUrl, setItemImageUrl] = useState("");
  const [editingImageId, setEditingImageId] = useState<string | null>(null);
  const [editingImageUrl, setEditingImageUrl] = useState("");

  const [staffName, setStaffName] = useState("");
  const [staffEmail, setStaffEmail] = useState("");
  const [staffPin, setStaffPin] = useState("");
  const [staffRole, setStaffRole] = useState<UserRole>("WAITER");
  const [staffBranchId, setStaffBranchId] = useState(activeBranchId ?? "");

  const [zoneName, setZoneName] = useState("");
  const [tableName, setTableName] = useState("");
  const [tableZoneId, setTableZoneId] = useState("");
  const [tableCapacity, setTableCapacity] = useState("4");

  const branchesQuery = useQuery({ queryKey: ["branches"], queryFn: branchApi.list });
  const categoriesQuery = useQuery({
    queryKey: ["admin-categories"],
    queryFn: () => menuApi.listCategories(true),
  });
  const itemsQuery = useQuery({
    queryKey: ["admin-items"],
    queryFn: () => menuApi.listItems(true),
  });
  const staffQuery = useQuery({ queryKey: ["staff"], queryFn: staffApi.list });
  const zonesQuery = useQuery({
    queryKey: ["floor-zones", activeBranchId],
    queryFn: floorApi.listZones,
    enabled: Boolean(activeBranchId),
  });

  const createBranchMutation = useMutation({
    mutationFn: () =>
      branchApi.create({
        name: branchName.trim(),
        code: branchCode.trim(),
        address: branchAddress.trim() || null,
      }),
    onSuccess: async () => {
      setBranchName("");
      setBranchCode("");
      setBranchAddress("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["branches"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed"),
  });

  const createCategoryMutation = useMutation({
    mutationFn: () =>
      menuApi.createCategory({
        name: catName.trim(),
        sort_order: (categoriesQuery.data?.length ?? 0) + 1,
        station: catStation,
      }),
    onSuccess: async () => {
      setCatName("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["admin-categories"] });
      await queryClient.invalidateQueries({ queryKey: ["menu-categories"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed"),
  });

  const createItemMutation = useMutation({
    mutationFn: () =>
      menuApi.createItem({
        category_id: itemCategoryId || categoriesQuery.data?.[0]?.id || "",
        name: itemName.trim(),
        price: toFixedMoney(toAmount(itemPrice)),
        image_url: itemImageUrl.trim() || null,
      }),
    onSuccess: async () => {
      setItemName("");
      setItemImageUrl("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["admin-items"] });
      await queryClient.invalidateQueries({ queryKey: ["menu-items"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed"),
  });

  const updateItemImageMutation = useMutation({
    mutationFn: ({ id, imageUrl }: { id: string; imageUrl: string | null }) =>
      menuApi.updateItem(id, { image_url: imageUrl }),
    onSuccess: async () => {
      setEditingImageId(null);
      setEditingImageUrl("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["admin-items"] });
      await queryClient.invalidateQueries({ queryKey: ["menu-items"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Update failed"),
  });

  const toggleItemAvailability = useMutation({
    mutationFn: ({ id, isAvailable }: { id: string; isAvailable: boolean }) =>
      menuApi.updateItem(id, { is_available: isAvailable }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["admin-items"] });
      await queryClient.invalidateQueries({ queryKey: ["menu-items"] });
    },
  });

  const createStaffMutation = useMutation({
    mutationFn: () =>
      staffApi.create({
        full_name: staffName.trim(),
        email: staffEmail.trim() || null,
        pin: staffPin.trim() || null,
        role: staffRole,
        branch_id: staffBranchId || activeBranchId || branchesQuery.data?.[0]?.id || null,
      }),
    onSuccess: async () => {
      setStaffName("");
      setStaffEmail("");
      setStaffPin("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["staff"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed"),
  });

  const toggleStaffActive = useMutation({
    mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) =>
      staffApi.update(id, { is_active: isActive }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["staff"] });
    },
  });

  const createZoneMutation = useMutation({
    mutationFn: () =>
      floorApi.createZone({
        name: zoneName.trim(),
        sort_order: (zonesQuery.data?.length ?? 0) + 1,
      }),
    onSuccess: async () => {
      setZoneName("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed"),
  });

  const createTableMutation = useMutation({
    mutationFn: () =>
      floorApi.createTable({
        floor_zone_id: tableZoneId || zonesQuery.data?.[0]?.id || "",
        name: tableName.trim(),
        capacity: Number(tableCapacity) || 4,
        pos_x: 0,
        pos_y: 0,
      }),
    onSuccess: async () => {
      setTableName("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed"),
  });

  const deleteTableMutation = useMutation({
    mutationFn: (tableId: string) => floorApi.deleteTable(tableId),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Table busy"),
  });

  return (
    <div className="space-y-4">
      <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto rounded-xl border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-[#161A1E]">
        {(
          [
            { id: "branches", label: "Branches", icon: Building },
            { id: "menu", label: "Menu", icon: Utensils },
            { id: "staff", label: "Staff", icon: Users },
            { id: "tables", label: "Tables", icon: Grid3X3 },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setTab(item.id);
                setError(null);
              }}
              className={`flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-3.5 text-xs font-bold transition ${
                tab === item.id
                  ? "bg-[#047857] text-white"
                  : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </div>
      )}

      {tab === "branches" && (
        <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createBranchMutation.mutate();
            }}
            className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
          >
            <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">Add Branch</h3>
            <input
              type="text"
              required
              value={branchName}
              onChange={(e) => setBranchName(e.target.value)}
              placeholder="Name"
              className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <input
              type="text"
              required
              value={branchCode}
              onChange={(e) => setBranchCode(e.target.value)}
              placeholder="Code (e.g. NPT-01)"
              className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <input
              type="text"
              value={branchAddress}
              onChange={(e) => setBranchAddress(e.target.value)}
              placeholder="Address"
              className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <button
              type="submit"
              disabled={createBranchMutation.isPending}
              className="flex h-10 w-full items-center justify-center gap-1 rounded-xl bg-[#047857] text-xs font-bold text-white"
            >
              <Plus className="h-4 w-4" />
              Create
            </button>
          </form>

          <div className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">
              Branches ({branchesQuery.data?.length ?? 0})
            </h3>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {(branchesQuery.data ?? []).map((b) => (
                <div
                  key={b.id}
                  className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="truncate text-sm font-bold">{b.name}</p>
                    <span className="font-mono-num shrink-0 rounded bg-zinc-100 px-2 py-0.5 text-[11px] font-semibold dark:bg-zinc-800">
                      {b.code}
                    </span>
                  </div>
                  <p className="mt-1 truncate text-xs text-zinc-500">{b.address || "-"}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "menu" && (
        <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
          <div className="space-y-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createCategoryMutation.mutate();
              }}
              className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
            >
              <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">Category</h3>
              <input
                type="text"
                required
                value={catName}
                onChange={(e) => setCatName(e.target.value)}
                placeholder="Category name"
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
              <select
                value={catStation}
                onChange={(e) => setCatStation(e.target.value as Station)}
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              >
                <option value="KITCHEN">KITCHEN</option>
                <option value="BAR">BAR</option>
                <option value="NONE">NONE</option>
              </select>
              <button
                type="submit"
                className="h-9 w-full rounded-xl bg-zinc-900 text-xs font-bold text-white dark:bg-white dark:text-zinc-900"
              >
                Add Category
              </button>
            </form>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                createItemMutation.mutate();
              }}
              className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
            >
              <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">Menu Item</h3>
              <select
                value={itemCategoryId || categoriesQuery.data?.[0]?.id || ""}
                onChange={(e) => setItemCategoryId(e.target.value)}
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              >
                {(categoriesQuery.data ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <input
                type="text"
                required
                value={itemName}
                onChange={(e) => setItemName(e.target.value)}
                placeholder="Item name"
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
              <input
                type="number"
                min="0"
                step="100"
                required
                value={itemPrice}
                onChange={(e) => setItemPrice(e.target.value)}
                placeholder="Price"
                className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
              <input
                type="text"
                value={itemImageUrl}
                onChange={(e) => setItemImageUrl(e.target.value)}
                placeholder="Image URL (optional)"
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
              <button
                type="submit"
                className="h-10 w-full rounded-xl bg-[#047857] text-xs font-bold text-white"
              >
                Add Item
              </button>
            </form>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="mb-2.5 text-xs font-bold uppercase tracking-wide text-zinc-500">
              Items ({itemsQuery.data?.length ?? 0})
            </h3>
            <div className="space-y-2">
              {(itemsQuery.data ?? []).map((item) => {
                const isEditingImg = editingImageId === item.id;
                return (
                  <div
                    key={item.id}
                    className="space-y-2 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-800"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        {item.image_url ? (
                          <img
                            src={item.image_url}
                            alt={item.name}
                            className="h-10 w-10 shrink-0 rounded-lg object-cover bg-zinc-100 dark:bg-zinc-900"
                          />
                        ) : (
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-400 dark:bg-zinc-900">
                            <Utensils className="h-4 w-4" />
                          </div>
                        )}
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold sm:text-sm">{item.name}</p>
                          <p className="font-mono-num text-[11px] text-zinc-500">
                            {formatMMK(item.price)}
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (isEditingImg) {
                              setEditingImageId(null);
                            } else {
                              setEditingImageId(item.id);
                              setEditingImageUrl(item.image_url ?? "");
                            }
                          }}
                          aria-label={`Set image for ${item.name}`}
                          className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                        >
                          <ImageIcon className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            toggleItemAvailability.mutate({
                              id: item.id,
                              isAvailable: !item.is_available,
                            })
                          }
                          className={`rounded-full px-2.5 py-1 text-[11px] font-bold ${
                            item.is_available
                              ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200"
                              : "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                          }`}
                        >
                          {item.is_available ? "On" : "Hidden"}
                        </button>
                      </div>
                    </div>

                    {isEditingImg && (
                      <form
                        className="flex gap-1.5 pt-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          updateItemImageMutation.mutate({
                            id: item.id,
                            imageUrl: editingImageUrl.trim() || null,
                          });
                        }}
                      >
                        <input
                          type="text"
                          value={editingImageUrl}
                          onChange={(e) => setEditingImageUrl(e.target.value)}
                          placeholder="/menu/photo.jpg or https://..."
                          className="h-8 min-w-0 flex-1 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        />
                        <button
                          type="submit"
                          disabled={updateItemImageMutation.isPending}
                          className="h-8 rounded-lg bg-[#047857] px-3 text-xs font-bold text-white"
                        >
                          Save
                        </button>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {tab === "staff" && (
        <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createStaffMutation.mutate();
            }}
            className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
          >
            <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">Add Staff</h3>
            <input
              type="text"
              required
              value={staffName}
              onChange={(e) => setStaffName(e.target.value)}
              placeholder="Full name"
              className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={staffRole}
                onChange={(e) => setStaffRole(e.target.value as UserRole)}
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              >
                <option value="WAITER">WAITER</option>
                <option value="CASHIER">CASHIER</option>
                <option value="MANAGER">MANAGER</option>
                <option value="KITCHEN">KITCHEN</option>
              </select>
              <input
                type="text"
                maxLength={4}
                pattern="\d{4}"
                required
                value={staffPin}
                onChange={(e) => setStaffPin(e.target.value.replace(/\D/g, ""))}
                placeholder="4-digit PIN"
                className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <select
              value={staffBranchId || activeBranchId || branchesQuery.data?.[0]?.id || ""}
              onChange={(e) => setStaffBranchId(e.target.value)}
              className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            >
              {(branchesQuery.data ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
            <input
              type="email"
              value={staffEmail}
              onChange={(e) => setStaffEmail(e.target.value)}
              placeholder="Email (optional)"
              className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <button
              type="submit"
              disabled={createStaffMutation.isPending}
              className="h-10 w-full rounded-xl bg-[#047857] text-xs font-bold text-white"
            >
              Add Staff
            </button>
          </form>

          <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="mb-2.5 text-xs font-bold uppercase tracking-wide text-zinc-500">
              Staff ({staffQuery.data?.length ?? 0})
            </h3>
            <div className="space-y-2">
              {(staffQuery.data ?? []).map((u) => (
                <div
                  key={u.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-800"
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold sm:text-sm">{u.full_name}</p>
                    <p className="truncate text-[11px] text-zinc-500">
                      {u.role} {u.email ? `· ${u.email}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      toggleStaffActive.mutate({ id: u.id, isActive: !u.is_active })
                    }
                    className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold ${
                      u.is_active
                        ? "bg-emerald-100 text-emerald-900"
                        : "bg-zinc-200 text-zinc-600"
                    }`}
                  >
                    {u.is_active ? "Active" : "Off"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "tables" && (
        <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
          <div className="space-y-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createZoneMutation.mutate();
              }}
              className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
            >
              <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">Add Zone</h3>
              <input
                type="text"
                required
                value={zoneName}
                onChange={(e) => setZoneName(e.target.value)}
                placeholder="Zone name"
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
              <button
                type="submit"
                className="h-9 w-full rounded-xl bg-zinc-900 text-xs font-bold text-white dark:bg-white dark:text-zinc-900"
              >
                Add Zone
              </button>
            </form>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                createTableMutation.mutate();
              }}
              className="space-y-2.5 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
            >
              <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">Add Table</h3>
              <select
                value={tableZoneId || zonesQuery.data?.[0]?.id || ""}
                onChange={(e) => setTableZoneId(e.target.value)}
                className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              >
                {(zonesQuery.data ?? []).map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.name}
                  </option>
                ))}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  required
                  value={tableName}
                  onChange={(e) => setTableName(e.target.value)}
                  placeholder="T-09"
                  className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
                <input
                  type="number"
                  min="1"
                  max="24"
                  value={tableCapacity}
                  onChange={(e) => setTableCapacity(e.target.value)}
                  placeholder="Seats"
                  className="font-mono-num h-9 w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
              <button
                type="submit"
                className="h-10 w-full rounded-xl bg-[#047857] text-xs font-bold text-white"
              >
                Add Table
              </button>
            </form>
          </div>

          <div className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">Floor Layout</h3>
            {(zonesQuery.data ?? []).map((z) => (
              <div key={z.id} className="space-y-1.5">
                <p className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                  {z.name}
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {z.tables.map((t) => (
                    <div
                      key={t.id}
                      className="flex items-center justify-between rounded-lg border border-zinc-200 px-2.5 py-2 text-xs dark:border-zinc-800"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-bold">{t.name}</p>
                        <p className="text-[11px] text-zinc-500">{t.capacity}p</p>
                      </div>
                      <button
                        type="button"
                        disabled={t.status !== "AVAILABLE"}
                        onClick={() => deleteTableMutation.mutate(t.id)}
                        className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30"
                        title="Delete"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
