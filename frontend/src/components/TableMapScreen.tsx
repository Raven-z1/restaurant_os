import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRightLeft,
  Clock,
  GitMerge,
  Plus,
  Users,
  X,
} from "lucide-react";

import { ApiError, sessionApi } from "../lib/api";
import { formatMMK, formatYangonTime } from "../lib/format";
import {
  fetchFloorZonesWithOfflineFallback,
  openSessionOfflineSafe,
} from "../lib/offline/optimisticPos";
import { usePosStore } from "../store/usePosStore";
import type { DiningTable, TableStatus } from "../types/pos";

type TableActionMode = "normal" | "transfer" | "merge";

const STATUS_CARD_STYLES: Record<TableStatus, string> = {
  AVAILABLE:
    "border-emerald-300 bg-emerald-50/70 text-emerald-950 hover:border-emerald-500 dark:border-emerald-700/60 dark:bg-emerald-950/30 dark:text-emerald-100",
  OCCUPIED:
    "border-rose-300 bg-rose-50/80 text-rose-950 hover:border-rose-500 dark:border-rose-700/60 dark:bg-rose-950/30 dark:text-rose-100",
  BILL_REQUESTED:
    "border-amber-300 bg-amber-50/90 text-amber-950 hover:border-amber-500 dark:border-amber-600/60 dark:bg-amber-950/30 dark:text-amber-100",
};

const STATUS_BADGE_STYLES: Record<TableStatus, string> = {
  AVAILABLE: "bg-emerald-600 text-white",
  OCCUPIED: "bg-rose-600 text-white",
  BILL_REQUESTED: "bg-amber-500 text-zinc-950",
};

const STATUS_LABELS: Record<TableStatus, string> = {
  AVAILABLE: "Free",
  OCCUPIED: "Busy",
  BILL_REQUESTED: "Bill",
};

