import { beforeEach, describe, expect, it, vi } from "vitest";

import { useSyncStore } from "../../store/useSyncStore";
import { sha256Hex } from "./offlinePinAuth";
import { MemoryStorageAdapter } from "./storageAdapter";
import {
  BACKOFF_DELAYS_MS,
  getBackoffDelayMs,
  OfflineSyncEngine,
  rewriteMutationPayloadIds,
  type SyncTransport,
} from "./syncEngine";
import type { SyncPullResponse, SyncPushRequest, SyncPushResponse } from "../../types/pos";

function makeEmptyPullResponse(serverTime = "2026-12-02T12:00:00Z"): SyncPullResponse {
  return {
    server_time: serverTime,
    full_snapshot: false,
    delta: {
      categories: [],
      menu_items: [],
      modifier_groups: [],
      modifier_options: [],
      floor_zones: [],
      dining_tables: [],
      printers: [],
      open_sessions: [],
      open_orders: [],
      active_staff_pins: [],
    },
  };
}

describe("OfflineSyncEngine", () => {
  beforeEach(() => {
    useSyncStore.setState({
      isOnline: true,
      isSyncing: false,
      pendingCount: 0,
      failedCount: 0,
      openConflictCount: 0,
      lastSyncedAt: null,
      lastSyncError: null,
    });
  });

  it("drains outbox FIFO in max-25 batches and removes synced/merged/conflicted items only", async () => {
    const storage = new MemoryStorageAdapter();
    await storage.init();

    // Enqueue 30 mutations out of chronological order
    for (let i = 29; i >= 0; i -= 1) {
      const sec = String(i).padStart(2, "0");
      await storage.enqueueMutation({
        mutation_id: `mut-${sec}`,
        entity_type: "ORDER",
        action: "CREATE_ORDER",
        client_uuid: `cu-${sec}`,
        branch_id: "branch-1",
        payload: { seq: i },
        device_created_at: `2026-12-02T10:00:${sec}.000Z`,
        status: "PENDING",
        attempts: 0,
      });
    }

    const pushedBatches: string[][] = [];
    const transport: SyncTransport = {
      push: vi.fn(async (req: SyncPushRequest): Promise<SyncPushResponse> => {
        pushedBatches.push(req.mutations.map((m) => m.mutation_id));
        return {
          server_time: "2026-12-02T10:05:00Z",
          id_map: {},
          results: req.mutations.map((m) => ({
            mutation_id: m.mutation_id,
            status:
              m.mutation_id === "mut-05"
                ? "MERGED"
                : m.mutation_id === "mut-10"
                  ? "CONFLICT"
                  : m.mutation_id === "mut-28"
                    ? "FAILED"
                    : "APPLIED",
            server_entity_id: `srv-${m.mutation_id}`,
            client_uuid: m.client_uuid,
            conflict_id: m.mutation_id === "mut-10" ? "conf-1" : null,
            resolution_note: m.mutation_id === "mut-28" ? "Invalid item" : null,
          })),
        };
      }),
      pull: vi.fn(async () => makeEmptyPullResponse("2026-12-02T10:05:00Z")),
    };

    const engine = new OfflineSyncEngine(storage, transport);
    await engine.syncBranchNow("branch-1", "dev-1");

    expect(pushedBatches).toHaveLength(2);
    expect(pushedBatches[0]).toHaveLength(25);
    expect(pushedBatches[1]).toHaveLength(5);
    expect(pushedBatches[0][0]).toBe("mut-00");
    expect(pushedBatches[1][4]).toBe("mut-29");

    // Only FAILED mutation remains in outbox
    const remaining = await storage.getPendingMutations("branch-1");
    expect(remaining).toHaveLength(1);
    expect(remaining[0].mutation_id).toBe("mut-28");
    expect(remaining[0].status).toBe("FAILED");
    expect(remaining[0].last_error).toBe("Invalid item");
    expect(remaining[0].attempts).toBe(1);
    expect(useSyncStore.getState().failedCount).toBe(1);
    expect(useSyncStore.getState().pendingCount).toBe(0);
  });

  it("propagates server id_map across remaining mutations across batches", async () => {
    const storage = new MemoryStorageAdapter();
    await storage.init();

    // 25 filler mutations + mut-26 referencing session opened in batch 1
    for (let i = 0; i < 25; i += 1) {
      const sec = String(i).padStart(2, "0");
      await storage.enqueueMutation({
        mutation_id: `m-${sec}`,
        entity_type: "SESSION",
        action: "OPEN_SESSION",
        client_uuid: i === 0 ? "local-sess-uuid" : `cu-${sec}`,
        branch_id: "branch-1",
        payload: { table_id: `t-${i}` },
        device_created_at: `2026-12-02T10:00:${sec}.000Z`,
        status: "PENDING",
        attempts: 0,
      });
    }
    await storage.enqueueMutation({
      mutation_id: "m-25",
      entity_type: "ORDER",
      action: "CREATE_ORDER",
      client_uuid: "local-order-uuid",
      branch_id: "branch-1",
      payload: {
        session_id: "local-sess-uuid",
        session_client_uuid: "local-sess-uuid",
      },
      device_created_at: "2026-12-02T10:01:00.000Z",
      status: "PENDING",
      attempts: 0,
    });

    const batch2Payloads: Array<Record<string, unknown>> = [];
    let callCount = 0;
    const transport: SyncTransport = {
      push: vi.fn(async (req: SyncPushRequest): Promise<SyncPushResponse> => {
        callCount += 1;
        if (callCount === 2) {
          batch2Payloads.push(req.mutations[0].payload);
        }
        const idMap: Record<string, string> =
          callCount === 1 ? { "local-sess-uuid": "srv-sess-999" } : {};
        return {
          server_time: "2026-12-02T10:02:00Z",
          id_map: idMap,
          results: req.mutations.map((m) => ({
            mutation_id: m.mutation_id,
            status: "APPLIED",
            server_entity_id: "srv-1",
            client_uuid: m.client_uuid,
            conflict_id: null,
            resolution_note: null,
          })),
        };
      }),
      pull: vi.fn(async () => makeEmptyPullResponse()),
    };

    const engine = new OfflineSyncEngine(storage, transport);
    await engine.syncBranchNow("branch-1", "dev-1");

    expect(batch2Payloads[0].session_id).toBe("srv-sess-999");

    const directRewrite = rewriteMutationPayloadIds(
      { bill_client_uuid: "local-bill", selected_items: [{ order_item_id: "local-oi", quantity: 1 }] },
      { "local-bill": "srv-bill", "local-oi": "srv-oi" },
    );
    expect(directRewrite.bill_id).toBe("srv-bill");
    expect((directRewrite.selected_items as Array<{ order_item_id: string }>)[0].order_item_id).toBe(
      "srv-oi",
    );
  });

  it("restores SYNCING items back to PENDING with backoff on transient network outage", async () => {
    const storage = new MemoryStorageAdapter();
    await storage.init();

    await storage.enqueueMutation({
      mutation_id: "m-1",
      entity_type: "PAYMENT",
      action: "RECORD_PAYMENT",
      client_uuid: "pay-1",
      branch_id: "branch-1",
      payload: { amount: "5000.00" },
      device_created_at: "2026-12-02T10:00:00Z",
      status: "PENDING",
      attempts: 0,
    });

    const pullMock = vi.fn(async () => makeEmptyPullResponse());
    const transport: SyncTransport = {
      push: vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
      pull: pullMock,
    };

    const engine = new OfflineSyncEngine(storage, transport);
    await engine.syncBranchNow("branch-1", "dev-1");

    const rows = await storage.getPendingMutations("branch-1");
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PENDING");
    expect(rows[0].attempts).toBe(1);
    expect(pullMock).not.toHaveBeenCalled();
    expect(useSyncStore.getState().pendingCount).toBe(1);

    expect(getBackoffDelayMs(1)).toBe(BACKOFF_DELAYS_MS[0]);
    expect(getBackoffDelayMs(2)).toBe(BACKOFF_DELAYS_MS[1]);
    expect(getBackoffDelayMs(3)).toBe(BACKOFF_DELAYS_MS[2]);
    expect(getBackoffDelayMs(10)).toBe(BACKOFF_DELAYS_MS[3]);
  });

  it("computes branch-salted SHA-256 verifier deterministically for offline PIN switching", async () => {
    const hash1 = await sha256Hex("branch-abc:2222");
    const hash2 = await sha256Hex("branch-abc:2222");
    const hash3 = await sha256Hex("branch-xyz:2222");
    expect(hash1).toHaveLength(64);
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hash3);
  });
});
