import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Capacitor } from "@capacitor/core";
import { Haptics, NotificationType } from "@capacitor/haptics";
import {
  AlertCircle,
  BarChart3,
  BellRing,
  Boxes,
  Calculator,
  ChefHat,
  Grid2X2,
  KeyRound,
  LogOut,
  Moon,
  Printer,
  RefreshCw,
  Settings,
  ShieldAlert,
  Sun,
  UtensilsCrossed,
  X,
} from "lucide-react";

import { useBranchSocket } from "../hooks/useBranchSocket";
import { ApiError, authApi, branchApi } from "../lib/api";
import { playReadyPing } from "../lib/kdsSound";
import { attemptOfflinePinSwitch, cacheBranchAuthSnapshot } from "../lib/offline/offlinePinAuth";
import { isOfflineOutageError } from "../lib/offline/optimisticPos";
import { getStorageAdapter } from "../lib/offline/sqliteAdapter";
import { usePosStore, type AppScreen } from "../store/usePosStore";
import { useSyncStore } from "../store/useSyncStore";
import { ConflictResolutionPage } from "../features/ConflictResolutionPage";
import { ExpensesAndPnlPage } from "../features/ExpensesAndPnlPage";
import { InventoryWorkspacePage } from "../features/InventoryWorkspacePage";
import { SyncQueueDrawer } from "../features/SyncQueueDrawer";
import { SyncStatusBanner } from "../features/SyncStatusBanner";
import type { Branch } from "../types/pos";
import { KdsBoardPage } from "./KdsBoardPage";
import { OrderEntryScreen } from "./OrderEntryScreen";
import { OwnerAdminScreen } from "./OwnerAdminScreen";
import { PrinterSettingsPage } from "./PrinterSettingsPage";
import { ShiftSummaryScreen } from "./ShiftSummaryScreen";
import { TableMapScreen } from "./TableMapScreen";

const SCREEN_TO_PATH: Record<AppScreen, string> = {
  tables: "/",
  order: "/order",
  shifts: "/shifts",
  inventory: "/inventory",
  pnl: "/pnl",
  conflicts: "/conflicts",
  admin: "/admin",
  kds: "/kds",
  printers: "/printers",
};