export function TableMapScreen() {
  const user = usePosStore((s) => s.user);
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const openOrderScreen = usePosStore((s) => s.openOrderScreen);
  const queryClient = useQueryClient();

  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
  const [actionMode, setActionMode] = useState<TableActionMode>("normal");
  const [firstPickedTable, setFirstPickedTable] = useState<DiningTable | null>(null);
  const [openingTable, setOpeningTable] = useState<DiningTable | null>(null);
  const [guestCount, setGuestCount] = useState(2);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const zonesQuery = useQuery({
    queryKey: ["floor-zones", activeBranchId],
    queryFn: () => fetchFloorZonesWithOfflineFallback(activeBranchId!),
    enabled: Boolean(activeBranchId),
  });

  const openSessionMutation = useMutation({
    mutationFn: async ({ tableId, guests }: { tableId: string; guests: number }) => {
      const targetTable = (zonesQuery.data ?? [])
        .flatMap((z) => z.tables)
        .find((t) => t.id === tableId);
      if (!targetTable || !activeBranchId) {
        throw new Error("Table not found");
      }
      const res = await openSessionOfflineSafe({
        branchId: activeBranchId,
        table: targetTable,
        guestCount: guests,
        userId: user?.id ?? "",
      });
      return res.session;
    },
    onSuccess: (session) => {
      setOpeningTable(null);
      setFeedbackError(null);
      void queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
      openOrderScreen(session.id);
    },
    onError: (err) => {
      setFeedbackError(err instanceof ApiError ? err.message : "Open failed");
    },
  });

  const transferMutation = useMutation({
    mutationFn: ({ fromId, toId }: { fromId: string; toId: string }) =>
      sessionApi.transfer(fromId, toId),
    onSuccess: () => {
      setActionMode("normal");
      setFirstPickedTable(null);
      setFeedbackError(null);
      void queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    },
    onError: (err) => {
      setFeedbackError(err instanceof ApiError ? err.message : "Move failed");
      setFirstPickedTable(null);
    },
  });

  const mergeMutation = useMutation({
    mutationFn: ({ targetId, sourceId }: { targetId: string; sourceId: string }) =>
      sessionApi.merge(targetId, sourceId),
    onSuccess: () => {
      setActionMode("normal");
      setFirstPickedTable(null);
      setFeedbackError(null);
      void queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
    },
    onError: (err) => {
      setFeedbackError(err instanceof ApiError ? err.message : "Merge failed");
      setFirstPickedTable(null);
    },
  });

  if (!activeBranchId) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-6 text-center text-sm font-semibold dark:border-zinc-800 dark:bg-[#161A1E]">
        Select branch
      </div>
    );
  }

  const zones = zonesQuery.data ?? [];
  const activeZone = zones.find((z) => z.id === selectedZoneId) ?? zones[0] ?? null;
  const allTables = zones.flatMap((z) => z.tables);
  const availableCount = allTables.filter((t) => t.status === "AVAILABLE").length;
  const occupiedCount = allTables.filter((t) => t.status === "OCCUPIED").length;
  const billCount = allTables.filter((t) => t.status === "BILL_REQUESTED").length;

  const handleTableClick = (table: DiningTable) => {
    setFeedbackError(null);

    if (actionMode === "transfer") {
      if (!firstPickedTable) {
        if (!table.active_session_id) {
          setFeedbackError("Tap occupied table first");
          return;
        }
        setFirstPickedTable(table);
        return;
      }
      if (firstPickedTable.id === table.id) {
        setFirstPickedTable(null);
        return;
      }
      if (table.status !== "AVAILABLE" || table.active_session_id) {
        setFeedbackError("Target must be free");
        return;
      }
      transferMutation.mutate({ fromId: firstPickedTable.id, toId: table.id });
      return;
    }

    if (actionMode === "merge") {
      if (!firstPickedTable) {
        if (!table.active_session_id) {
          setFeedbackError("Tap target table first");
          return;
        }
        setFirstPickedTable(table);
        return;
      }
      if (firstPickedTable.id === table.id) {
        setFirstPickedTable(null);
        return;
      }
      mergeMutation.mutate({ targetId: firstPickedTable.id, sourceId: table.id });
      return;
    }

    if (table.active_session_id) {
      openOrderScreen(table.active_session_id);
    } else {
      setGuestCount(Math.min(4, table.capacity));
      setOpeningTable(table);
    }
  };

  return (
    <div className="space-y-3 sm:space-y-4">
      <div className="flex flex-col gap-2.5 rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-[#161A1E] lg:flex-row lg:items-center lg:justify-between">
        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
          {zones.map((zone) => {
            const isActive = activeZone?.id === zone.id;
            return (
              <button
                key={zone.id}
                type="button"
                onClick={() => setSelectedZoneId(zone.id)}
                className={`h-9 shrink-0 rounded-lg px-3 text-xs font-semibold whitespace-nowrap transition active:scale-[0.98] ${
                  isActive
                    ? "bg-[#047857] text-white"
                    : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200"
                }`}
              >
                {zone.name} ({zone.tables.length})
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-bold">
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200">
              {availableCount} Free
            </span>
            <span className="rounded-full bg-rose-100 px-2 py-0.5 text-rose-900 dark:bg-rose-900/40 dark:text-rose-200">
              {occupiedCount} Busy
            </span>
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
              {billCount} Bill
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setActionMode((m) => (m === "transfer" ? "normal" : "transfer"));
                setFirstPickedTable(null);
                setFeedbackError(null);
              }}
              className={`flex h-9 items-center gap-1 rounded-lg border px-2.5 text-xs font-semibold transition active:scale-[0.98] ${
                actionMode === "transfer"
                  ? "border-zinc-900 bg-zinc-900 text-white dark:border-white dark:bg-white dark:text-zinc-900"
                  : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
              }`}
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
              Move
            </button>

            <button
              type="button"
              onClick={() => {
                setActionMode((m) => (m === "merge" ? "normal" : "merge"));
                setFirstPickedTable(null);
                setFeedbackError(null);
              }}
              className={`flex h-9 items-center gap-1 rounded-lg border px-2.5 text-xs font-semibold transition active:scale-[0.98] ${
                actionMode === "merge"
                  ? "border-zinc-900 bg-zinc-900 text-white dark:border-white dark:bg-white dark:text-zinc-900"
                  : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
              }`}
            >
              <GitMerge className="h-3.5 w-3.5" />
              Merge
            </button>
          </div>
        </div>
      </div>

      {actionMode !== "normal" && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-zinc-300 bg-white px-3.5 py-2.5 text-xs font-semibold dark:border-zinc-700 dark:bg-[#161A1E]">
          <span>
            {actionMode === "transfer"
              ? firstPickedTable
                ? `Move ${firstPickedTable.name}: tap free table`
                : "Move: tap busy table"
              : firstPickedTable
                ? `Merge into ${firstPickedTable.name}: tap table`
                : "Merge: tap primary table"}
          </span>
          <button
            type="button"
            onClick={() => {
              setActionMode("normal");
              setFirstPickedTable(null);
            }}
            className="rounded-md px-2 py-1 text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            Cancel
          </button>
        </div>
      )}

      {feedbackError && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {feedbackError}
        </div>
      )}

      {zonesQuery.isLoading ? (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div
              key={i}
              className="h-28 animate-pulse rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#161A1E]"
            />
          ))}
        </div>
      ) : !activeZone || activeZone.tables.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-300 bg-white p-8 text-center text-sm font-semibold text-zinc-500 dark:border-zinc-700 dark:bg-[#161A1E]">
          No tables in zone
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
          {activeZone.tables.map((table) => {
            const isSelectedSource = firstPickedTable?.id === table.id;
            return (
              <button
                key={table.id}
                type="button"
                onClick={() => handleTableClick(table)}
                className={`flex min-h-[112px] flex-col justify-between rounded-xl border-2 p-3 text-left transition active:scale-[0.98] sm:min-h-[132px] sm:p-4 ${
                  STATUS_CARD_STYLES[table.status]
                } ${isSelectedSource ? "ring-4 ring-[#047857]/40" : ""}`}
              >
                <div className="flex items-start justify-between gap-1.5">
                  <div className="min-w-0">
                    <p className="truncate text-base font-bold tracking-tight sm:text-lg">
                      {table.name}
                    </p>
                    <p className="mt-0.5 flex items-center gap-1 text-[11px] opacity-75">
                      <Users className="h-3 w-3 shrink-0" />
                      {table.session_summary
                        ? `${table.session_summary.guest_count}/${table.capacity}`
                        : `${table.capacity}p`}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                      STATUS_BADGE_STYLES[table.status]
                    }`}
                  >
                    {STATUS_LABELS[table.status]}
                  </span>
                </div>

                {table.session_summary ? (
                  <div className="mt-3 flex items-end justify-between gap-1 border-t border-black/10 pt-2 dark:border-white/10">
                    <span className="flex items-center gap-1 text-[11px] opacity-80">
                      <Clock className="h-3 w-3 shrink-0" />
                      {formatYangonTime(table.session_summary.opened_at)}
                    </span>
                    <span className="font-mono-num text-xs font-bold sm:text-sm">
                      {formatMMK(table.session_summary.running_total)}
                    </span>
                  </div>
                ) : (
                  <div className="mt-3 flex items-center justify-between border-t border-black/10 pt-2 text-[11px] font-semibold opacity-75 dark:border-white/10">
                    <span>Open</span>
                    <Plus className="h-3.5 w-3.5" />
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {openingTable && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 backdrop-blur-xs sm:items-center sm:p-4">
          <div className="w-full max-w-sm rounded-t-2xl border border-zinc-200 bg-white p-4 shadow-xl dark:border-zinc-800 dark:bg-[#161A1E] sm:rounded-2xl sm:p-5">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold">Open {openingTable.name}</h2>
                <p className="text-xs text-zinc-500">{openingTable.capacity} seats</p>
              </div>
              <button
                type="button"
                onClick={() => setOpeningTable(null)}
                className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mb-4">
              <label className="mb-1.5 block text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                Guests
              </label>
              <div className="grid grid-cols-4 gap-2">
                {[1, 2, 3, 4, 5, 6, 8, 10].map((num) => (
                  <button
                    key={num}
                    type="button"
                    onClick={() => setGuestCount(num)}
                    className={`font-mono-num h-10 rounded-lg border text-sm font-semibold transition ${
                      guestCount === num
                        ? "border-[#047857] bg-[#047857] text-white"
                        : "border-zinc-300 bg-zinc-50 text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                    }`}
                  >
                    {num}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              disabled={openSessionMutation.isPending}
              onClick={() =>
                openSessionMutation.mutate({
                  tableId: openingTable.id,
                  guests: guestCount,
                })
              }
              className="h-11 w-full rounded-xl bg-[#047857] text-sm font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
            >
              {openSessionMutation.isPending ? "Opening..." : `Open (${guestCount}p)`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
