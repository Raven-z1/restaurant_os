import { create } from "zustand";
import { persist } from "zustand/middleware";

import type {
  AuthUser,
  CartItem,
  MenuItem,
  ModifierOption,
  PrintJobType,
  Station,
  TokenResponse,
} from "../types/pos";

export type AppScreen =
  | "tables"
  | "order"
  | "shifts"
  | "inventory"
  | "pnl"
  | "conflicts"
  | "admin"
  | "kds"
  | "printers";

export interface PrintFailureAlert {
  id: string;
  jobId?: string;
  printerName: string;
  jobType: PrintJobType;
  message: string;
  retryPayload?: () => Promise<void>;
}

export interface WaiterReadyAlert {
  id: string;
  title: string;
  detail: string;
  createdAt: number;
}

interface PosState {
  token: string | null;
  user: AuthUser | null;
  tenantName: string | null;
  tenantSlug: string | null;
  currency: string;
  taxRateDefault: string;
  serviceChargeDefault: string;
  activeBranchId: string | null;
  activeScreen: AppScreen;
  activeSessionId: string | null;
  darkMode: boolean;
  apiBaseUrl: string;
  kdsStationFilter: "ALL" | Station;
  cart: CartItem[];
  printAlerts: PrintFailureAlert[];
  waiterAlerts: WaiterReadyAlert[];

  setAuth: (resp: TokenResponse) => void;
  setActiveBranchId: (branchId: string) => void;
  setActiveScreen: (screen: AppScreen) => void;
  openOrderScreen: (sessionId: string) => void;
  setDarkMode: (dark: boolean) => void;
  setApiBaseUrl: (url: string) => void;
  setKdsStationFilter: (station: "ALL" | Station) => void;
  addPrintAlert: (alert: Omit<PrintFailureAlert, "id">) => void;
  dismissPrintAlert: (id: string) => void;
  addWaiterAlert: (alert: Omit<WaiterReadyAlert, "id" | "createdAt">) => void;
  dismissWaiterAlert: (id: string) => void;
  addToCart: (
    menuItem: MenuItem,
    quantity: number,
    notes: string,
    modifiers: ModifierOption[],
  ) => void;
  updateCartQuantity: (cartId: string, delta: number) => void;
  removeFromCart: (cartId: string) => void;
  clearCart: () => void;
  logout: () => void;
}

export const usePosStore = create<PosState>()(
  persist(
    (set) => ({
      token: null,
      user: null,
      tenantName: null,
      tenantSlug: null,
      currency: "MMK",
      taxRateDefault: "5.00",
      serviceChargeDefault: "10.00",
      activeBranchId: null,
      activeScreen: "tables",
      activeSessionId: null,
      darkMode: false,
      apiBaseUrl: import.meta.env.VITE_API_BASE_URL ?? "",
      kdsStationFilter: "ALL",
      cart: [],
      printAlerts: [],
      waiterAlerts: [],

      setAuth: (resp) =>
        set((state) => ({
          token: resp.access_token,
          user: resp.user,
          tenantName: resp.tenant_name,
          tenantSlug: resp.tenant_slug,
          currency: resp.currency,
          taxRateDefault: resp.tax_rate_default,
          serviceChargeDefault: resp.service_charge_default,
          activeBranchId: resp.user.branch_id ?? state.activeBranchId,
          activeScreen: resp.user.role === "KITCHEN" ? "kds" : "tables",
          activeSessionId: null,
          cart: [],
        })),

      setActiveBranchId: (branchId) =>
        set({ activeBranchId: branchId, activeSessionId: null, cart: [] }),

      setActiveScreen: (screen) => set({ activeScreen: screen }),

      openOrderScreen: (sessionId) =>
        set({ activeSessionId: sessionId, activeScreen: "order" }),

      setDarkMode: (dark) => {
        if (typeof document !== "undefined") {
          document.documentElement.classList.toggle("dark", dark);
        }
        set({ darkMode: dark });
      },

      setApiBaseUrl: (url) => set({ apiBaseUrl: url.trim().replace(/\/+$/, "") }),

      setKdsStationFilter: (station) => set({ kdsStationFilter: station }),

      addPrintAlert: (alert) =>
        set((state) => ({
          printAlerts: [
            ...state.printAlerts.slice(-3),
            { ...alert, id: `p-alert-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` },
          ],
        })),

      dismissPrintAlert: (id) =>
        set((state) => ({
          printAlerts: state.printAlerts.filter((a) => a.id !== id),
        })),

      addWaiterAlert: (alert) =>
        set((state) => ({
          waiterAlerts: [
            {
              ...alert,
              id: `w-alert-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              createdAt: Date.now(),
            },
            ...state.waiterAlerts.slice(0, 3),
          ],
        })),

      dismissWaiterAlert: (id) =>
        set((state) => ({
          waiterAlerts: state.waiterAlerts.filter((a) => a.id !== id),
        })),

      addToCart: (menuItem, quantity, notes, modifiers) =>
        set((state) => {
          const modKey = modifiers
            .map((m) => m.id)
            .sort()
            .join(",");
          const normalizedNote = notes.trim();
          const existing = state.cart.find(
            (c) =>
              c.menuItem.id === menuItem.id &&
              c.notes.trim() === normalizedNote &&
              c.modifiers
                .map((m) => m.id)
                .sort()
                .join(",") === modKey,
          );
          if (existing) {
            return {
              cart: state.cart.map((c) =>
                c.cartId === existing.cartId
                  ? { ...c, quantity: c.quantity + quantity }
                  : c,
              ),
            };
          }
          return {
            cart: [
              ...state.cart,
              {
                cartId: `${menuItem.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                menuItem,
                quantity,
                notes: normalizedNote,
                modifiers,
              },
            ],
          };
        }),

      updateCartQuantity: (cartId, delta) =>
        set((state) => ({
          cart: state.cart
            .map((c) => (c.cartId === cartId ? { ...c, quantity: c.quantity + delta } : c))
            .filter((c) => c.quantity > 0),
        })),

      removeFromCart: (cartId) =>
        set((state) => ({
          cart: state.cart.filter((c) => c.cartId !== cartId),
        })),

      clearCart: () => set({ cart: [] }),

      logout: () =>
        set({
          token: null,
          user: null,
          tenantName: null,
          tenantSlug: null,
          activeBranchId: null,
          activeScreen: "tables",
          activeSessionId: null,
          cart: [],
        }),
    }),
    {
      name: "restaurantos-pos-store",
      partialize: (state) => ({
        token: state.token,
        user: state.user,
        tenantName: state.tenantName,
        tenantSlug: state.tenantSlug,
        currency: state.currency,
        taxRateDefault: state.taxRateDefault,
        serviceChargeDefault: state.serviceChargeDefault,
        activeBranchId: state.activeBranchId,
        darkMode: state.darkMode,
        apiBaseUrl: state.apiBaseUrl,
        kdsStationFilter: state.kdsStationFilter,
      }),
    },
  ),
);
