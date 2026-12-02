import Dexie, { type Table } from "dexie";

import {
  MemoryStorageAdapter,
  type OutboxMutationItem,
  type OutboxStatus,
  type StorageAdapter,
} from "./storageAdapter";

interface KvRecord {
  key: string;
  value: string;
}

class RestaurantOsDexieDb extends Dexie {
  catalog_kv!: Table<KvRecord, string>;
  meta_kv!: Table<KvRecord, string>;
  outbox_queue!: Table<OutboxMutationItem, string>;

  constructor() {
    super("restaurantos_offline_v1");
    this.version(1).stores({
      catalog_kv: "&key",
      meta_kv: "&key",
      outbox_queue: "&mutation_id, device_created_at, branch_id, status",
    });
  }
}

export class DexieStorageAdapter implements StorageAdapter {
  private db: RestaurantOsDexieDb | null = null;
  private memoryFallback = new MemoryStorageAdapter();

  async init(): Promise<void> {
    if (typeof indexedDB === "undefined") {
      await this.memoryFallback.init();
      return;
    }
    if (!this.db) {
      this.db = new RestaurantOsDexieDb();
      await this.db.open();
    }
  }

  private async ensureDb(): Promise<RestaurantOsDexieDb | null> {
    if (!this.db && typeof indexedDB !== "undefined") {
      await this.init();
    }
    return this.db;
  }

  async getCatalog<T>(key: string): Promise<T | null> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.getCatalog<T>(key);
    const rec = await db.catalog_kv.get(key);
    return rec ? (JSON.parse(rec.value) as T) : null;
  }

  async setCatalog<T>(key: string, value: T): Promise<void> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.setCatalog(key, value);
    await db.catalog_kv.put({ key, value: JSON.stringify(value) });
  }

  async getMeta<T = string>(key: string): Promise<T | null> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.getMeta<T>(key);
    const rec = await db.meta_kv.get(key);
    if (!rec) return null;
    try {
      return JSON.parse(rec.value) as T;
    } catch {
      return rec.value as unknown as T;
    }
  }

  async setMeta<T = string>(key: string, value: T): Promise<void> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.setMeta(key, value);
    await db.meta_kv.put({ key, value: JSON.stringify(value) });
  }

  async enqueueMutation(item: OutboxMutationItem): Promise<void> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.enqueueMutation(item);
    await db.outbox_queue.put({ ...item });
  }

  async getPendingMutations(branchId?: string): Promise<OutboxMutationItem[]> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.getPendingMutations(branchId);
    let rows = await db.outbox_queue.orderBy("device_created_at").toArray();
    if (branchId) {
      rows = rows.filter((r) => r.branch_id === branchId);
    }
    return rows;
  }

  async updateMutation(
    mutationId: string,
    patch: Partial<Pick<OutboxMutationItem, "status" | "attempts" | "last_error" | "payload">>,
  ): Promise<void> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.updateMutation(mutationId, patch);
    await db.outbox_queue.update(mutationId, patch);
  }

  async updateMutationStatus(
    mutationId: string,
    status: OutboxStatus,
    error?: string | null,
    attempts?: number,
  ): Promise<void> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.updateMutationStatus(mutationId, status, error, attempts);
    const patch: Partial<OutboxMutationItem> = { status };
    if (error !== undefined) patch.last_error = error;
    if (attempts !== undefined) patch.attempts = attempts;
    await db.outbox_queue.update(mutationId, patch);
  }

  async removeMutation(mutationId: string): Promise<void> {
    const db = await this.ensureDb();
    if (!db) return this.memoryFallback.removeMutation(mutationId);
    await db.outbox_queue.delete(mutationId);
  }
}
