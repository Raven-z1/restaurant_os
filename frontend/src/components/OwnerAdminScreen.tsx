import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building, Grid3X3, Plus, Trash2, Users, Utensils } from "lucide-react";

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

  // Branch form
  const [branchName, setBranchName] = useState("");
  const [branchCode, setBranchCode] = useState("");
  const [branchAddress, setBranchAddress] = useState("");

  // Category & Menu Item forms
  const [catName, setCatName] = useState("");
  const [catStation, setCatStation] = useState<Station>("KITCHEN");
  const [itemName, setItemName] = useState("");
  const [itemCategoryId, setItemCategoryId] = useState("");
  const [itemPrice, setItemPrice] = useState("4500");

  // Staff form
  const [staffName, setStaffName] = useState("");
  const [staffEmail, setStaffEmail] = useState("");
  const [staffPin, setStaffPin] = useState("");
  const [staffRole, setStaffRole] = useState<UserRole>("WAITER");
  const [staffBranchId, setStaffBranchId] = useState(activeBranchId ?? "");

  // Floor & Table forms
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
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed to create branch"),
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
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed to create category"),
  });

  const createItemMutation = useMutation({
    mutationFn: () =>
      menuApi.createItem({
        category_id: itemCategoryId || categoriesQuery.data?.[0]?.id || "",
        name: itemName.trim(),
        price: toFixedMoney(toAmount(itemPrice)),
      }),
    onSuccess: async () => {
      setItemName("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["admin-items"] });
      await queryClient.invalidateQueries({ queryKey: ["menu-items"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed to create menu item"),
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
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed to create staff"),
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
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed to create floor zone"),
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
    onError: (e) => setError(e instanceof ApiError ? e.message : "Failed to create table"),
  });

  const deleteTableMutation = useMutation({
    mutationFn: (tableId: string) => floorApi.deleteTable(tableId),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : "Cannot delete active table"),
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap gap-2 rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-[#161A1E]">
        {(
          [
            { id: "branches", label: "Branches", icon: Building },
            { id: "menu", label: "Menu & Categories", icon: Utensils },
            { id: "staff", label: "Staff & PINs", icon: Users },
            { id: "tables", label: "Floor & Tables", icon: Grid3X3 },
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
              className={`flex min-h-[40px] items-center gap-2 rounded-lg px-4 text-xs font-bold transition ${
                tab === item.id
                  ? "bg-[#047857] text-white"
                  : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200"
              }`}
            >
              <Icon className="h-4 w-4" />
              {item.label}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </div>
      )}

      {tab === "branches" && (
        <div className="grid gap-5 lg:grid-cols-[360px_1fr]">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createBranchMutation.mutate();
            }}
            className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
          >
            <h3 className="text-sm font-bold">Add Branch</h3>
            <div>
              <label className="mb-1 block text-xs font-semibold">Branch Name</label>
              <input
                type="text"
                required
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder="e.g. Naypyidaw Branch"
                className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold">Branch Code</label>
              <input
                type="text"
                required
                value={branchCode}
                onChange={(e) => setBranchCode(e.target.value)}
                placeholder="e.g. NPT-01"
                className="font-mono-num min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold">Address</label>
              <input
                type="text"
                value={branchAddress}
                onChange={(e) => setBranchAddress(e.target.value)}
                placeholder="Street & township"
                className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <button
              type="submit"
              disabled={createBranchMutation.isPending}
              className="flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#047857] text-xs font-bold text-white"
            >
              <Plus className="h-4 w-4" />
              Create Branch
            </button>
          </form>

          <div className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="text-sm font-bold">Active Branches ({branchesQuery.data?.length ?? 0})</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              {(branchesQuery.data ?? []).map((b) => (
                <div
                  key={b.id}
                  className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
                >
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-bold">{b.name}</p>
                    <span className="font-mono-num rounded bg-zinc-100 px-2 py-0.5 text-xs font-semibold dark:bg-zinc-800">
                      {b.code}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-zinc-500">{b.address || "No address"}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "menu" && (
        <div className="grid gap-5 lg:grid-cols-[360px_1fr]">
          <div className="space-y-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createCategoryMutation.mutate();
              }}
              className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
            >
              <h3 className="text-sm font-bold">New Category</h3>
              <div>
                <label className="mb-1 block text-xs font-semibold">Category Name</label>
                <input
                  type="text"
                  required
                  value={catName}
                  onChange={(e) => setCatName(e.target.value)}
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold">Prep Station</label>
                <select
                  value={catStation}
                  onChange={(e) => setCatStation(e.target.value as Station)}
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <option value="KITCHEN">KITCHEN</option>
                  <option value="BAR">BAR</option>
                  <option value="NONE">NONE</option>
                </select>
              </div>
              <button
                type="submit"
                className="min-h-[40px] w-full rounded-lg bg-zinc-900 text-xs font-bold text-white dark:bg-white dark:text-zinc-900"
              >
                Add Category
              </button>
            </form>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                createItemMutation.mutate();
              }}
              className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
            >
              <h3 className="text-sm font-bold">New Menu Item</h3>
              <div>
                <label className="mb-1 block text-xs font-semibold">Category</label>
                <select
                  value={itemCategoryId || categoriesQuery.data?.[0]?.id || ""}
                  onChange={(e) => setItemCategoryId(e.target.value)}
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                >
                  {(categoriesQuery.data ?? []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold">Item Name</label>
                <input
                  type="text"
                  required
                  value={itemName}
                  onChange={(e) => setItemName(e.target.value)}
                  placeholder="e.g. Kyay Oh (ကြေးအိုး)"
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold">Price (MMK)</label>
                <input
                  type="number"
                  min="0"
                  step="100"
                  required
                  value={itemPrice}
                  onChange={(e) => setItemPrice(e.target.value)}
                  className="font-mono-num min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
              <button
                type="submit"
                className="min-h-[42px] w-full rounded-lg bg-[#047857] text-xs font-bold text-white"
              >
                Add Menu Item
              </button>
            </form>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="mb-3 text-sm font-bold">Menu Catalog ({itemsQuery.data?.length ?? 0})</h3>
            <div className="space-y-2">
              {(itemsQuery.data ?? []).map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-zinc-200 px-3 py-2.5 dark:border-zinc-800"
                >
                  <div>
                    <p className="text-sm font-semibold">{item.name}</p>
                    <p className="font-mono-num text-xs text-zinc-500">{formatMMK(item.price)}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      toggleItemAvailability.mutate({
                        id: item.id,
                        isAvailable: !item.is_available,
                      })
                    }
                    className={`rounded-full px-3 py-1 text-xs font-bold ${
                      item.is_available
                        ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200"
                        : "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                    }`}
                  >
                    {item.is_available ? "Available" : "Hidden"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "staff" && (
        <div className="grid gap-5 lg:grid-cols-[360px_1fr]">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createStaffMutation.mutate();
            }}
            className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
          >
            <h3 className="text-sm font-bold">Create Branch Staff</h3>
            <div>
              <label className="mb-1 block text-xs font-semibold">Full Name</label>
              <input
                type="text"
                required
                value={staffName}
                onChange={(e) => setStaffName(e.target.value)}
                className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-xs font-semibold">Role</label>
                <select
                  value={staffRole}
                  onChange={(e) => setStaffRole(e.target.value as UserRole)}
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <option value="WAITER">WAITER</option>
                  <option value="CASHIER">CASHIER</option>
                  <option value="MANAGER">MANAGER</option>
                  <option value="KITCHEN">KITCHEN</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold">4-Digit PIN</label>
                <input
                  type="text"
                  maxLength={4}
                  pattern="\d{4}"
                  required
                  value={staffPin}
                  onChange={(e) => setStaffPin(e.target.value.replace(/\D/g, ""))}
                  placeholder="3333"
                  className="font-mono-num min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold">Assigned Branch</label>
              <select
                value={staffBranchId || activeBranchId || branchesQuery.data?.[0]?.id || ""}
                onChange={(e) => setStaffBranchId(e.target.value)}
                className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              >
                {(branchesQuery.data ?? []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.code})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold">Email (optional)</label>
              <input
                type="email"
                value={staffEmail}
                onChange={(e) => setStaffEmail(e.target.value)}
                className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <button
              type="submit"
              disabled={createStaffMutation.isPending}
              className="min-h-[42px] w-full rounded-lg bg-[#047857] text-xs font-bold text-white"
            >
              Create Staff Member
            </button>
          </form>

          <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="mb-3 text-sm font-bold">Staff Directory ({staffQuery.data?.length ?? 0})</h3>
            <div className="space-y-2">
              {(staffQuery.data ?? []).map((u) => (
                <div
                  key={u.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-zinc-200 px-3 py-2.5 dark:border-zinc-800"
                >
                  <div>
                    <p className="text-sm font-semibold">{u.full_name}</p>
                    <p className="text-xs text-zinc-500">
                      {u.role} {u.email ? `- ${u.email}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      toggleStaffActive.mutate({ id: u.id, isActive: !u.is_active })
                    }
                    className={`rounded-full px-3 py-1 text-xs font-bold ${
                      u.is_active
                        ? "bg-emerald-100 text-emerald-900"
                        : "bg-zinc-200 text-zinc-600"
                    }`}
                  >
                    {u.is_active ? "Active" : "Disabled"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "tables" && (
        <div className="grid gap-5 lg:grid-cols-[360px_1fr]">
          <div className="space-y-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createZoneMutation.mutate();
              }}
              className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
            >
              <h3 className="text-sm font-bold">Add Floor Zone</h3>
              <div>
                <label className="mb-1 block text-xs font-semibold">Zone Name</label>
                <input
                  type="text"
                  required
                  value={zoneName}
                  onChange={(e) => setZoneName(e.target.value)}
                  placeholder="e.g. Rooftop Lounge"
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
              <button
                type="submit"
                className="min-h-[40px] w-full rounded-lg bg-zinc-900 text-xs font-bold text-white dark:bg-white dark:text-zinc-900"
              >
                Create Floor Zone
              </button>
            </form>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                createTableMutation.mutate();
              }}
              className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]"
            >
              <h3 className="text-sm font-bold">Add Dining Table</h3>
              <div>
                <label className="mb-1 block text-xs font-semibold">Floor Zone</label>
                <select
                  value={tableZoneId || zonesQuery.data?.[0]?.id || ""}
                  onChange={(e) => setTableZoneId(e.target.value)}
                  className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                >
                  {(zonesQuery.data ?? []).map((z) => (
                    <option key={z.id} value={z.id}>
                      {z.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold">Table Code</label>
                  <input
                    type="text"
                    required
                    value={tableName}
                    onChange={(e) => setTableName(e.target.value)}
                    placeholder="T-09"
                    className="min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold">Seats</label>
                  <input
                    type="number"
                    min="1"
                    max="24"
                    value={tableCapacity}
                    onChange={(e) => setTableCapacity(e.target.value)}
                    className="font-mono-num min-h-[40px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              </div>
              <button
                type="submit"
                className="min-h-[42px] w-full rounded-lg bg-[#047857] text-xs font-bold text-white"
              >
                Add Table
              </button>
            </form>
          </div>

          <div className="space-y-4 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <h3 className="text-sm font-bold">Branch Floor Layout</h3>
            {(zonesQuery.data ?? []).map((z) => (
              <div key={z.id} className="space-y-2">
                <p className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                  {z.name}
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {z.tables.map((t) => (
                    <div
                      key={t.id}
                      className="flex items-center justify-between rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
                    >
                      <div>
                        <p className="font-bold">{t.name}</p>
                        <p className="text-zinc-500">{t.capacity} seats</p>
                      </div>
                      <button
                        type="button"
                        disabled={t.status !== "AVAILABLE"}
                        onClick={() => deleteTableMutation.mutate(t.id)}
                        className="rounded p-1.5 text-zinc-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30"
                        title="Delete available table"
                      >
                        <Trash2 className="h-4 w-4" />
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
