import type { QueryClient } from "@tanstack/react-query";
import { Capacitor } from "@capacitor/core";
import { Network } from "@capacitor/network";

import { ApiError, syncApi } from "../api";
import { usePosStore } from "../../store/usePosStore";
import { useSyncStore } from "../../store/useSyncStore";
import type {
  DiningTable,
  FloorZone,
  MenuItem,
  SessionDetail,
  SyncConflict,
  SyncPullResponse,
  SyncPushRequest,
  SyncPushResponse,
} from "../../types/pos";
import { cacheBranchStaffPins } from "./offlinePinAuth";
import { getStorageAdapter } from "./sqliteAdapter";
import type { OutboxMutationItem, StorageAdapter } from "./storageAdapter";

export const SYNC_BATCH_LIMIT = 25;
export const BACKOFF_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

export const CATALOG_KEYS = {
  categories: (branchId: string) => `categories:${branchId}`,
  menuItems: (branchId: string) => `menu_items:${branchId}`,
  floorZones: (branchId: string) => `floor_zones:${branchId}`,
  printers: (branchId: string) => `printers:${branchId}`,
  sessions: (branchId: string) => `sessions:${branchId}`,
  cursor: (branchId: string) => `last_sync_cursor:${branchId}`,
};

export interface SyncTransport {
  push: (payload: SyncPushRequest) => Promise<SyncPushResponse>;
  pull: (since?: string | null) => Promise<SyncPullResponse>;
  listOpenConflicts?: () => Promise<SyncConflict[]>;
}

export function getBackoffDelayMs(attempt: number): number {
  const idx = Math.min(Math.max(0, attempt - 1), BACKOFF_DELAYS_MS.length - 1);
  return BACKOFF_DELAYS_MS[idx];
}

export function isTransientSyncError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 0 || err.status >= 500 || err.status === 408 || err.status === 429;
  }
  return true;
}

/** Replace client UUID references in remaining outbox items once server IDs are known. */
export function rewriteMutationPayloadIds(
  payload: Record<string, unknown>,
  idMap: Record<string, string>,
): Record<string, unknown> {
  if (Object.keys(idMap).length === 0) return payload;
  const next: Record<string, unknown> = { ...payload };

  for (const field of ["session_id", "session_client_uuid", "bill_id", "bill_client_uuid", "order_item_id", "client_item_uuid"]) {
    const val = next[field];
    if (typeof val === "string" && idMap[val]) {
      if (field === "session_client_uuid") {
        next.session_id = idMap[val];
      } else if (field === "bill_client_uuid") {
        next.bill_id = idMap[val];
      } else if (field === "client_item_uuid") {
        next.order_item_id = idMap[val];
      } else {
        next[field] = idMap[val];
      }
    }
  }

  if (Array.isArray(next.selected_items)) {
    next.selected_items = next.selected_items.map((sel) => {
      if (sel && typeof sel === "object") {
        const entry = { ...(sel as Record<string, unknown>) };
        const oi = entry.order_item_id;
        if (typeof oi === "string" && idMap[oi]) {
          entry.order_item_id = idMap[oi];
        }
        return entry;
      }
      return sel;
    });
  }
  return next;
}

export function applyPullSnapshotToZones(
  existingZones: FloorZone[],
  delta: SyncPullResponse["delta"],
  fullSnapshot: boolean,
): FloorZone[] {
  const baseZones = delta.floor_zones.length > 0 ? delta.floor_zones : existingZones;
  const tableMap = new Map<string, DiningTable>();

  if (!fullSnapshot) {
    for (const z of existingZones) {
      for (const t of z.tables ?? []) {
        tableMap.set(t.id, t);
      }
    }
  }
  for (const t of delta.dining_tables) {
    tableMap.set(t.id, t);
  }

  return baseZones.map((zone) => {
    const tablesForZone = Array.from(tableMap.values())
      .filter((t) => t.floor_zone_id === zone.id)
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      ...zone,
      tables: tablesForZone,
    };
  });
}

