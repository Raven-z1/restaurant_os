export type OutboxStatus = "PENDING" | "SYNCING" | "FAILED";

export type SyncEntityType =
  | "SESSION"
  | "ORDER"
  | "ORDER_ITEM_VOID"
  | "BILL"
  | "PAYMENT"
  | "SHIFT";

export interface OutboxMutationItem {
  mutation_id: string;
  entity_type: SyncEntityType;
  action: string;
  client_uuid: string;
  branch_id: string;
  payload: Record<string, unknown>;
  device_created_at: string;
  actor_user_id?: string | null;
  status: OutboxStatus;
  attempts: number;
  last_error?: string | null;
}

export interface StorageAdapter {
  init(): Promise<void>;
  getCatalog<T>(key: string): Promise<T | null>;
  setCatalog<T>(key: string, value: T): Promise<void>;
  getMeta<T = string>(key: string): Promise<T | null>;
  setMeta<T = string>(key: string, value: T): Promise<void>;
  enqueueMutation(item: OutboxMutationItem): Promise<void>;
  getPendingMutations(branchId?: string): Promise<OutboxMutationItem[]>;
  updateMutation(
    mutationId: string,
    patch: Partial<Pick<OutboxMutationItem, "status" | "attempts" | "last_error" | "payload">>,
  ): Promise<void>;
  updateMutationStatus(
    mutationId: string,
    status: OutboxStatus,
    error?: string | null,
    attempts?: number,
  ): Promise<void>;
  removeMutation(mutationId: string): Promise<void>;
}

/** In-memory adapter used automatically when IndexedDB is unavailable (e.g. Vitest). */
export class MemoryStorageAdapter implements StorageAdapter {
  private catalog = new Map<string, string>();
  private meta = new Map<string, string>();
  private outbox = new Map<string, OutboxMutationItem>();

  async init(): Promise<void> {}

  async getCatalog<T>(key: string): Promise<T | null> {
    const raw = this.catalog.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  async setCatalog<T>(key: string, value: T): Promise<void> {
    this.catalog.set(key, JSON.stringify(value));
  }

  async getMeta<T = string>(key: string): Promise<T | null> {
    const raw = this.meta.get(key);
    if (raw === undefined) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  }

  async setMeta<T = string>(key: string, value: T): Promise<void> {
    this.meta.set(key, JSON.stringify(value));
  }

  async enqueueMutation(item: OutboxMutationItem): Promise<void> {
    this.outbox.set(item.mutation_id, { ...item });
  }

  async getPendingMutations(branchId?: string): Promise<OutboxMutationItem[]> {
    const all = Array.from(this.outbox.values()).filter((item) =>
      branchId ? item.branch_id === branchId : true,
    );
    all.sort((a, b) => a.device_created_at.localeCompare(b.device_created_at));
    return all;
  }

  async updateMutation(
    mutationId: string,
    patch: Partial<Pick<OutboxMutationItem, "status" | "attempts" | "last_error" | "payload">>,
  ): Promise<void> {
    const cur = this.outbox.get(mutationId);
    if (!cur) return;
    this.outbox.set(mutationId, { ...cur, ...patch });
  }

  async updateMutationStatus(
    mutationId: string,
    status: OutboxStatus,
    error?: string | null,
    attempts?: number,
  ): Promise<void> {
    const cur = this.outbox.get(mutationId);
    if (!cur) return;
    this.outbox.set(mutationId, {
      ...cur,
      status,
      last_error: error !== undefined ? error : cur.last_error,
      attempts: attempts !== undefined ? attempts : cur.attempts,
    });
  }

  async removeMutation(mutationId: string): Promise<void> {
    this.outbox.delete(mutationId);
  }
}
