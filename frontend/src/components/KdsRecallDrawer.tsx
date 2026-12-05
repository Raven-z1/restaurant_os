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
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3.5 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-[#047857]" />
            <h2 className="text-sm font-bold">Recall (24h)</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-2.5 overflow-y-auto p-3.5">
          {isLoading ? (
            <div className="space-y-2.5">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-20 animate-pulse rounded-xl bg-zinc-100 dark:bg-zinc-800" />
              ))}
            </div>
          ) : tickets.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-300 p-6 text-center text-xs text-zinc-500 dark:border-zinc-700">
              No bumped tickets
            </div>
          ) : (
            tickets.map((t) => (
              <div
                key={t.order_id}
                className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-xs font-bold sm:text-sm">
                      {t.table_names.join(" + ")} · {t.order_number}
                    </p>
                    <p className="text-[11px] text-zinc-500">
                      {t.waiter_name} · {formatYangonTime(t.created_at)}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={isRecalling}
                    onClick={() => onRecall(t.order_id)}
                    className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[#047857] px-2.5 text-xs font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Recall
                  </button>
                </div>

                <ul className="mt-2 space-y-1 border-t border-zinc-100 pt-2 text-xs dark:border-zinc-800">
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