export class OfflineSyncEngine {
  private storage: StorageAdapter;
  private transport: SyncTransport;
  private queryClient: QueryClient | null = null;
  private inflight: Promise<void> | null = null;
  private retryTimer: number | null = null;
  private backoffAttempt = 0;

  constructor(storage: StorageAdapter, transport: SyncTransport) {
    this.storage = storage;
    this.transport = transport;
  }

  attachQueryClient(qc: QueryClient): void {
    this.queryClient = qc;
  }

  async refreshQueueCounts(branchId?: string): Promise<{ pending: number; failed: number }> {
    const rows = await this.storage.getPendingMutations(branchId);
    const pending = rows.filter((r) => r.status !== "FAILED").length;
    const failed = rows.filter((r) => r.status === "FAILED").length;
    useSyncStore.getState().setQueueCounts(pending, failed);
    return { pending, failed };
  }

  async syncBranchNow(branchId: string, deviceId: string): Promise<void> {
    if (this.inflight) return this.inflight;

    this.inflight = this._runSync(branchId, deviceId).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async _runSync(branchId: string, deviceId: string): Promise<void> {
    const syncStore = useSyncStore.getState();
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      syncStore.setOnline(false);
      await this.refreshQueueCounts(branchId);
      return;
    }

    syncStore.setSyncing(true);
    try {
      let accumulatedIdMap: Record<string, string> = {};

      // 1. Drain FIFO Outbox in strict batches of max 25
      while (true) {
        const allQueued = await this.storage.getPendingMutations(branchId);
        const batchCandidates = allQueued
          .filter((item) => item.status !== "FAILED")
          .slice(0, SYNC_BATCH_LIMIT);

        if (batchCandidates.length === 0) {
          break;
        }

        const rewrittenBatch = batchCandidates.map((item) => ({
          ...item,
          payload: rewriteMutationPayloadIds(item.payload, accumulatedIdMap),
        }));

        for (const m of rewrittenBatch) {
          await this.storage.updateMutationStatus(m.mutation_id, "SYNCING");
        }

        const pushResp = await this.transport.push({
          device_id: deviceId,
          mutations: rewrittenBatch.map((m) => ({
            mutation_id: m.mutation_id,
            entity_type: m.entity_type,
            action: m.action,
            client_uuid: m.client_uuid,
            payload: m.payload,
            device_created_at: m.device_created_at,
            actor_user_id: m.actor_user_id ?? undefined,
          })),
        });

        accumulatedIdMap = { ...accumulatedIdMap, ...pushResp.id_map };

        for (const res of pushResp.results) {
          if (
            res.status === "APPLIED" ||
            res.status === "DUPLICATE" ||
            res.status === "MERGED" ||
            res.status === "APPLIED_WITH_NOTICE" ||
            res.status === "CONFLICT"
          ) {
            await this.storage.removeMutation(res.mutation_id);
          } else {
            const orig = rewrittenBatch.find((b) => b.mutation_id === res.mutation_id);
            await this.storage.updateMutationStatus(
              res.mutation_id,
              "FAILED",
              res.resolution_note ?? "Mutation failed validation",
              (orig?.attempts ?? 0) + 1,
            );
          }
        }

        // Propagate mapped server IDs to any remaining local mutations + active screen state
        if (Object.keys(pushResp.id_map).length > 0) {
          const remaining = await this.storage.getPendingMutations(branchId);
          for (const rem of remaining) {
            const patched = rewriteMutationPayloadIds(rem.payload, pushResp.id_map);
            await this.storage.updateMutation(rem.mutation_id, { payload: patched });
          }

          const activeSid = usePosStore.getState().activeSessionId;
          if (activeSid && pushResp.id_map[activeSid]) {
            usePosStore.setState({ activeSessionId: pushResp.id_map[activeSid] });
          }
        }
      }

      // 2. Delta Pull only after push drains cleanly
      const cursor = await this.storage.getMeta<string>(CATALOG_KEYS.cursor(branchId));
      const pullResp = await this.transport.pull(cursor);
      await this.persistPullDelta(branchId, pullResp);

      // 3. Refresh conflict count if Owner / Manager
      const userRole = usePosStore.getState().user?.role;
      if (
        this.transport.listOpenConflicts &&
        (userRole === "OWNER" || userRole === "MANAGER")
      ) {
        try {
          const conflicts = await this.transport.listOpenConflicts();
          useSyncStore.getState().setOpenConflictCount(conflicts.length);
        } catch {
          // Ignore optional conflict badge error
        }
      }

      this.backoffAttempt = 0;
      useSyncStore.getState().setOnline(true);
      useSyncStore.getState().setLastSynced(pullResp.server_time, null);

      if (this.queryClient) {
        await this.queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
        await this.queryClient.invalidateQueries({ queryKey: ["session"] });
        await this.queryClient.invalidateQueries({ queryKey: ["menu-categories"] });
        await this.queryClient.invalidateQueries({ queryKey: ["menu-items"] });
        await this.queryClient.invalidateQueries({ queryKey: ["printers"] });
        await this.queryClient.invalidateQueries({ queryKey: ["sync-conflicts"] });
      }
    } catch (err) {
      if (isTransientSyncError(err)) {
        const queued = await this.storage.getPendingMutations(branchId);
        for (const item of queued) {
          if (item.status === "SYNCING") {
            await this.storage.updateMutationStatus(
              item.mutation_id,
              "PENDING",
              err instanceof Error ? err.message : "Network unreachable",
              item.attempts + 1,
            );
          }
        }
        this.backoffAttempt += 1;
        const msg = err instanceof Error ? err.message : "Network unreachable";
        useSyncStore.getState().setLastSynced(useSyncStore.getState().lastSyncedAt, msg);
        if (err instanceof ApiError && err.status >= 500) {
          useSyncStore.getState().setOnline(true);
        } else {
          useSyncStore.getState().setOnline(false);
        }
        this.scheduleRetry(branchId, deviceId);
      } else {
        const msg = err instanceof ApiError ? err.message : "Sync failed";
        useSyncStore.getState().setLastSynced(useSyncStore.getState().lastSyncedAt, msg);
      }
    } finally {
      useSyncStore.getState().setSyncing(false);
      await this.refreshQueueCounts(branchId);
    }
  }

