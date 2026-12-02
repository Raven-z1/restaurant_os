import { create } from "zustand";
import { persist } from "zustand/middleware";

export type ConnectionMode = "cloud" | "hub";

interface SyncUiState {
  deviceId: string;
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  failedCount: number;
  openConflictCount: number;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  connectionMode: ConnectionMode;
  cloudBaseUrl: string;
  hubUrl: string;
  isOfflineOperator: boolean;
  offlineNotice: string | null;

  setOnline: (online: boolean) => void;
  setSyncing: (syncing: boolean) => void;
  setQueueCounts: (pending: number, failed: number) => void;
  setOpenConflictCount: (count: number) => void;
  setLastSynced: (iso: string | null, err?: string | null) => void;
  setConnectionConfig: (mode: ConnectionMode, hubUrl: string, cloudUrl?: string) => void;
  setOfflineOperator: (offlineOp: boolean, notice?: string | null) => void;
}

function getOrCreateDeviceId(): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `pos-dev-${random}`;
}

export const useSyncStore = create<SyncUiState>()(
  persist(
    (set) => ({
      deviceId: getOrCreateDeviceId(),
      isOnline:
        typeof navigator !== "undefined" && navigator.onLine !== undefined
          ? navigator.onLine
          : true,
      isSyncing: false,
      pendingCount: 0,
      failedCount: 0,
      openConflictCount: 0,
      lastSyncedAt: null,
      lastSyncError: null,
      connectionMode: "cloud",
      cloudBaseUrl: import.meta.env.VITE_API_BASE_URL ?? "",
      hubUrl: "http://192.168.1.50:8080",
      isOfflineOperator: false,
      offlineNotice: null,

      setOnline: (isOnline) => set({ isOnline }),
      setSyncing: (isSyncing) => set({ isSyncing }),
      setQueueCounts: (pendingCount, failedCount) => set({ pendingCount, failedCount }),
      setOpenConflictCount: (openConflictCount) => set({ openConflictCount }),
      setLastSynced: (lastSyncedAt, lastSyncError = null) =>
        set({ lastSyncedAt, lastSyncError }),
      setConnectionConfig: (connectionMode, hubUrl, cloudUrl) =>
        set((state) => ({
          connectionMode,
          hubUrl: hubUrl.trim().replace(/\/+$/, ""),
          cloudBaseUrl:
            cloudUrl !== undefined
              ? cloudUrl.trim().replace(/\/+$/, "")
              : state.cloudBaseUrl,
        })),
      setOfflineOperator: (isOfflineOperator, offlineNotice = null) =>
        set({ isOfflineOperator, offlineNotice }),
    }),
    {
      name: "restaurantos-sync-storage",
      partialize: (state) => ({
        deviceId: state.deviceId,
        lastSyncedAt: state.lastSyncedAt,
        connectionMode: state.connectionMode,
        cloudBaseUrl: state.cloudBaseUrl,
        hubUrl: state.hubUrl,
      }),
    },
  ),
);
