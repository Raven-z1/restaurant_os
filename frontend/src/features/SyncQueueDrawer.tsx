import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Cloud,
  CloudOff,
  RefreshCw,
  Router,
  Trash2,
  Wifi,
  X,
} from "lucide-react";

import { formatYangonDateTime } from "../lib/format";
import { applyConnectionMode, testEndpointHealth } from "../lib/offline/endpointManager";
import { getStorageAdapter } from "../lib/offline/sqliteAdapter";
import {
  getSyncEngine,
  triggerBranchSyncNow,
  type OutboxMutationItem,
} from "../lib/offline/syncEngine";
import { usePosStore } from "../store/usePosStore";
import { useSyncStore, type ConnectionMode } from "../store/useSyncStore";

interface SyncQueueDrawerProps {
  open: boolean;
  onClose: () => void;
}

export function SyncQueueDrawer({ open, onClose }: SyncQueueDrawerProps) {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const user = usePosStore((s) => s.user);
  const isOnline = useSyncStore((s) => s.isOnline);
  const isSyncing = useSyncStore((s) => s.isSyncing);
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt);
  const lastSyncError = useSyncStore((s) => s.lastSyncError);
  const connectionMode = useSyncStore((s) => s.connectionMode);
  const hubUrl = useSyncStore((s) => s.hubUrl);
  const cloudBaseUrl = useSyncStore((s) => s.cloudBaseUrl);

  const [items, setItems] = useState<OutboxMutationItem[]>([]);
  const [modeDraft, setModeDraft] = useState<ConnectionMode>(connectionMode);
  const [hubUrlDraft, setHubUrlDraft] = useState(hubUrl);
  const [cloudUrlDraft, setCloudUrlDraft] = useState(cloudBaseUrl);
  const [healthMsg, setHealthMsg] = useState<string | null>(null);
  const [healthOk, setHealthOk] = useState<boolean | null>(null);
  const [testingHealth, setTestingHealth] = useState(false);

  const loadQueue = async () => {
    const storage = await getStorageAdapter();
    const rows = await storage.getPendingMutations(activeBranchId ?? undefined);
    setItems(rows);
  };

  useEffect(() => {
    if (!open) return;
    setModeDraft(connectionMode);
    setHubUrlDraft(hubUrl);
    setCloudUrlDraft(cloudBaseUrl);
    setHealthMsg(null);
    setHealthOk(null);
    void loadQueue();
  }, [open, activeBranchId, isSyncing, connectionMode, hubUrl, cloudBaseUrl]);

  if (!open) return null;

  const canConfigureMode = user?.role === "OWNER" || user?.role === "MANAGER";

  const handleSyncNow = async () => {
    await triggerBranchSyncNow();
    await loadQueue();
  };

  const handleRemoveItem = async (mutationId: string) => {
    const storage = await getStorageAdapter();
    await storage.removeMutation(mutationId);
    const eng = await getSyncEngine();
    await eng.refreshQueueCounts(activeBranchId ?? undefined);
    await loadQueue();
  };

  const handleTestHub = async () => {
    setTestingHealth(true);
    setHealthMsg(null);
    setHealthOk(null);
    try {
      const target = modeDraft === "hub" ? hubUrlDraft : cloudUrlDraft || window.location.origin;
      const health = await testEndpointHealth(target);
      setHealthOk(true);
      const pendingInfo =
        health.pending_upstream_count !== undefined
          ? ` | Cloud link: ${health.cloud_connected ? "Connected" : "Offline"} (${health.pending_upstream_count} upstream queued)`
          : "";
      setHealthMsg(`Connected (${health.status})${pendingInfo}`);
    } catch (err) {
      setHealthOk(false);
      setHealthMsg(err instanceof Error ? err.message : "Health check failed");
    } finally {
      setTestingHealth(false);
    }
  };

  const handleSaveEndpoint = () => {
    applyConnectionMode(modeDraft, hubUrlDraft, cloudUrlDraft);
    setHealthOk(true);
    setHealthMsg(
      modeDraft === "hub"
        ? `Switched endpoint to Local LAN Hub (${hubUrlDraft})`
        : "Switched endpoint to Cloud Direct mode",
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50">
      <div className="flex h-full w-full max-w-lg flex-col border-l border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-4 dark:border-zinc-800">
          <div>
            <h2 className="text-base font-bold">Offline Outbox & Sync Connection</h2>
            <p className="text-xs text-zinc-500">
              Last Sync: {lastSyncedAt ? formatYangonDateTime(lastSyncedAt) : "Not synced yet"}
            </p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800">
            <X className="h-5 w-5 text-zinc-500" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {/* Status Summary + Sync Trigger */}
          <div className="flex items-center justify-between rounded-xl border border-zinc-200 bg-zinc-50 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/60">
            <div className="flex items-center gap-2.5">
              {isOnline ? (
                <Cloud className="h-5 w-5 text-[#047857]" />
              ) : (
                <CloudOff className="h-5 w-5 text-amber-600" />
              )}
              <div>
                <p className="text-xs font-bold">
                  {isOnline
                    ? connectionMode === "hub"
                      ? "Connected to Local LAN Hub"
                      : "Cloud Direct Online"
                    : "Offline Mode Active"}
                </p>
                <p className="text-[11px] text-zinc-500">
                  {items.length} mutation(s) waiting in local FIFO queue
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleSyncNow()}
              disabled={isSyncing}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-[#047857] px-3 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isSyncing ? "animate-spin" : ""}`} />
              {isSyncing ? "Syncing..." : "Sync Now"}
            </button>
          </div>

          {lastSyncError && (
            <div className="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
              {lastSyncError}
            </div>
          )}

          {/* Outbox Mutations List */}
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-500">
              Local Outbox Queue ({items.length})
            </h3>
            {items.length === 0 ? (
              <p className="mt-2 rounded-xl border border-dashed border-zinc-200 py-8 text-center text-xs text-zinc-500 dark:border-zinc-800">
                All local POS changes are synced with the server.
              </p>
            ) : (
              <div className="mt-2 space-y-2">
                {items.map((item) => (
                  <div
                    key={item.mutation_id}
                    className="rounded-xl border border-zinc-200 p-3 text-xs dark:border-zinc-800"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-bold">
                        {item.entity_type} : {item.action}
                      </span>
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            item.status === "FAILED"
                              ? "bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-200"
                              : item.status === "SYNCING"
                                ? "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200"
                                : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                          }`}
                        >
                          {item.status}
                        </span>
                        <button
                          type="button"
                          title="Discard queued item"
                          onClick={() => void handleRemoveItem(item.mutation_id)}
                          className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      {formatYangonDateTime(item.device_created_at)} | Client UUID:{" "}
                      <span className="font-mono">{item.client_uuid.slice(0, 8)}</span> |
                      Attempts: {item.attempts}
                    </p>
                    {item.last_error && (
                      <p className="mt-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                        {item.last_error}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Connection Mode Switcher */}
          {canConfigureMode && (
            <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <Router className="h-4 w-4 text-[#047857]" />
                <h3 className="text-xs font-bold uppercase tracking-wide text-zinc-600 dark:text-zinc-300">
                  Terminal Connection Mode
                </h3>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setModeDraft("cloud")}
                  className={`rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                    modeDraft === "cloud"
                      ? "border-[#047857] bg-[#047857]/10 text-[#047857] dark:text-emerald-300"
                      : "border-zinc-200 dark:border-zinc-700"
                  }`}
                >
                  Cloud Direct (Auto Queue)
                </button>
                <button
                  type="button"
                  onClick={() => setModeDraft("hub")}
                  className={`rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                    modeDraft === "hub"
                      ? "border-sky-600 bg-sky-50 text-sky-900 dark:bg-sky-950/40 dark:text-sky-200"
                      : "border-zinc-200 dark:border-zinc-700"
                  }`}
                >
                  Local LAN Sync Hub
                </button>
              </div>

              {modeDraft === "hub" ? (
                <div>
                  <label className="text-[11px] font-semibold text-zinc-500">
                    Local Hub LAN URL
                  </label>
                  <input
                    value={hubUrlDraft}
                    onChange={(e) => setHubUrlDraft(e.target.value)}
                    placeholder="http://192.168.1.50:8080"
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              ) : (
                <div>
                  <label className="text-[11px] font-semibold text-zinc-500">
                    Cloud API Base URL (blank for default origin proxy)
                  </label>
                  <input
                    value={cloudUrlDraft}
                    onChange={(e) => setCloudUrlDraft(e.target.value)}
                    placeholder="https://pos.example.mm"
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </div>
              )}

              {healthMsg && (
                <div
                  className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs ${
                    healthOk
                      ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
                      : "bg-rose-50 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
                  }`}
                >
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>{healthMsg}</span>
                </div>
              )}

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void handleTestHub()}
                  disabled={testingHealth}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-zinc-300 px-3 py-2 text-xs font-semibold hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  <Wifi className="h-3.5 w-3.5" />
                  {testingHealth ? "Testing..." : "Test Hub Connection"}
                </button>
                <button
                  type="button"
                  onClick={handleSaveEndpoint}
                  className="flex-1 rounded-lg bg-[#047857] px-3 py-2 text-xs font-bold text-white hover:bg-emerald-800"
                >
                  Save Mode
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
