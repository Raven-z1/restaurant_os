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

  const [hubName, setHubName] = useState("Main Hub");
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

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
      setError(err instanceof ApiError ? err.message : "Resolve failed");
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
      setError(err instanceof ApiError ? err.message : "Hub creation failed");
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
        `OK (${h.status})${h.cloud_connected !== undefined ? ` · Cloud ${String(h.cloud_connected)}` : ""}`,
      );
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : "Test failed");
    }
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="flex items-center justify-between rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-[#161A1E]">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-rose-600" />
          <h1 className="text-sm font-bold sm:text-base">Sync & Conflicts</h1>
        </div>

        <div className="flex gap-1 rounded-lg bg-zinc-100 p-1 text-xs font-semibold dark:bg-zinc-900">
          {(["OPEN", "ALL"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setStatusFilter(tab)}
              className={`rounded-md px-3 py-1 ${
                statusFilter === tab ? "bg-white shadow-xs dark:bg-zinc-800" : "text-zinc-500"
              }`}
            >
              {tab === "OPEN" ? "Open" : "All"}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-3">
        {conflictsQuery.isLoading ? (
          <p className="py-6 text-center text-xs text-zinc-500">Loading...</p>
        ) : (conflictsQuery.data?.length ?? 0) === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-300 bg-white py-8 text-center text-xs text-zinc-500 dark:border-zinc-800 dark:bg-[#161A1E]">
            No conflicts
          </div>
        ) : (
          conflictsQuery.data!.map((c) => {
            const isOpen = c.status === "OPEN";
            return (
              <div
                key={c.id}
                className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-[#161A1E]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
                    <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-bold text-rose-800 dark:bg-rose-950 dark:text-rose-200">
                      {c.conflict_code}
                    </span>
                    <span className="truncate text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                      {c.entity_type} · {c.device_id}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                    <span>{formatYangonDateTime(c.created_at)}</span>
                    <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono font-semibold dark:bg-zinc-800">
                      {c.status}
                    </span>
                  </div>
                </div>

                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="min-w-0 rounded-lg border border-amber-200 bg-amber-50/40 p-2.5 dark:border-amber-900/50 dark:bg-amber-950/20">
                    <p className="text-[11px] font-bold text-amber-900 dark:text-amber-200">
                      Local
                    </p>
                    <pre className="mt-1.5 max-h-36 overflow-auto text-[10px] text-zinc-800 dark:text-zinc-200">
                      {JSON.stringify(c.local_payload, null, 2)}
                    </pre>
                  </div>

                  <div className="min-w-0 rounded-lg border border-emerald-200 bg-emerald-50/40 p-2.5 dark:border-emerald-900/50 dark:bg-emerald-950/20">
                    <p className="text-[11px] font-bold text-emerald-900 dark:text-emerald-200">
                      Server
                    </p>
                    <pre className="mt-1.5 max-h-36 overflow-auto text-[10px] text-zinc-800 dark:text-zinc-200">
                      {JSON.stringify(c.server_snapshot, null, 2)}
                    </pre>
                  </div>
                </div>

                {c.notes && (
                  <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">{c.notes}</p>
                )}

                {isOpen && (
                  <div className="mt-3 flex flex-col gap-2 border-t border-zinc-200 pt-2.5 sm:flex-row sm:items-center dark:border-zinc-800">
                    <input
                      value={notesMap[c.id] ?? ""}
                      onChange={(e) =>
                        setNotesMap((prev) => ({ ...prev, [c.id]: e.target.value }))
                      }
                      placeholder="Note..."
                      className="h-9 min-w-0 flex-1 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    />
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          resolveMutation.mutate({
                            conflictId: c.id,
                            resolution: "KEEP_SERVER",
                          })
                        }
                        className="h-9 rounded-lg bg-[#047857] px-3 text-xs font-bold text-white"
                      >
                        Server
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          resolveMutation.mutate({
                            conflictId: c.id,
                            resolution: "KEEP_LOCAL",
                          })
                        }
                        className="h-9 rounded-lg bg-amber-600 px-3 text-xs font-bold text-white"
                      >
                        Local
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          resolveMutation.mutate({
                            conflictId: c.id,
                            resolution: "DISMISS",
                          })
                        }
                        className="h-9 rounded-lg border border-zinc-300 px-3 text-xs font-semibold dark:border-zinc-700"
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

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="min-w-0 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
            <KeyRound className="h-4 w-4 text-[#047857]" />
            <h2 className="text-sm font-bold">LAN Hubs</h2>
          </div>

          <form
            className="mt-3 flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              if (hubName.trim().length >= 2) registerHubMutation.mutate();
            }}
          >
            <input
              required
              value={hubName}
              onChange={(e) => setHubName(e.target.value)}
              placeholder="Hub name"
              className="h-9 min-w-0 flex-1 rounded-lg border border-zinc-300 px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
            />
            <button
              type="submit"
              disabled={registerHubMutation.isPending}
              className="inline-flex h-9 items-center justify-center gap-1 rounded-lg bg-[#047857] px-3 text-xs font-bold text-white"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Hub
            </button>
          </form>

          {issuedToken && (
            <div className="mt-3 rounded-lg border border-emerald-300 bg-emerald-50 p-2.5 text-xs dark:border-emerald-900 dark:bg-emerald-950/40">
              <p className="font-bold text-emerald-900 dark:text-emerald-200">
                Hub Token (copy once):
              </p>
              <div className="mt-1 flex items-center gap-1.5">
                <code className="min-w-0 flex-1 overflow-x-auto rounded bg-white px-2 py-1 font-mono text-[11px] dark:bg-zinc-900">
                  {issuedToken}
                </code>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(issuedToken);
                    setCopiedToken(true);
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-emerald-400 px-2 py-1 font-semibold"
                >
                  {copiedToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedToken ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          )}

          <div className="mt-3 space-y-2">
            {(hubsQuery.data ?? []).map((h) => (
              <div
                key={h.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
              >
                <div className="min-w-0">
                  <p className="truncate font-bold">
                    {h.hub_name}{" "}
                    <span
                      className={`ml-1 rounded px-1.5 py-0.5 text-[10px] ${
                        h.is_active
                          ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                          : "bg-zinc-200 text-zinc-600 dark:bg-zinc-800"
                      }`}
                    >
                      {h.is_active ? "ON" : "OFF"}
                    </span>
                  </p>
                  <p className="text-[11px] text-zinc-500">
                    {h.last_seen_at ? formatYangonDateTime(h.last_seen_at) : "Never"}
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

        <div className="min-w-0 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-2.5 dark:border-zinc-800">
            <Router className="h-4 w-4 text-sky-600" />
            <h2 className="text-sm font-bold">Endpoint</h2>
          </div>

          <div className="mt-3 space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setModeDraft("cloud")}
                className={`h-9 rounded-lg border px-3 text-xs font-bold ${
                  modeDraft === "cloud"
                    ? "border-[#047857] bg-[#047857]/10 text-[#047857] dark:text-emerald-300"
                    : "border-zinc-200 dark:border-zinc-700"
                }`}
              >
                Cloud
              </button>
              <button
                type="button"
                onClick={() => setModeDraft("hub")}
                className={`h-9 rounded-lg border px-3 text-xs font-bold ${
                  modeDraft === "hub"
                    ? "border-sky-600 bg-sky-50 text-sky-900 dark:bg-sky-950/50 dark:text-sky-200"
                    : "border-zinc-200 dark:border-zinc-700"
                }`}
              >
                LAN Hub
              </button>
            </div>

            {modeDraft === "hub" && (
              <input
                value={hubUrlDraft}
                onChange={(e) => setHubUrlDraft(e.target.value)}
                placeholder="http://192.168.1.50:8080"
                className="h-9 w-full rounded-lg border border-zinc-300 px-3 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
            )}

            {testResult && (
              <p className="rounded-lg bg-zinc-100 px-3 py-1.5 text-xs dark:bg-zinc-900">
                {testResult}
              </p>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handleTestHub()}
                className="h-9 flex-1 rounded-lg border border-zinc-300 text-xs font-semibold dark:border-zinc-700"
              >
                Test
              </button>
              <button
                type="button"
                onClick={() => {
                  applyConnectionMode(modeDraft, hubUrlDraft, cloudBaseUrl);
                  setTestResult("Saved");
                }}
                className="h-9 flex-1 rounded-lg bg-[#047857] text-xs font-bold text-white"
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
