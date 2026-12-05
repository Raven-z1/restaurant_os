import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ChefHat,
  History,
  Volume2,
  VolumeX,
} from "lucide-react";

import { ApiError, kdsApi } from "../lib/api";
import {
  playNewTicketChime,
  playVoidAlertBeep,
  unlockKdsAudio,
} from "../lib/kdsSound";
import { usePosStore } from "../store/usePosStore";
import type { KdsOrderItem, OrderItemStatus, Station } from "../types/pos";
import { KdsRecallDrawer } from "./KdsRecallDrawer";
import { KdsTicketCard } from "./KdsTicketCard";

export function KdsBoardPage() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const stationFilter = usePosStore((s) => s.kdsStationFilter);
  const setStationFilter = usePosStore((s) => s.setKdsStationFilter);
  const queryClient = useQueryClient();

  const [audioReady, setAudioReady] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [recallOpen, setRecallOpen] = useState(false);
  const [flashingOrderIds, setFlashingOrderIds] = useState<Record<string, number>>({});
  const [voidBanner, setVoidBanner] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const apiStation: Station | undefined =
    stationFilter === "ALL" ? undefined : stationFilter;

  const ticketsQuery = useQuery({
    queryKey: ["kds-orders", activeBranchId, stationFilter],
    queryFn: () => kdsApi.listOrders(apiStation, false),
    enabled: Boolean(activeBranchId),
    refetchInterval: 30_000,
  });

  const historyQuery = useQuery({
    queryKey: ["kds-history", activeBranchId, stationFilter],
    queryFn: () => kdsApi.listOrders(apiStation, true),
    enabled: Boolean(activeBranchId) && recallOpen,
  });

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const handler = (evt: Event) => {
      const msg = (
        evt as CustomEvent<{
          event?: string;
          data?: {
            order_id?: string;
            order_number?: string;
            item_name?: string;
            station?: string;
            stations?: string[];
            void_reason?: string;
          };
        }>
      ).detail;
      if (!msg?.event) return;

      if (msg.event === "kds.ticket_created") {
        const stations = msg.data?.stations ?? [];
        const matchesStation =
          stationFilter === "ALL" || stations.includes(stationFilter);
        if (matchesStation && soundEnabled) {
          playNewTicketChime();
        }
      } else if (msg.event === "kds.item_voided") {
        const itemStation = msg.data?.station;
        const matchesStation =
          stationFilter === "ALL" || !itemStation || itemStation === stationFilter;
        if (matchesStation) {
          if (soundEnabled) {
            playVoidAlertBeep();
          }
          if (msg.data?.order_id) {
            const oid = msg.data.order_id;
            setFlashingOrderIds((prev) => ({ ...prev, [oid]: Date.now() }));
            window.setTimeout(() => {
              setFlashingOrderIds((prev) => {
                const copy = { ...prev };
                delete copy[oid];
                return copy;
              });
            }, 6000);
          }
          setVoidBanner(
            `VOID: ${msg.data?.item_name || "Item"} (${msg.data?.order_number || ""}) · ${
              msg.data?.void_reason || "Cancelled"
            }`,
          );
        }
      }
    };

    window.addEventListener("pos:ws-event", handler);
    return () => window.removeEventListener("pos:ws-event", handler);
  }, [stationFilter, soundEnabled]);

  const itemStatusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: OrderItemStatus }) =>
      kdsApi.updateItemStatus(id, status),
    onSuccess: async () => {
      setErrorMsg(null);
      await queryClient.invalidateQueries({ queryKey: ["kds-orders"] });
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Update failed");
    },
  });

  const bumpMutation = useMutation({
    mutationFn: (orderId: string) => kdsApi.bumpOrder(orderId, apiStation),
    onSuccess: async () => {
      setErrorMsg(null);
      await queryClient.invalidateQueries({ queryKey: ["kds-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["kds-history"] });
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Bump failed");
    },
  });

  const recallMutation = useMutation({
    mutationFn: (orderId: string) => kdsApi.recallOrder(orderId, apiStation),
    onSuccess: async () => {
      setErrorMsg(null);
      await queryClient.invalidateQueries({ queryKey: ["kds-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["kds-history"] });
    },
    onError: (err) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Recall failed");
    },
  });

  const handleAdvanceItem = (item: KdsOrderItem) => {
    const next: OrderItemStatus | null =
      item.status === "PENDING"
        ? "PREPARING"
        : item.status === "PREPARING"
          ? "READY"
          : null;
    if (!next) return;
    itemStatusMutation.mutate({ id: item.id, status: next });
  };

  if (!activeBranchId) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-6 text-center text-sm font-semibold dark:border-zinc-800 dark:bg-[#161A1E]">
        Select branch
      </div>
    );
  }

  const tickets = ticketsQuery.data ?? [];

  return (
    <div className="space-y-3 sm:space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
          {(["ALL", "KITCHEN", "BAR"] as const).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setStationFilter(st)}
              className={`h-9 shrink-0 rounded-lg px-3 text-xs font-bold transition active:scale-[0.98] ${
                stationFilter === st
                  ? "bg-[#047857] text-white"
                  : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200"
              }`}
            >
              {st}
            </button>
          ))}
          <span className="font-mono-num shrink-0 px-1.5 text-xs font-bold text-zinc-500">
            {tickets.length}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={async () => {
              await unlockKdsAudio();
              if (!audioReady) {
                setAudioReady(true);
                setSoundEnabled(true);
                playNewTicketChime();
              } else {
                setSoundEnabled((v) => !v);
              }
            }}
            className={`flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold ${
              !audioReady
                ? "border-[#047857] bg-emerald-50 text-emerald-900 dark:border-emerald-600 dark:bg-emerald-950/40 dark:text-emerald-200"
                : "border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            }`}
          >
            {soundEnabled ? (
              <>
                <Volume2 className="h-4 w-4 text-[#047857]" />
                <span>{audioReady ? "Sound" : "Tap Chime"}</span>
              </>
            ) : (
              <>
                <VolumeX className="h-4 w-4 text-zinc-400" />
                <span>Muted</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => setRecallOpen(true)}
            className="flex h-9 items-center gap-1.5 rounded-lg border border-zinc-300 px-2.5 text-xs font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            <History className="h-4 w-4" />
            Recall
          </button>
        </div>
      </div>

      {voidBanner && (
        <div className="flex items-center justify-between gap-2 rounded-xl border-2 border-rose-500 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-900 dark:bg-rose-950/60 dark:text-rose-100">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
            <span>{voidBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setVoidBanner(null)}
            className="rounded px-2 py-1 hover:bg-rose-200/50"
          >
            OK
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2 text-xs font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {errorMsg}
        </div>
      )}

      {ticketsQuery.isLoading ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div
              key={i}
              className="h-52 animate-pulse rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#161A1E]"
            />
          ))}
        </div>
      ) : tickets.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-300 bg-white p-10 text-center dark:border-zinc-700 dark:bg-[#161A1E]">
          <ChefHat className="mx-auto mb-2 h-8 w-8 text-zinc-400" />
          <p className="text-sm font-bold">No active tickets</p>
        </div>
      ) : (
        <div className="grid items-start gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {tickets.map((ticket) => (
            <KdsTicketCard
              key={ticket.order_id}
              ticket={ticket}
              nowMs={nowMs}
              isVoidFlashing={Boolean(flashingOrderIds[ticket.order_id])}
              onAdvanceItem={handleAdvanceItem}
              onBumpOrder={(orderId) => bumpMutation.mutate(orderId)}
              isBumping={bumpMutation.isPending && bumpMutation.variables === ticket.order_id}
            />
          ))}
        </div>
      )}

      <KdsRecallDrawer
        open={recallOpen}
        tickets={historyQuery.data ?? []}
        isLoading={historyQuery.isLoading}
        isRecalling={recallMutation.isPending}
        onClose={() => setRecallOpen(false)}
        onRecall={(orderId) => recallMutation.mutate(orderId)}
      />
    </div>
  );
}
