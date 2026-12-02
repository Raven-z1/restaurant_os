import { Capacitor } from "@capacitor/core";
import {
  CapacitorSQLite,
  SQLiteConnection,
  type SQLiteDBConnection,
} from "@capacitor-community/sqlite";

import { DexieStorageAdapter } from "./dexieAdapter";
import type {
  OutboxMutationItem,
  OutboxStatus,
  StorageAdapter,
  SyncEntityType,
} from "./storageAdapter";

const DB_NAME = "restaurantos_offline_db";

export class CapacitorSqliteStorageAdapter implements StorageAdapter {
  private sqlite = new SQLiteConnection(CapacitorSQLite);
  private db: SQLiteDBConnection | null = null;
  private initialized = false;

  async init(): Promise<void> {
    if (this.initialized && this.db) return;
    const retCC = await this.sqlite.checkConnectionsConsistency();
    const isConn = (await this.sqlite.isConnection(DB_NAME, false)).result;
    if (retCC.result && isConn) {
      this.db = await this.sqlite.retrieveConnection(DB_NAME, false);
    } else {
      this.db = await this.sqlite.createConnection(
        DB_NAME,
        false,
        "no-encryption",
        1,
        false,
      );
    }
    await this.db.open();
    await this.db.execute(`
      CREATE TABLE IF NOT EXISTS catalog_kv (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta_kv (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox_queue (
        mutation_id TEXT PRIMARY KEY NOT NULL,
        entity_type TEXT NOT NULL,
        action TEXT NOT NULL,
        client_uuid TEXT NOT NULL,
        branch_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        device_created_at TEXT NOT NULL,
        actor_user_id TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_outbox_queue_created
        ON outbox_queue (device_created_at);
    `);
    this.initialized = true;
  }

  private async ensureOpen(): Promise<SQLiteDBConnection> {
    if (!this.initialized || !this.db) {
      await this.init();
    }
    return this.db!;
  }

  async getCatalog<T>(key: string): Promise<T | null> {
    const db = await this.ensureOpen();
    const res = await db.query("SELECT value FROM catalog_kv WHERE key = ?", [key]);
    const row = res.values?.[0] as { value?: string } | undefined;
    return row?.value ? (JSON.parse(row.value) as T) : null;
  }

  async setCatalog<T>(key: string, value: T): Promise<void> {
    const db = await this.ensureOpen();
    await db.run(
      "INSERT OR REPLACE INTO catalog_kv (key, value) VALUES (?, ?)",
      [key, JSON.stringify(value)],
    );
  }

  async getMeta<T = string>(key: string): Promise<T | null> {
    const db = await this.ensureOpen();
    const res = await db.query("SELECT value FROM meta_kv WHERE key = ?", [key]);
    const row = res.values?.[0] as { value?: string } | undefined;
    if (row?.value === undefined) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return row.value as unknown as T;
    }
  }

  async setMeta<T = string>(key: string, value: T): Promise<void> {
    const db = await this.ensureOpen();
    await db.run(
      "INSERT OR REPLACE INTO meta_kv (key, value) VALUES (?, ?)",
      [key, JSON.stringify(value)],
    );
  }

  async enqueueMutation(item: OutboxMutationItem): Promise<void> {
    const db = await this.ensureOpen();
    await db.run(
      `INSERT OR REPLACE INTO outbox_queue (
        mutation_id, entity_type, action, client_uuid, branch_id,
        payload, device_created_at, actor_user_id, status, attempts, last_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        item.mutation_id,
        item.entity_type,
        item.action,
        item.client_uuid,
        item.branch_id,
        JSON.stringify(item.payload),
        item.device_created_at,
        item.actor_user_id ?? null,
        item.status,
        item.attempts,
        item.last_error ?? null,
      ],
    );
  }

  async getPendingMutations(branchId?: string): Promise<OutboxMutationItem[]> {
    const db = await this.ensureOpen();
    const sql = branchId
      ? "SELECT * FROM outbox_queue WHERE branch_id = ? ORDER BY device_created_at ASC"
      : "SELECT * FROM outbox_queue ORDER BY device_created_at ASC";
    const res = await db.query(sql, branchId ? [branchId] : []);
    return (res.values ?? []).map((row) => {
      const r = row as Record<string, unknown>;
      return {
        mutation_id: String(r.mutation_id),
        entity_type: String(r.entity_type) as SyncEntityType,
        action: String(r.action),
        client_uuid: String(r.client_uuid),
        branch_id: String(r.branch_id),
        payload: JSON.parse(String(r.payload || "{}")) as Record<string, unknown>,
        device_created_at: String(r.device_created_at),
        actor_user_id: r.actor_user_id ? String(r.actor_user_id) : null,
        status: String(r.status) as OutboxStatus,
        attempts: Number(r.attempts ?? 0),
        last_error: r.last_error ? String(r.last_error) : null,
      };
    });
  }

  async updateMutation(
    mutationId: string,
    patch: Partial<Pick<OutboxMutationItem, "status" | "attempts" | "last_error" | "payload">>,
  ): Promise<void> {
    const db = await this.ensureOpen();
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.attempts !== undefined) {
      sets.push("attempts = ?");
      args.push(patch.attempts);
    }
    if (patch.last_error !== undefined) {
      sets.push("last_error = ?");
      args.push(patch.last_error);
    }
    if (patch.payload !== undefined) {
      sets.push("payload = ?");
      args.push(JSON.stringify(patch.payload));
    }
    if (sets.length === 0) return;
    args.push(mutationId);
    await db.run(
      `UPDATE outbox_queue SET ${sets.join(", ")} WHERE mutation_id = ?`,
      args,
    );
  }

  async updateMutationStatus(
    mutationId: string,
    status: OutboxStatus,
    error?: string | null,
    attempts?: number,
  ): Promise<void> {
    await this.updateMutation(mutationId, {
      status,
      ...(error !== undefined ? { last_error: error } : {}),
      ...(attempts !== undefined ? { attempts } : {}),
    });
  }

  async removeMutation(mutationId: string): Promise<void> {
    const db = await this.ensureOpen();
    await db.run("DELETE FROM outbox_queue WHERE mutation_id = ?", [mutationId]);
  }
}

let activeAdapterPromise: Promise<StorageAdapter> | null = null;

export function getStorageAdapter(): Promise<StorageAdapter> {
  if (!activeAdapterPromise) {
    activeAdapterPromise = (async () => {
      if (Capacitor.isNativePlatform()) {
        try {
          const nativeAdapter = new CapacitorSqliteStorageAdapter();
          await nativeAdapter.init();
          return nativeAdapter;
        } catch {
          // Clean fallback to IndexedDB Dexie if native SQLite plugin is unavailable
        }
      }
      const dexie = new DexieStorageAdapter();
      await dexie.init();
      return dexie;
    })();
  }
  return activeAdapterPromise;
}