  private scheduleRetry(branchId: string, deviceId: string): void {
    if (typeof window === "undefined") return;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
    }
    const delay = getBackoffDelayMs(this.backoffAttempt);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.syncBranchNow(branchId, deviceId);
    }, delay);
  }

  async persistPullDelta(branchId: string, pullResp: SyncPullResponse): Promise<void> {
    const { delta, full_snapshot, server_time } = pullResp;

    if (full_snapshot || delta.categories.length > 0) {
      const existingCats =
        (await this.storage.getCatalog<SyncPullResponse["delta"]["categories"]>(
          CATALOG_KEYS.categories(branchId),
        )) ?? [];
      const catMap = new Map(existingCats.map((c) => [c.id, c]));
      if (full_snapshot) catMap.clear();
      for (const c of delta.categories) catMap.set(c.id, c);
      await this.storage.setCatalog(
        CATALOG_KEYS.categories(branchId),
        Array.from(catMap.values()).sort((a, b) => a.sort_order - b.sort_order),
      );
    }

    if (full_snapshot || delta.menu_items.length > 0) {
      const existingItems =
        (await this.storage.getCatalog<MenuItem[]>(CATALOG_KEYS.menuItems(branchId))) ?? [];
      const itemMap = new Map(existingItems.map((m) => [m.id, m]));
      if (full_snapshot) itemMap.clear();
      for (const m of delta.menu_items) itemMap.set(m.id, m);
      await this.storage.setCatalog(
        CATALOG_KEYS.menuItems(branchId),
        Array.from(itemMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
      );
    }

    if (full_snapshot || delta.printers.length > 0) {
      const existingPrinters =
        (await this.storage.getCatalog<SyncPullResponse["delta"]["printers"]>(
          CATALOG_KEYS.printers(branchId),
        )) ?? [];
      const pMap = new Map(existingPrinters.map((p) => [p.id, p]));
      if (full_snapshot) pMap.clear();
      for (const p of delta.printers) pMap.set(p.id, p);
      await this.storage.setCatalog(CATALOG_KEYS.printers(branchId), Array.from(pMap.values()));
    }

    const existingZones =
      (await this.storage.getCatalog<FloorZone[]>(CATALOG_KEYS.floorZones(branchId))) ?? [];
    const mergedZones = applyPullSnapshotToZones(existingZones, delta, full_snapshot);
    await this.storage.setCatalog(CATALOG_KEYS.floorZones(branchId), mergedZones);

    // Cache open sessions map by session ID
    const existingSessions =
      (await this.storage.getCatalog<Record<string, SessionDetail>>(
        CATALOG_KEYS.sessions(branchId),
      )) ?? {};
    const nextSessions: Record<string, SessionDetail> = full_snapshot
      ? {}
      : { ...existingSessions };
    for (const s of delta.open_sessions) {
      if (s.status === "OPEN") {
        nextSessions[s.id] = s;
      } else {
        delete nextSessions[s.id];
      }
    }
    await this.storage.setCatalog(CATALOG_KEYS.sessions(branchId), nextSessions);

    if (delta.active_staff_pins.length > 0) {
      await cacheBranchStaffPins(branchId, delta.active_staff_pins);
    }

    await this.storage.setMeta(CATALOG_KEYS.cursor(branchId), server_time);
  }
}

