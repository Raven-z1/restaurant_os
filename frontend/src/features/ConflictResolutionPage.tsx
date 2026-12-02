import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Plus,
  Router,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";

import { ApiError, hubApi, syncApi } from "../lib/api";
import { formatYangonDateTime } from "../lib/format";
import { applyConnectionMode, testEndpointHealth } from "../lib/offline/endpointManager";
import { usePosStore } from "../store/usePosStore";
import { useSyncStore, type ConnectionMode } from "../store/useSyncStore";
import type { SyncConflictStatus } from "../types/pos";

export function ConflictResolutionPage() {
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const connectionMode = useSyncStore((s) => s.connectionMode);
  const hubUrl = useSyncStore((s) => s.hubUrl);
  const cloudBaseUrl = useSyncStore((s) => s.cloudBaseUrl);
  const queryClient = useQueryClient();

  const [statusFilter, setStatusFilter] = useState<"OPEN" | "ALL">("OPEN");
  const [notesMap, setNotesMap] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  // Hub registration state
  const [hubName, setHubName] = useState("Branch Main LAN Hub");
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  // Endpoint switcher state
  const [modeDraft, setModeDraft] = useState<ConnectionMode>(connectionMode);
  const [hubUrlDraft, setHubUrlDraft] = useState(hubUrl);
  const [testResult, setTestResult] = useState<string | null>(null);

  const conflictsQuery = useQuery({
    queryKey: ["sync-conflicts", activeBranchId, statusFilter],
    queryFn: () =>
      syncApi.listConflicts(statusFilter === "OPEN" ? ("OPEN" as SyncConflictStatus) : undefined),
    enabled: Boolean(activeBranchId),
  });

  const hubsQuery = useQuery({
    queryKey: ["branch-hubs", activeBranchId],
    queryFn: hubApi.list,
    enabled: Boolean(activeBranchId),
  });

  const resolveMutation = useMutation({
    mutationFn: ({
      conflictId,
      resolution,
    }: {
      conflictId: string;
      resolution: "KEEP_LOCAL" | "KEEP_SERVER" | "DISMISS";
    }) =>
      syncApi.resolveConflict(conflictId, {
        resolution,
        notes: notesMap[conflictId]?.trim() || null,
      }),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["sync-conflicts"] });
      const openRows = await syncApi.listConflicts("OPEN").catch(() => []);
      useSyncStore.getState().setOpenConflictCount(openRows.length);
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to resolve conflict");
    },
  });

  const registerHubMutation = useMutation({
    mutationFn: () => hubApi.register(hubName.trim()),
    onSuccess: async (res) => {
      setError(null);
      setIssuedToken(res.hub_token);
      setCopiedToken(false);
      await queryClient.invalidateQueries({ queryKey: ["branch-hubs"] });
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Failed to register hub");
    },
  });

  const revokeHubMutation = useMutation({
    mutationFn: (id: string) => hubApi.deactivate(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["branch-hubs"] });
    },
  });

  const handleTestHub = async () => {
    setTestResult(null);
    try {
      const h = await testEndpointHealth(
        modeDraft === "hub" ? hubUrlDraft : cloudBaseUrl || window.location.origin,
      );
      setTestResult(
        `OK (${h.status})${h.cloud_connected !== undefined ? ` | Cloud connected: ${String(h.cloud_connected)}` : ""}`,
      );
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : "Connection test failed");
    }
  };

  return (
    <div className="space-y-6">
      {error && (
        <div className="flex items-center justify-between rounded-xl border border-rose-300 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Conflicts Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="flex items-center gap-2.5">
          <ShieldAlert className="h-5 w-5 text-rose-600" />
          <div>
            <h1 className="text-lg font-bold">Offline Sync Conflicts & Hub Registry</h1>
            <p className="text-xs text-zinc-500">
              Review offline device mutations that collided with branch server state
            </p>
          </div>
        </div>

        <div className="flex gap-1.5 rounded-lg bg-zinc-100 p-1 text-xs font-semibold dark:bg-zinc-900">
          {(["OPEN", "ALL"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setStatusFilter(tab)}
              className={`rounded-md px-3 py-1.5 ${
                statusFilter === tab
                  ? "bg-white shadow-sm dark:bg-zinc-800"
                  : "text-zinc-500"
              }`}
            >
              {tab === "OPEN" ? "Open Conflicts" : "All History"}
            </button>
          ))}
        </div>
      </div>

      {/* Conflicts Cards */}
      <div className="space-y-4">
        {conflictsQuery.isLoading ? (
          <p className="py-8 text-center text-sm text-zinc-500">Loading sync conflicts...</p>
        ) : (conflictsQuery.data?.length ?? 0) === 0 ? (
          <div className="rounded-2xl border border-dashed border-zinc-300 bg-white py-10 text-center text-sm text-zinc-500 dark:border-zinc-800 dark:bg-[#161A1E]">
            No {statusFilter === "OPEN" ? "open " : ""}sync conflicts for this branch.
          </div>
        ) : (
          conflictsQuery.data!.map((c) => {
            const isOpen = c.status === "OPEN";
            return (
              <div
                key={c.id}
                className="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-[#161A1E]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 pb-3 dark:border-zinc-800">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 text-rose-600" />
                    <span className="rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-bold text-rose-800 dark:bg-rose-950 dark:text-rose-200">
                      {c.conflict_code}
                    </span>
                    <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                      {c.entity_type} | Device {c.device_id}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-zinc-500">
                    <span>{formatYangonDateTime(c.created_at)}</span>
                    <span className="rounded bg-zinc-100 px-2 py-0.5 font-mono text-[11px] font-semibold dark:bg-zinc-800">
                      {c.status}
                    </span>
                  </div>
                </div>

                {/* Side-by-side comparison */}
                <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-3 dark:border-amber-900/50 dark:bg-amber-950/20">
                    <p className="text-xs font-bold text-amber-900 dark:text-amber-200">
                      Offline Device Payload (Local)
                    </p>
                    <pre className="mt-2 max-h-44 overflow-auto text-[11px] text-zinc-800 dark:text-zinc-200">
                      {JSON.stringify(c.local_payload, null, 2)}
                    </pre>
                  </div>

                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-3 dark:border-emerald-900/50 dark:bg-emerald-950/20">
                    <p className="text-xs font-bold text-emerald-900 dark:text-emerald-200">
                      Cloud Server Snapshot (Authoritative)
                    </p>
                    <pre className="mt-2 max-h-44 overflow-auto text-[11px] text-zinc-800 dark:text-zinc-200">
                      {JSON.stringify(c.server_snapshot, null, 2)}
                    </pre>
                  </div>
                </div>

                {c.notes && (
                  <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
                    Note: {c.notes}
                  </p>
                )}

                {isOpen && (
                  <div className="mt-4 flex flex-col gap-2 border-t border-zinc-200 pt-3 sm:flex-row sm:items-center dark:border-zinc-800">
                    <input
                      value={notesMap[c.id] ?? ""}
                      onChange={(e) =>
                        setNotesMap((prev) => ({ ...prev, [c.id]: e.target.value }))
                      }
                      placeholder="Manager audit note (e.g. refunded duplicate KBZPay receipt)..."
                      className="flex-1 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          resolveMutation.mutate({
                            conflictId: c.id,
                            resolution: "KEEP_SERVER",
                          })
                        }
                        className="rounded-lg bg-[#047857] px-3 py-2 text-xs font-bold text-white hover:bg-emerald-800"
                      >
                        Keep Server
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          resolveMutation.mutate({
                            conflictId: c.id,
                            resolution: "KEEP_LOCAL",
                          })
                        }
                        className="rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white hover:bg-amber-700"
                      >
                        Acknowledge Local
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          resolveMutation.mutate({
                            conflictId: c.id,
                            resolution: "DISMISS",
                          })
                        }
                        className="rounded-lg border border-zinc-300 px-3 py-2 text-xs font-semibold dark:border-zinc-700"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Local LAN Hub Management & Connection Mode */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Hub Registration */}
        <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]">
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-3 dark:border-zinc-800">
            <KeyRound className="h-5 w-5 text-[#047857]" />
            <div>
              <h2 className="text-base font-bold">Local LAN Sync Hub Tokens</h2>
              <p className="text-xs text-zinc-500">
                Issue X-Hub-Token for on-premise branch sync appliances (local-hub/)
              </p>
            </div>
          </div>

          <form
            className="mt-4 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (hubName.trim().length >= 2) registerHubMutation.mutate();
            }}
          >
            <input
              required
              value={hubName}
              onChange={(e) => setHubName(e.target.value)}
              placeholder="Hub name (e.g. Yangon Floor Hub)"
              className="flex-1 rounded-lg border border-zinc-300 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <button
              type="submit"
              disabled={registerHubMutation.isPending}
              className="inline-flex items-center gap-1 rounded-lg bg-[#047857] px-3 py-2 text-xs font-bold text-white"
            >
              <Plus className="h-3.5 w-3.5" />
              Register Hub
            </button>
          </form>

          {issuedToken && (
            <div className="mt-3 rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs dark:border-emerald-900 dark:bg-emerald-950/40">
              <p className="font-bold text-emerald-900 dark:text-emerald-200">
                Copy Hub Token Now (shown once):
              </p>
              <div className="mt-1.5 flex items-center gap-2">
                <code className="flex-1 overflow-x-auto rounded bg-white px-2 py-1 font-mono text-[11px] dark:bg-zinc-900">
                  {issuedToken}
                </code>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(issuedToken);
                    setCopiedToken(true);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-emerald-400 px-2 py-1 font-semibold"
                >
                  {copiedToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedToken ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          )}

          <div className="mt-4 space-y-2">
            {(hubsQuery.data ?? []).map((h) => (
              <div
                key={h.id}
                className="flex items-center justify-between rounded-xl border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
              >
                <div>
                  <p className="font-bold">
                    {h.hub_name}{" "}
                    <span
                      className={`ml-1 rounded px-1.5 py-0.5 text-[10px] ${
                        h.is_active
                          ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                          : "bg-zinc-200 text-zinc-600 dark:bg-zinc-800"
                      }`}
                    >
                      {h.is_active ? "ACTIVE" : "REVOKED"}
                    </span>
                  </p>
                  <p className="text-[11px] text-zinc-500">
                    Last seen: {h.last_seen_at ? formatYangonDateTime(h.last_seen_at) : "Never"}
                  </p>
                </div>
                {h.is_active && (
                  <button
                    type="button"
                    onClick={() => revokeHubMutation.mutate(h.id)}
                    className="rounded p-1.5 text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Device Endpoint Mode Switcher */}
        <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-[#161A1E]">
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-3 dark:border-zinc-800">
            <Router className="h-5 w-5 text-sky-600" />
            <div>
              <h2 className="text-base font-bold">This Terminal Connection Mode</h2>
              <p className="text-xs text-zinc-500">
                Choose Cloud Direct or point this device to a local shop Wi-Fi Hub
              </p>
            </div>
          </div>

          <div className="mt-4 space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setModeDraft("cloud")}
                className={`rounded-xl border px-3 py-2.5 text-xs font-bold ${
                  modeDraft === "cloud"
                    ? "border-[#047857] bg-[#047857]/10 text-[#047857] dark:text-emerald-300"
                    : "border-zinc-200 dark:border-zinc-700"
                }`}
              >
                Cloud Direct
              </button>
              <button
                type="button"
                onClick={() => setModeDraft("hub")}
                className={`rounded-xl border px-3 py-2.5 text-xs font-bold ${
                  modeDraft === "hub"
                    ? "border-sky-600 bg-sky-50 text-sky-900 dark:bg-sky-950/50 dark:text-sky-200"
                    : "border-zinc-200 dark:border-zinc-700"
                }`}
              >
                Local LAN Hub
              </button>
            </div>

            {modeDraft === "hub" && (
              <div>
                <label className="text-xs font-semibold">Local LAN Hub URL</label>
                <input
                  value={hubUrlDraft}
                  onChange={(e) => setHubUrlDraft(e.target.value)}
                  placeholder="http://192.168.1.50:8080"
                  className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
              </div>
            )}

            {testResult && (
              <p className="rounded-lg bg-zinc-100 px-3 py-2 text-xs dark:bg-zinc-900">
                {testResult}
              </p>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handleTestHub()}
                className="flex-1 rounded-lg border border-zinc-300 py-2 text-xs font-semibold dark:border-zinc-700"
              >
                Test Hub Connection
              </button>
              <button
                type="button"
                onClick={() => {
                  applyConnectionMode(modeDraft, hubUrlDraft, cloudBaseUrl);
                  setTestResult("Saved endpoint mode cleanly.");
                }}
                className="flex-1 rounded-lg bg-[#047857] py-2 text-xs font-bold text-white"
              >
                Apply Endpoint Mode
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
