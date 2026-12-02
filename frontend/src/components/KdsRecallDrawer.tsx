import { History, RotateCcw, X } from "lucide-react";

import { formatYangonTime } from "../lib/format";
import type { KdsTicket } from "../types/pos";

interface KdsRecallDrawerProps {
  open: boolean;
  tickets: KdsTicket[];
  isLoading: boolean;
  isRecalling: boolean;
  onClose: () => void;
  onRecall: (orderId: string) => void;
}

export function KdsRecallDrawer({
  open,
  tickets,
  isLoading,
  isRecalling,
  onClose,
  onRecall,
}: KdsRecallDrawerProps) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-md flex-col border-l border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-4 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <History className="h-5 w-5 text-[#047857]" />
            <div>
              <h2 className="text-base font-bold">Bumped Ticket History</h2>
              <p className="text-xs text-zinc-500">Recall a bumped ticket back to the live KDS</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {isLoading ? (
            <div className="space-y-3">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-24 animate-pulse rounded-xl bg-zinc-100 dark:bg-zinc-800" />
              ))}
            </div>
          ) : tickets.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-300 p-8 text-center text-sm text-zinc-500 dark:border-zinc-700">
              No bumped tickets in the last 24 hours.
            </div>
          ) : (
            tickets.map((t) => (
              <div
                key={t.order_id}
                className="rounded-xl border border-zinc-200 p-3.5 dark:border-zinc-800"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold">
                      {t.table_names.join(" + ")} - {t.order_number}
                    </p>
                    <p className="text-xs text-zinc-500">
                      {t.waiter_name} at {formatYangonTime(t.created_at)}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={isRecalling}
                    onClick={() => onRecall(t.order_id)}
                    className="flex min-h-[36px] items-center gap-1.5 rounded-lg bg-[#047857] px-3 text-xs font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Recall
                  </button>
                </div>

                <ul className="mt-2.5 space-y-1 border-t border-zinc-100 pt-2 text-xs dark:border-zinc-800">
                  {t.items.map((item) => (
                    <li
                      key={item.id}
                      className={item.status === "VOIDED" ? "line-through opacity-50" : ""}
                    >
                      <strong className="font-mono-num">{item.quantity}x</strong>{" "}
                      {item.item_name_snapshot}
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
