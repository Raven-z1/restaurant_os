import { AlertTriangle, Check, CheckCheck, Clock, Flame } from "lucide-react";

import { formatYangonTime } from "../lib/format";
import type { KdsOrderItem, KdsTicket, OrderItemStatus } from "../types/pos";

interface KdsTicketCardProps {
  ticket: KdsTicket;
  nowMs: number;
  isVoidFlashing: boolean;
  onAdvanceItem: (item: KdsOrderItem) => void;
  onBumpOrder: (orderId: string) => void;
  isBumping: boolean;
}

function getNextKdsStatus(current: OrderItemStatus): OrderItemStatus | null {
  if (current === "PENDING") return "PREPARING";
  if (current === "PREPARING") return "READY";
  return null;
}

function formatElapsedMmSs(createdAtIso: string, nowMs: number): {
  label: string;
  minutes: number;
} {
  const createdMs = new Date(createdAtIso).getTime();
  const diffSec = Math.max(0, Math.floor((nowMs - createdMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return {
    label: `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`,
    minutes: mins,
  };
}

export function KdsTicketCard({
  ticket,
  nowMs,
  isVoidFlashing,
  onAdvanceItem,
  onBumpOrder,
  isBumping,
}: KdsTicketCardProps) {
  const { label: elapsedLabel, minutes } = formatElapsedMmSs(ticket.created_at, nowMs);

  const slaTone = isVoidFlashing
    ? {
        border: "border-rose-600 ring-4 ring-rose-500/50 animate-pulse",
        header: "bg-rose-600 text-white",
      }
    : minutes >= 20
      ? {
          border: "border-rose-500 dark:border-rose-600",
          header: "bg-rose-600 text-white animate-pulse",
        }
      : minutes >= 10
        ? {
            border: "border-amber-400 dark:border-amber-600",
            header: "bg-amber-500 text-zinc-950",
          }
        : {
            border: "border-emerald-400 dark:border-emerald-700",
            header: "bg-[#047857] text-white",
          };

  const activeItems = ticket.items.filter(
    (i) => i.status !== "VOIDED" && i.status !== "SERVED",
  );
  const allReady =
    activeItems.length > 0 && activeItems.every((i) => i.status === "READY");

  return (
    <article
      className={`flex flex-col overflow-hidden rounded-xl border-2 bg-white shadow-sm transition dark:bg-[#161A1E] ${slaTone.border}`}
    >
      {/* Ticket Header */}
      <div className={`flex items-center justify-between gap-2 px-4 py-3 ${slaTone.header}`}>
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-lg font-bold tracking-tight">
              {ticket.table_names.join(" + ")}
            </h3>
            <span className="font-mono-num rounded bg-black/20 px-2 py-0.5 text-xs font-bold">
              {ticket.order_number}
            </span>
          </div>
          <p className="mt-0.5 text-xs opacity-90">
            {ticket.waiter_name} at {formatYangonTime(ticket.created_at)}
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-lg bg-black/20 px-2.5 py-1.5 font-mono-num text-sm font-bold">
          <Clock className="h-4 w-4" />
          <span>{elapsedLabel}</span>
        </div>
      </div>

      {isVoidFlashing && (
        <div className="flex items-center gap-2 bg-rose-100 px-3.5 py-2 text-xs font-bold text-rose-900 dark:bg-rose-950/70 dark:text-rose-100">
          <AlertTriangle className="h-4 w-4 text-rose-600" />
          <span>ITEM VOIDED - CHECK TICKET</span>
        </div>
      )}

      {/* Items List */}
      <div className="flex-1 divide-y divide-zinc-200 px-3.5 py-2 dark:divide-zinc-800">
        {ticket.items.map((item) => {
          const isVoided = item.status === "VOIDED";
          const next = getNextKdsStatus(item.status);
          return (
            <button
              key={item.id}
              type="button"
              disabled={isVoided || !next}
              onClick={() => onAdvanceItem(item)}
              className={`flex w-full items-start justify-between gap-3 py-3 text-left transition ${
                isVoided
                  ? "cursor-default bg-rose-50/70 px-2 rounded-lg my-1 dark:bg-rose-950/30"
                  : next
                    ? "hover:bg-zinc-50 active:scale-[0.99] dark:hover:bg-zinc-900/50"
                    : "cursor-default"
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span
                    className={`font-mono-num text-base font-bold ${
                      isVoided ? "text-rose-600 line-through" : "text-[#047857]"
                    }`}
                  >
                    {item.quantity}x
                  </span>
                  <span
                    className={`text-sm font-bold leading-snug ${
                      isVoided ? "text-rose-700 line-through dark:text-rose-300" : ""
                    }`}
                  >
                    {item.item_name_snapshot}
                  </span>
                </div>

                {item.modifiers.length > 0 && (
                  <p className="mt-0.5 pl-7 text-xs font-medium text-zinc-600 dark:text-zinc-400">
                    + {item.modifiers.map((m) => m.modifier_name_snapshot).join(", ")}
                  </p>
                )}

                {item.notes && (
                  <p className="mt-1 ml-7 inline-block rounded border border-amber-400 bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-950 dark:border-amber-600/60 dark:bg-amber-950/40 dark:text-amber-100">
                    Note: {item.notes}
                  </p>
                )}

                {isVoided && (
                  <p className="mt-1 pl-7 text-xs font-bold text-rose-700 dark:text-rose-300">
                    VOIDED: {item.void_reason || "Cancelled"}
                  </p>
                )}
              </div>

              <div className="flex flex-col items-end gap-1">
                <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-bold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                  {item.station}
                </span>
                <span
                  className={`flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                    item.status === "READY"
                      ? "bg-emerald-600 text-white"
                      : item.status === "PREPARING"
                        ? "bg-sky-600 text-white"
                        : item.status === "VOIDED"
                          ? "bg-rose-600 text-white"
                          : "bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100"
                  }`}
                >
                  {item.status === "PREPARING" && <Flame className="h-3 w-3" />}
                  {item.status === "READY" && <Check className="h-3 w-3" />}
                  {item.status}
                </span>
              </div>
            </button>
          );
        })}
      </div>

      {/* Bump Action */}
      <div className="border-t border-zinc-200 p-3 dark:border-zinc-800">
        <button
          type="button"
          disabled={isBumping || activeItems.length === 0}
          onClick={() => onBumpOrder(ticket.order_id)}
          className={`flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg text-xs font-bold uppercase tracking-wide transition active:scale-[0.98] disabled:opacity-40 ${
            allReady
              ? "bg-[#047857] text-white hover:bg-[#065F46]"
              : "bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-900"
          }`}
        >
          <CheckCheck className="h-4 w-4" />
          {isBumping ? "Bumping..." : "BUMP ALL READY"}
        </button>
      </div>
    </article>
  );
}
