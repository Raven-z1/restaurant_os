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
  Menu,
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

interface NavItem {
  id: AppScreen;
  label: string;
  icon: typeof Grid2X2;
  badge?: number;
}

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
  const [showMobileMenu, setShowMobileMenu] = useState(false);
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
    setShowMobileMenu(false);
    const targetPath = SCREEN_TO_PATH[screen] || "/";
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, "", targetPath);
    }
  };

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
        title = `Ready: ${tables}`;
        detail = `${msg.data.quantity || 1}x ${msg.data.item_name || "Item"}`;
      } else if (msg.event === "kds.ticket_bumped") {
        const tables = msg.data?.table_names?.join(" + ") || "Table";
        title = `Ready: ${tables}`;
        detail = `${msg.data?.order_number || ""} (${msg.data?.station || "KITCHEN"})`;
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

  const navItems: NavItem[] = [];
  if (canViewPosFloor) navItems.push({ id: "tables", label: "Tables", icon: Grid2X2 });
  if (canViewKds) navItems.push({ id: "kds", label: "KDS", icon: ChefHat });
  if (canViewPosFloor) navItems.push({ id: "shifts", label: "Shifts", icon: Calculator });
  if (canViewPrinters) navItems.push({ id: "printers", label: "Print", icon: Printer });
  if (canManage) {
    navItems.push({ id: "inventory", label: "Stock", icon: Boxes });
    navItems.push({ id: "pnl", label: "P&L", icon: BarChart3 });
    navItems.push({ id: "conflicts", label: "Sync", icon: ShieldAlert, badge: openConflictCount });
    navItems.push({ id: "admin", label: "Admin", icon: Settings });
  }

  const isNavActive = (id: AppScreen) =>
    id === "tables" ? activeScreen === "tables" || activeScreen === "order" : activeScreen === id;

  // Mobile bottom bar shows up to 4 primary items; overflow items move into More sheet
  const hasOverflowNav = navItems.length > 4;
  const mobilePrimaryItems = hasOverflowNav ? navItems.slice(0, 4) : navItems;
  const mobileOverflowItems = hasOverflowNav ? navItems.slice(4) : [];
  const overflowIsActive = mobileOverflowItems.some((item) => isNavActive(item.id));

  return (
    <div className="min-h-[100dvh] overflow-x-clip bg-[#F6F6F3] text-[#141619] dark:bg-[#0E1114] dark:text-[#F1F3F5]">
      <header className="sticky top-0 z-30 border-b border-zinc-200 bg-white/95 backdrop-blur-sm dark:border-zinc-800 dark:bg-[#161A1E]/95">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-2 px-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#047857] text-white">
              <UtensilsCrossed className="h-4 w-4" />
            </div>
            <div className="hidden min-w-0 sm:block">
              <p className="truncate text-sm font-bold leading-tight">{tenantName || "RestaurantOS"}</p>
              <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                {user.full_name} · {user.role}
              </p>
            </div>
          </div>

          {/* Desktop Navigation */}
          <nav className="no-scrollbar hidden min-w-0 flex-1 items-center justify-center gap-1 overflow-x-auto md:flex">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = isNavActive(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateScreen(item.id)}
                  className={`flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition ${
                    active
                      ? "bg-[#047857] text-white"
                      : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  <span>{item.label}</span>
                  {item.badge !== undefined && item.badge > 0 && (
                    <span className="font-mono-num rounded-full bg-rose-600 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Compact Action Controls */}
          <div className="flex min-w-0 shrink-0 items-center gap-1.5">
            {branchesQuery.data && branchesQuery.data.length > 0 && (
              <select
                aria-label="Branch"
                disabled={!isMultiBranch}
                value={activeBranchId ?? ""}
                onChange={(e) => setActiveBranchId(e.target.value)}
                className="h-8 max-w-[116px] min-w-0 truncate rounded-lg border border-zinc-300 bg-white px-2 text-xs font-semibold disabled:opacity-80 sm:max-w-[140px] dark:border-zinc-700 dark:bg-zinc-900"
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
              aria-label="Switch PIN"
              title={`WS: ${wsStatus} | Switch PIN`}
              className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg border border-zinc-200 px-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              <KeyRound className="h-3.5 w-3.5 text-[#047857]" />
              <span className="hidden lg:inline">PIN</span>
            </button>

            <button
              type="button"
              onClick={() => setDarkMode(!darkMode)}
              aria-label="Theme"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-200 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <button
              type="button"
              onClick={logout}
              aria-label="Sign out"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-200 text-zinc-700 hover:bg-rose-50 hover:text-rose-700 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-rose-950/40"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-3 pt-3 pb-24 sm:px-4 sm:py-5 md:pb-8">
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

      {/* Mobile Bottom Tab Bar */}
      {navItems.length > 1 && (
        <nav
          aria-label="Mobile navigation"
          className="fixed inset-x-0 bottom-0 z-30 border-t border-zinc-200 bg-white/95 backdrop-blur-sm pb-[env(safe-area-inset-bottom)] md:hidden dark:border-zinc-800 dark:bg-[#161A1E]/95"
        >
          <div className="flex h-14 items-stretch justify-around px-1">
            {mobilePrimaryItems.map((item) => {
              const Icon = item.icon;
              const active = isNavActive(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateScreen(item.id)}
                  className={`relative flex flex-1 flex-col items-center justify-center gap-0.5 text-[10px] font-semibold transition ${
                    active ? "text-[#047857] dark:text-emerald-400" : "text-zinc-500 dark:text-zinc-400"
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  <span>{item.label}</span>
                  {item.badge !== undefined && item.badge > 0 && (
                    <span className="font-mono-num absolute top-1.5 right-3 rounded-full bg-rose-600 px-1 text-[9px] font-bold text-white">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}

            {hasOverflowNav && (
              <button
                type="button"
                onClick={() => setShowMobileMenu(true)}
                className={`relative flex flex-1 flex-col items-center justify-center gap-0.5 text-[10px] font-semibold transition ${
                  overflowIsActive ? "text-[#047857] dark:text-emerald-400" : "text-zinc-500 dark:text-zinc-400"
                }`}
              >
                <Menu className="h-4 w-4" />
                <span>More</span>
                {openConflictCount > 0 && mobileOverflowItems.some((i) => i.id === "conflicts") && (
                  <span className="font-mono-num absolute top-1.5 right-3 rounded-full bg-rose-600 px-1 text-[9px] font-bold text-white">
                    {openConflictCount}
                  </span>
                )}
              </button>
            )}
          </div>
        </nav>
      )}

      {/* Mobile Overflow Navigation Sheet */}
      {showMobileMenu && hasOverflowNav && (
        <div
          className="fixed inset-0 z-50 flex items-end bg-black/50 md:hidden"
          onClick={() => setShowMobileMenu(false)}
        >
          <div
            className="w-full rounded-t-2xl border-t border-zinc-200 bg-white p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] dark:border-zinc-800 dark:bg-[#161A1E]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <p className="text-xs font-bold uppercase tracking-wide text-zinc-500">Menu</p>
              <button type="button" onClick={() => setShowMobileMenu(false)} className="p-1">
                <X className="h-4 w-4 text-zinc-400" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {mobileOverflowItems.map((item) => {
                const Icon = item.icon;
                const active = isNavActive(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigateScreen(item.id)}
                    className={`flex min-h-[44px] items-center justify-between rounded-xl border px-3 text-xs font-semibold ${
                      active
                        ? "border-[#047857] bg-[#047857] text-white"
                        : "border-zinc-200 bg-zinc-50 text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <Icon className="h-4 w-4" />
                      {item.label}
                    </span>
                    {item.badge !== undefined && item.badge > 0 && (
                      <span className="font-mono-num rounded-full bg-rose-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <SyncQueueDrawer open={showSyncDrawer} onClose={() => setShowSyncDrawer(false)} />

      {showSwitchPinModal && activeBranchId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-xs rounded-2xl border border-zinc-200 bg-white p-4 shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E]">
            <div className="flex items-center justify-between border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
              <h3 className="text-sm font-bold">Switch PIN</h3>
              <button type="button" onClick={() => setShowSwitchPinModal(false)}>
                <X className="h-4 w-4 text-zinc-400" />
              </button>
            </div>
            <form
              className="mt-3 space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!/^\d{4}$/.test(switchPin)) {
                  setSwitchError("4-digit PIN required");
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
                        offErr instanceof Error ? offErr.message : "PIN mismatch",
                      );
                      return;
                    }
                  }
                  setSwitchError(err instanceof ApiError ? err.message : "Switch failed");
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
                placeholder="4-digit PIN"
                className="font-mono-num w-full rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-center text-lg tracking-widest dark:border-zinc-700 dark:bg-zinc-900"
              />
              <button
                type="submit"
                disabled={switchingPin || switchPin.length !== 4}
                className="w-full rounded-xl bg-[#047857] py-2.5 text-xs font-bold text-white disabled:opacity-50"
              >
                {switchingPin ? "Switching..." : "Switch"}
              </button>
            </form>
          </div>
        </div>
      )}

      {(waiterAlerts.length > 0 || printAlerts.length > 0) && (
        <div className="fixed right-3 bottom-16 left-3 z-50 flex flex-col gap-2 sm:left-auto sm:w-full sm:max-w-sm md:bottom-4">
          {waiterAlerts.map((alert) => (
            <div
              key={alert.id}
              className="flex items-start justify-between gap-2.5 rounded-xl border-2 border-[#047857] bg-white p-3 shadow-xl dark:bg-[#161A1E]"
            >
              <div className="flex items-start gap-2">
                <BellRing className="mt-0.5 h-4 w-4 shrink-0 text-[#047857]" />
                <div>
                  <p className="text-xs font-bold text-emerald-900 dark:text-emerald-200">
                    {alert.title}
                  </p>
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-400">{alert.detail}</p>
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
                    {alert.jobType} failed · {alert.printerName}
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
                      Retry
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