let singletonEngine: OfflineSyncEngine | null = null;
let listenersBound = false;

export async function getSyncEngine(): Promise<OfflineSyncEngine> {
  if (!singletonEngine) {
    const storage = await getStorageAdapter();
    singletonEngine = new OfflineSyncEngine(storage, {
      push: (payload) => syncApi.push(payload),
      pull: (since) => syncApi.pull(since),
      listOpenConflicts: () => syncApi.listConflicts("OPEN"),
    });
  }
  return singletonEngine;
}

export async function triggerBranchSyncNow(): Promise<void> {
  const { token, activeBranchId } = usePosStore.getState();
  const { deviceId } = useSyncStore.getState();
  if (!token || !activeBranchId) return;
  const engine = await getSyncEngine();
  await engine.syncBranchNow(activeBranchId, deviceId);
}

export function initOfflineSyncRuntime(queryClient: QueryClient): () => void {
  let intervalId: number | null = null;
  let capRemove: (() => Promise<void>) | null = null;

  void getSyncEngine().then((engine) => {
    engine.attachQueryClient(queryClient);
    const branchId = usePosStore.getState().activeBranchId;
    if (branchId) {
      void engine.refreshQueueCounts(branchId);
      if (usePosStore.getState().token) {
        void engine.syncBranchNow(branchId, useSyncStore.getState().deviceId);
      }
    }
  });

  const handleOnline = () => {
    useSyncStore.getState().setOnline(true);
    void triggerBranchSyncNow();
  };
  const handleOffline = () => {
    useSyncStore.getState().setOnline(false);
  };

  if (!listenersBound && typeof window !== "undefined") {
    listenersBound = true;
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
  }

  if (Capacitor.isNativePlatform()) {
    void Network.getStatus()
      .then((s) => useSyncStore.getState().setOnline(s.connected))
      .catch(() => {});
    void Network.addListener("networkStatusChange", (s) => {
      useSyncStore.getState().setOnline(s.connected);
      if (s.connected) {
        void triggerBranchSyncNow();
      }
    }).then((handle) => {
      capRemove = () => handle.remove();
    });
  }

  if (typeof window !== "undefined") {
    intervalId = window.setInterval(() => {
      if (useSyncStore.getState().isOnline && usePosStore.getState().token) {
        void triggerBranchSyncNow();
      }
    }, 20_000);
  }

  return () => {
    if (typeof window !== "undefined") {
      if (listenersBound) {
        window.removeEventListener("online", handleOnline);
        window.removeEventListener("offline", handleOffline);
        listenersBound = false;
      }
      if (intervalId !== null) window.clearInterval(intervalId);
    }
    if (capRemove) void capRemove();
  };
}

export type { OutboxMutationItem };