export function PosLayout() {
  const user = usePosStore((s) => s.user)!;
  const tenantName = usePosStore((s) => s.tenantName);
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const setActiveBranchId = usePosStore((s) => s.setActiveBranchId);
  const activeScreen = usePosStore((s) => s.activeScreen);
  const setActiveScreen = usePosStore((s) => s.setActiveScreen);
  const darkMode = usePosStore((s) => s.darkMode);
  const setDarkMode = usePosStore((s) => s.setDarkMode);
  const logout = usePosStore((s) => s.logout);
  const printAlerts = usePosStore((s) => s.printAlerts);
  const dismissPrintAlert = usePosStore((s) => s.dismissPrintAlert);
  const waiterAlerts = usePosStore((s) => s.waiterAlerts);
  const addWaiterAlert = usePosStore((s) => s.addWaiterAlert);
  const dismissWaiterAlert = usePosStore((s) => s.dismissWaiterAlert);
  const setAuth = usePosStore((s) => s.setAuth);
  const openConflictCount = useSyncStore((s) => s.openConflictCount);

  const [showSyncDrawer, setShowSyncDrawer] = useState(false);
  const [showSwitchPinModal, setShowSwitchPinModal] = useState(false);
  const [switchPin, setSwitchPin] = useState("");
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switchingPin, setSwitchingPin] = useState(false);

  const wsStatus = useBranchSocket();

  const branchesQuery = useQuery({
    queryKey: ["branches"],
    queryFn: async () => {
      const storage = await getStorageAdapter();
      const key = "tenant_branches";
      try {
        const list = await branchApi.list();
        await storage.setCatalog(key, list);
        return list;
      } catch (err) {
        if (!isOfflineOutageError(err)) throw err;
        return (await storage.getCatalog<Branch[]>(key)) ?? [];
      }
    },
  });

  useEffect(() => {
    if (!activeBranchId && branchesQuery.data && branchesQuery.data.length > 0) {
      setActiveBranchId(branchesQuery.data[0].id);
    }
  }, [activeBranchId, branchesQuery.data, setActiveBranchId]);

  const canManage = user.role === "OWNER" || user.role === "MANAGER";
  const canViewKds =
    user.role === "KITCHEN" || user.role === "MANAGER" || user.role === "OWNER";
  const canViewPosFloor = user.role !== "KITCHEN";
  const canViewPrinters =
    user.role === "OWNER" || user.role === "MANAGER" || user.role === "CASHIER";
  const isMultiBranch = user.branch_id === null;

  // Sync browser path (/kds, /printers, /inventory, /pnl, /) cleanly
  useEffect(() => {
    const path = window.location.pathname;
    if (path === "/kds" && canViewKds) {
      setActiveScreen("kds");
    } else if (path === "/printers" && canViewPrinters) {
      setActiveScreen("printers");
    } else if (path === "/inventory" && canManage) {
      setActiveScreen("inventory");
    } else if (path === "/pnl" && canManage) {
      setActiveScreen("pnl");
    } else if (path === "/conflicts" && canManage) {
      setActiveScreen("conflicts");
    }
  }, [canManage, canViewKds, canViewPrinters, setActiveScreen]);

  const navigateScreen = (screen: AppScreen) => {
    setActiveScreen(screen);
    const targetPath = SCREEN_TO_PATH[screen] || "/";
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, "", targetPath);
    }
  };

  // Waiter ready notifications + Capacitor Haptics when READY or ticket bumped arrives
  useEffect(() => {
    if (user.role === "KITCHEN") return;
    const handler = (evt: Event) => {
      const msg = (
        evt as CustomEvent<{
          event?: string;
          data?: {
            order_number?: string;
            item_name?: string;
            quantity?: number;
            status?: string;
            station?: string;
            table_names?: string[];
          };
        }>
      ).detail;
      if (!msg?.event) return;

      let title: string | null = null;
      let detail = "";
      if (msg.event === "order_item.status_changed" && msg.data?.status === "READY") {
        const tables = msg.data.table_names?.join(" + ") || "Table";
        title = `Ready for ${tables}`;
        detail = `${msg.data.quantity || 1}x ${msg.data.item_name || "Item"} (${msg.data.order_number || ""})`;
      } else if (msg.event === "kds.ticket_bumped") {
        const tables = msg.data?.table_names?.join(" + ") || "Table";
        title = `Order Ready: ${tables}`;
        detail = `${msg.data?.order_number || ""} (${msg.data?.station || "KITCHEN"}) ready for pickup`;
      }

      if (title) {
        addWaiterAlert({ title, detail });
        playReadyPing();
        if (Capacitor.isNativePlatform()) {
          void Haptics.notification({ type: NotificationType.Success }).catch(() => {});
        }
      }
    };

    window.addEventListener("pos:ws-event", handler);
    return () => window.removeEventListener("pos:ws-event", handler);
  }, [user.role, addWaiterAlert]);

  return (
    <div className="min-h-[100dvh] bg-[#F6F6F3] text-[#141619] dark:bg-[#0E1114] dark:text-[#F1F3F5]">
      <header className="sticky top-0 z-30 border-b border-zinc-200 bg-white/95 backdrop-blur-sm dark:border-zinc-800 dark:bg-[#161A1E]/95">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-2 px-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#047857] text-white">
              <UtensilsCrossed className="h-4 w-4" />
            </div>
            <div className="hidden sm:block">
              <p className="text-sm font-bold leading-tight">{tenantName || "RestaurantOS"}</p>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {user.full_name} ({user.role})
              </p>
            </div>
          </div>

          <nav className="flex items-center gap-1">
            {canViewPosFloor && (
              <button
                type="button"
                onClick={() => navigateScreen("tables")}
                className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition sm:px-3 ${
                  activeScreen === "tables" || activeScreen === "order"
                    ? "bg-[#047857] text-white"
                    : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                }`}
              >
                <Grid2X2 className="h-4 w-4" />
                <span className="hidden md:inline">Floor Map</span>
              </button>
            )}

            {canViewKds && (
              <button
                type="button"
                onClick={() => navigateScreen("kds")}
                className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition sm:px-3 ${
                  activeScreen === "kds"
                    ? "bg-[#047857] text-white"
                    : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                }`}
              >
                <ChefHat className="h-4 w-4" />
                <span className="hidden md:inline">KDS</span>
              </button>
            )}

            {canViewPosFloor && (
              <button
                type="button"
                onClick={() => navigateScreen("shifts")}
                className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition sm:px-3 ${
                  activeScreen === "shifts"
                    ? "bg-[#047857] text-white"
                    : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                }`}
              >
                <Calculator className="h-4 w-4" />
                <span className="hidden md:inline">Shifts</span>
              </button>
            )}

            {canViewPrinters && (
              <button
                type="button"
                onClick={() => navigateScreen("printers")}
                className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition sm:px-3 ${
                  activeScreen === "printers"
                    ? "bg-[#047857] text-white"
                    : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                }`}
              >
                <Printer className="h-4 w-4" />
                <span className="hidden md:inline">Printers</span>
              </button>
            )}

            {canManage && (
              <>
                <button
                  type="button"
                  onClick={() => navigateScreen("inventory")}
                  className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition sm:px-3 ${
                    activeScreen === "inventory"
                      ? "bg-[#047857] text-white"
                      : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  }`}
                >
                  <Boxes className="h-4 w-4" />
                  <span className="hidden md:inline">Inventory</span>
                </button>

                <button
                  type="button"
                  onClick={() => navigateScreen("pnl")}
                  className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition sm:px-3 ${
                    activeScreen === "pnl"
                      ? "bg-[#047857] text-white"
                      : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  }`}
                >
                  <BarChart3 className="h-4 w-4" />
                  <span className="hidden md:inline">P&amp;L</span>
                </button>

                <button
                  type="button"
                  onClick={() => navigateScreen("conflicts")}
                  className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition sm:px-3 ${
                    activeScreen === "conflicts"
                      ? "bg-[#047857] text-white"
                      : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  }`}
                >
                  <ShieldAlert className="h-4 w-4" />
                  <span className="hidden md:inline">Sync</span>
                  {openConflictCount > 0 && (
                    <span className="rounded-full bg-rose-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                      {openConflictCount}
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => navigateScreen("admin")}
                  className={`flex min-h-[38px] items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition sm:px-3 ${
                    activeScreen === "admin"
                      ? "bg-[#047857] text-white"
                      : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  }`}
                >
                  <Settings className="h-4 w-4" />
                  <span className="hidden md:inline">Admin</span>
                </button>
              </>
            )}
          </nav>

          <div className="flex items-center gap-2">
            {branchesQuery.data && branchesQuery.data.length > 0 && (
              <select
                aria-label="Active branch"
                disabled={!isMultiBranch}
                value={activeBranchId ?? ""}
                onChange={(e) => setActiveBranchId(e.target.value)}
                className="min-h-[36px] max-w-[145px] rounded-lg border border-zinc-300 bg-white px-2 text-xs font-semibold disabled:opacity-80 dark:border-zinc-700 dark:bg-zinc-900"
              >
                {branchesQuery.data.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}

            <SyncStatusBanner
              onOpenQueue={() => setShowSyncDrawer(true)}
              onOpenConflicts={() => navigateScreen("conflicts")}
            />

            <button
              type="button"
              onClick={() => {
                setSwitchPin("");
                setSwitchError(null);
                setShowSwitchPinModal(true);
              }}
              title={`WebSocket: ${wsStatus} | Switch operator PIN`}
              className="hidden h-9 items-center gap-1 rounded-lg border border-zinc-200 px-2.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 sm:flex dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              <KeyRound className="h-3.5 w-3.5 text-[#047857]" />
              <span>PIN</span>
            </button>

            <button
              type="button"
              onClick={() => setDarkMode(!darkMode)}
              aria-label="Toggle theme"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-200 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <button
              type="button"
              onClick={logout}
              aria-label="Sign out"
              className="flex h-9 items-center gap-1 rounded-lg border border-zinc-200 px-2.5 text-xs font-semibold text-zinc-700 hover:bg-rose-50 hover:text-rose-700 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-rose-950/40"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-5">
        {activeScreen === "tables" && canViewPosFloor && <TableMapScreen />}
        {activeScreen === "order" && canViewPosFloor && <OrderEntryScreen />}
        {activeScreen === "shifts" && canViewPosFloor && <ShiftSummaryScreen />}
        {activeScreen === "inventory" && canManage && <InventoryWorkspacePage />}
        {activeScreen === "pnl" && canManage && <ExpensesAndPnlPage />}
        {activeScreen === "conflicts" && canManage && <ConflictResolutionPage />}
        {activeScreen === "kds" && canViewKds && <KdsBoardPage />}
        {activeScreen === "printers" && canViewPrinters && <PrinterSettingsPage />}
        {activeScreen === "admin" && canManage && <OwnerAdminScreen />}
      </main>

      <SyncQueueDrawer open={showSyncDrawer} onClose={() => setShowSyncDrawer(false)} />

      {showSwitchPinModal && activeBranchId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-zinc-200 bg-white p-5 shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E]">
            <div className="flex items-center justify-between border-b border-zinc-200 pb-3 dark:border-zinc-800">
              <h3 className="text-base font-bold">Quick Switch Operator (4-Digit PIN)</h3>
              <button type="button" onClick={() => setShowSwitchPinModal(false)}>
                <X className="h-4 w-4 text-zinc-400" />
              </button>
            </div>
            <form
              className="mt-4 space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!/^\d{4}$/.test(switchPin)) {
                  setSwitchError("Enter 4-digit numeric PIN");
                  return;
                }
                setSwitchingPin(true);
                setSwitchError(null);
                try {
                  if (typeof navigator !== "undefined" && navigator.onLine === false) {
                    throw new Error("Offline");
                  }
                  const resp = await authApi.loginPin({
                    pin: switchPin,
                    branch_id: activeBranchId,
                  });
                  await cacheBranchAuthSnapshot(activeBranchId, resp);
                  useSyncStore.getState().setOfflineOperator(false, null);
                  setAuth(resp);
                  setShowSwitchPinModal(false);
                } catch (err) {
                  if (isOfflineOutageError(err)) {
                    try {
                      await attemptOfflinePinSwitch(activeBranchId, switchPin);
                      setShowSwitchPinModal(false);
                      return;
                    } catch (offErr) {
                      setSwitchError(
                        offErr instanceof Error ? offErr.message : "Offline PIN mismatch",
                      );
                      return;
                    }
                  }
                  setSwitchError(err instanceof ApiError ? err.message : "PIN switch failed");
                } finally {
                  setSwitchingPin(false);
                }
              }}
            >
              {switchError && (
                <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:bg-rose-950/60 dark:text-rose-200">
                  {switchError}
                </p>
              )}
              <input
                type="password"
                inputMode="numeric"
                maxLength={4}
                value={switchPin}
                onChange={(e) => setSwitchPin(e.target.value.replace(/\D/g, ""))}
                placeholder="Enter 4-digit PIN (e.g. 1111 or 2222)"
                className="font-mono-num w-full rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-center text-lg tracking-widest dark:border-zinc-700 dark:bg-zinc-900"
              />
              <button
                type="submit"
                disabled={switchingPin || switchPin.length !== 4}
                className="w-full rounded-xl bg-[#047857] py-2.5 text-xs font-bold text-white disabled:opacity-50"
              >
                {switchingPin ? "Switching..." : "Switch Operator"}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Non-blocking Waiter Ready Alerts + Print Retry Toasts */}
      {(waiterAlerts.length > 0 || printAlerts.length > 0) && (
        <div className="fixed bottom-4 right-4 z-50 flex w-full max-w-sm flex-col gap-2 px-4 sm:px-0">
          {waiterAlerts.map((alert) => (
            <div
              key={alert.id}
              className="flex items-start justify-between gap-3 rounded-xl border-2 border-[#047857] bg-white p-3.5 shadow-xl dark:bg-[#161A1E]"
            >
              <div className="flex items-start gap-2.5">
                <BellRing className="mt-0.5 h-5 w-5 text-[#047857]" />
                <div>
                  <p className="text-sm font-bold text-emerald-900 dark:text-emerald-200">
                    {alert.title}
                  </p>
                  <p className="text-xs text-zinc-600 dark:text-zinc-400">{alert.detail}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => dismissWaiterAlert(alert.id)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ))}

          {printAlerts.map((alert) => (
            <div
              key={alert.id}
              className="flex items-start justify-between gap-2 rounded-xl border border-amber-400 bg-amber-50 p-3 text-xs text-amber-950 shadow-lg dark:border-amber-600 dark:bg-amber-950/90 dark:text-amber-100"
            >
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <div>
                  <p className="font-bold">
                    {alert.jobType} Print Failed ({alert.printerName})
                  </p>
                  <p className="mt-0.5 opacity-85">{alert.message}</p>
                  {alert.retryPayload && (
                    <button
                      type="button"
                      onClick={() => {
                        dismissPrintAlert(alert.id);
                        void alert.retryPayload?.();
                      }}
                      className="mt-1.5 inline-flex items-center gap-1 rounded bg-amber-600 px-2.5 py-1 text-[11px] font-bold text-white"
                    >
                      <RefreshCw className="h-3 w-3" />
                      Retry Print
                    </button>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => dismissPrintAlert(alert.id)}
                className="rounded p-1 opacity-70 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
