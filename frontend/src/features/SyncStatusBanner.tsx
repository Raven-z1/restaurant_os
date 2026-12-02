import { AlertTriangle, CheckCircle2, CloudOff, RefreshCw, Router } from "lucide-react";

import { usePosStore } from "../store/usePosStore";
import { useSyncStore } from "../store/useSyncStore";

interface SyncStatusBannerProps {
  onOpenQueue: () => void;
  onOpenConflicts: () => void;
}

export function SyncStatusBanner({
  onOpenQueue,
  onOpenConflicts,
}: SyncStatusBannerProps) {
  const user = usePosStore((s) => s.user);
  const isOnline = useSyncStore((s) => s.isOnline);
  const isSyncing = useSyncStore((s) => s.isSyncing);
  const pendingCount = useSyncStore((s) => s.pendingCount);
  const failedCount = useSyncStore((s) => s.failedCount);
  const openConflictCount = useSyncStore((s) => s.openConflictCount);
  const connectionMode = useSyncStore((s) => s.connectionMode);
  const isOfflineOperator = useSyncStore((s) => s.isOfflineOperator);

  const canManage = user?.role === "OWNER" || user?.role === "MANAGER";
  const totalQueued = pendingCount + failedCount;

  const badgeTone = !isOnline
    ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700/70 dark:bg-amber-950/50 dark:text-amber-200"
    : connectionMode === "hub"
      ? "border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-700/70 dark:bg-sky-950/50 dark:text-sky-200"
      : "border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200";

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={onOpenQueue}
        title="Inspect offline outbox queue & endpoint mode"
        className={`flex min-h-[36px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-bold transition hover:opacity-90 ${badgeTone}`}
      >
        {isSyncing ? (
          <RefreshCw className="h-3.5 w-3.5 animate-spin" />
        ) : !isOnline ? (
          <CloudOff className="h-3.5 w-3.5" />
        ) : connectionMode === "hub" ? (
          <Router className="h-3.5 w-3.5" />
        ) : (
          <CheckCircle2 className="h-3.5 w-3.5" />
        )}

        <span className="hidden sm:inline">
          {!isOnline
            ? "Offline"
            : connectionMode === "hub"
              ? "LAN Hub"
              : "Online"}
        </span>

        {totalQueued > 0 && (
          <span className="rounded-full bg-black/10 px-1.5 py-0.5 text-[10px] dark:bg-white/15">
            {totalQueued} queued
          </span>
        )}
        {isOfflineOperator && (
          <span className="hidden rounded-full bg-amber-200/80 px-1.5 py-0.5 text-[10px] text-amber-950 lg:inline">
            Offline PIN
          </span>
        )}
      </button>

      {canManage && openConflictCount > 0 && (
        <button
          type="button"
          onClick={onOpenConflicts}
          className="flex min-h-[36px] items-center gap-1 rounded-full border border-rose-300 bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white shadow-sm hover:bg-rose-700"
        >
          <AlertTriangle className="h-3.5 w-3.5" />
          <span>{openConflictCount} Conflict</span>
        </button>
      )}
    </div>
  );
}
