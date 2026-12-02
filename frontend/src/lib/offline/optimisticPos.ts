import {
  ApiError,
  billApi,
  floorApi,
  menuApi,
  orderApi,
  paymentApi,
  printerApi,
  sessionApi,
} from "../api";
import { generateClientUuid, toAmount, toFixedMoney } from "../format";
import { useSyncStore } from "../../store/useSyncStore";
import type {
  Bill,
  BillItem,
  CartItem,
  Category,
  DiningTable,
  FloorZone,
  MenuItem,
  Order,
  OrderItem,
  Payment,
  PaymentMethod,
  Printer,
  SessionDetail,
  SplitType,
} from "../../types/pos";
import { getStorageAdapter } from "./sqliteAdapter";
import { CATALOG_KEYS, getSyncEngine } from "./syncEngine";

export function isOfflineOutageError(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }
  if (err instanceof ApiError) {
    return err.status === 0 || err.status >= 500 || err.status === 408;
  }
  // Network fetch rejection, DNS failure, TimeoutError DOMException
  return true;
}

function recomputeSessionTotals(session: SessionDetail): SessionDetail {
  const billedByOi: Record<string, number> = {};
  let billedSub = 0;

  for (const b of session.bills) {
    if (b.status === "VOIDED") continue;
    billedSub += toAmount(b.subtotal);
    for (const bi of b.items) {
      if (bi.order_item_id) {
        billedByOi[bi.order_item_id] = (billedByOi[bi.order_item_id] ?? 0) + bi.quantity;
      }
    }
  }

  let itemsSub = 0;
  for (const o of session.orders) {
    for (const oi of o.items) {
      if (oi.status === "VOIDED") continue;
      const mods = oi.modifiers.reduce((s, m) => s + toAmount(m.price_delta_snapshot), 0);
      itemsSub += (toAmount(oi.unit_price_snapshot) + mods) * oi.quantity;
    }
  }

  const unbilledSub = Math.max(0, itemsSub - billedSub);
  return {
    ...session,
    items_subtotal: toFixedMoney(itemsSub),
    unbilled_subtotal: toFixedMoney(unbilledSub),
  };
}

async function getCachedSessionsMap(
  branchId: string,
): Promise<Record<string, SessionDetail>> {
  const storage = await getStorageAdapter();
  return (await storage.getCatalog<Record<string, SessionDetail>>(CATALOG_KEYS.sessions(branchId))) ?? {};
}

async function upsertCachedSession(branchId: string, session: SessionDetail): Promise<void> {
  const storage = await getStorageAdapter();
  const map = await getCachedSessionsMap(branchId);
  if (session.status === "OPEN") {
    map[session.id] = session;
  } else {
    delete map[session.id];
  }
  await storage.setCatalog(CATALOG_KEYS.sessions(branchId), map);
}

async function updateCachedTableStatus(
  branchId: string,
  tableIds: string[],
  patch: {
    status: DiningTable["status"];
    active_session_id: string | null;
    session_summary?: DiningTable["session_summary"];
  },
): Promise<void> {
  const storage = await getStorageAdapter();
  const zones = (await storage.getCatalog<FloorZone[]>(CATALOG_KEYS.floorZones(branchId))) ?? [];
  const next = zones.map((z) => ({
    ...z,
    tables: z.tables.map((t) =>
      tableIds.includes(t.id)
        ? {
            ...t,
            status: patch.status,
            active_session_id: patch.active_session_id,
            session_summary: patch.session_summary ?? null,
          }
        : t,
    ),
  }));
  await storage.setCatalog(CATALOG_KEYS.floorZones(branchId), next);
}

async function nextOfflineSequence(key: string): Promise<number> {
  const storage = await getStorageAdapter();
  const cur = (await storage.getMeta<number>(key)) ?? 100;
  const next = cur + 1;
  await storage.setMeta(key, next);
  return next;
}

export async function fetchFloorZonesWithOfflineFallback(
  branchId: string,
): Promise<FloorZone[]> {
  const storage = await getStorageAdapter();
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const zones = await floorApi.listZones();
    useSyncStore.getState().setOnline(true);

    // Apply any un-synced local session updates so offline tables don't flip back before push
    const pending = await storage.getPendingMutations(branchId);
    const localSessions = await getCachedSessionsMap(branchId);
    let patchedZones = zones;
    if (pending.some((m) => m.entity_type === "SESSION" || m.entity_type === "PAYMENT")) {
      const openByTable = new Map<string, SessionDetail>();
      for (const s of Object.values(localSessions)) {
        if (s.status === "OPEN") {
          for (const t of s.tables) openByTable.set(t.id, s);
        }
      }
      patchedZones = zones.map((z) => ({
        ...z,
        tables: z.tables.map((t) => {
          const localSess = openByTable.get(t.id);
          if (localSess && !t.active_session_id) {
            return {
              ...t,
              status: "OCCUPIED",
              active_session_id: localSess.id,
              session_summary: {
                id: localSess.id,
                status: localSess.status,
                guest_count: localSess.guest_count,
                opened_at: localSess.opened_at,
                running_total: localSess.items_subtotal,
              },
            };
          }
          return t;
        }),
      }));
    }

    await storage.setCatalog(CATALOG_KEYS.floorZones(branchId), patchedZones);
    return patchedZones;
  } catch (err) {
    if (!isOfflineOutageError(err)) throw err;
    useSyncStore.getState().setOnline(false);
    return (await storage.getCatalog<FloorZone[]>(CATALOG_KEYS.floorZones(branchId))) ?? [];
  }
}

export async function fetchCategoriesWithOfflineFallback(
  branchId: string,
): Promise<Category[]> {
  const storage = await getStorageAdapter();
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const cats = await menuApi.listCategories(false);
    await storage.setCatalog(CATALOG_KEYS.categories(branchId), cats);
    return cats;
  } catch (err) {
    if (!isOfflineOutageError(err)) throw err;
    return (await storage.getCatalog<Category[]>(CATALOG_KEYS.categories(branchId))) ?? [];
  }
}

export async function fetchMenuItemsWithOfflineFallback(
  branchId: string,
): Promise<MenuItem[]> {
  const storage = await getStorageAdapter();
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const items = await menuApi.listItems(false);
    await storage.setCatalog(CATALOG_KEYS.menuItems(branchId), items);
    return items;
  } catch (err) {
    if (!isOfflineOutageError(err)) throw err;
    return (await storage.getCatalog<MenuItem[]>(CATALOG_KEYS.menuItems(branchId))) ?? [];
  }
}

export async function fetchPrintersWithOfflineFallback(
  branchId: string | null,
): Promise<Printer[]> {
  const storage = await getStorageAdapter();
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const printers = await printerApi.list(true);
    if (branchId) {
      await storage.setCatalog(CATALOG_KEYS.printers(branchId), printers);
    }
    return printers;
  } catch {
    if (!branchId) return [];
    return (await storage.getCatalog<Printer[]>(CATALOG_KEYS.printers(branchId))) ?? [];
  }
}

export async function fetchSessionWithOfflineFallback(
  branchId: string,
  sessionId: string,
): Promise<SessionDetail> {
  const storage = await getStorageAdapter();
  const cachedMap = await getCachedSessionsMap(branchId);
  const localMatch = cachedMap[sessionId];
  const pending = await storage.getPendingMutations(branchId);
  const hasUnsyncedForSession = pending.some(
    (m) =>
      m.client_uuid === sessionId ||
      m.payload.session_id === sessionId ||
      m.payload.session_client_uuid === sessionId,
  );

  if (localMatch && (hasUnsyncedForSession || (typeof navigator !== "undefined" && navigator.onLine === false))) {
    return localMatch;
  }

  try {
    const remote = await sessionApi.get(sessionId);
    useSyncStore.getState().setOnline(true);
    await upsertCachedSession(branchId, remote);
    return remote;
  } catch (err) {
    if (localMatch && (isOfflineOutageError(err) || (err instanceof ApiError && err.status === 404))) {
      return localMatch;
    }
    throw err;
  }
}

export async function openSessionOfflineSafe(params: {
  branchId: string;
  table: DiningTable;
  guestCount: number;
  userId: string;
}): Promise<{ session: SessionDetail; queuedOffline: boolean }> {
  const { branchId, table, guestCount, userId } = params;
  const sessionClientUuid = generateClientUuid();
  const mutationId = generateClientUuid();
  const nowIso = new Date().toISOString();

  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const session = await sessionApi.open(table.id, guestCount, sessionClientUuid);
    useSyncStore.getState().setOnline(true);
    await upsertCachedSession(branchId, session);
    return { session, queuedOffline: false };
  } catch (err) {
    if (!isOfflineOutageError(err)) throw err;

    useSyncStore.getState().setOnline(false);
    const localSession: SessionDetail = {
      id: sessionClientUuid,
      tenant_id: table.tenant_id,
      branch_id: branchId,
      client_uuid: sessionClientUuid,
      status: "OPEN",
      guest_count: guestCount,
      opened_by: userId,
      opened_at: nowIso,
      closed_at: null,
      tables: [{ ...table, status: "OCCUPIED", active_session_id: sessionClientUuid }],
      orders: [],
      bills: [],
      items_subtotal: "0.00",
      unbilled_subtotal: "0.00",
    };

    const storage = await getStorageAdapter();
    await storage.enqueueMutation({
      mutation_id: mutationId,
      entity_type: "SESSION",
      action: "OPEN_SESSION",
      client_uuid: sessionClientUuid,
      branch_id: branchId,
      payload: {
        table_id: table.id,
        guest_count: guestCount,
      },
      device_created_at: nowIso,
      actor_user_id: userId,
      status: "PENDING",
      attempts: 0,
    });
    await upsertCachedSession(branchId, localSession);
    await updateCachedTableStatus(branchId, [table.id], {
      status: "OCCUPIED",
      active_session_id: sessionClientUuid,
      session_summary: {
        id: sessionClientUuid,
        status: "OPEN",
        guest_count: guestCount,
        opened_at: nowIso,
        running_total: "0.00",
      },
    });
    const engine = await getSyncEngine();
    await engine.refreshQueueCounts(branchId);

    return { session: localSession, queuedOffline: true };
  }
}

export async function placeOrderOfflineSafe(params: {
  branchId: string;
  session: SessionDetail;
  cart: CartItem[];
  clientUuid: string;
  userId: string;
}): Promise<{ order: Order; queuedOffline: boolean }> {
  const { branchId, session, cart, clientUuid, userId } = params;
  const mutationId = generateClientUuid();
  const nowIso = new Date().toISOString();

  const linePayloads = cart.map((c) => ({
    client_item_uuid: generateClientUuid(),
    menu_item_id: c.menuItem.id,
    quantity: c.quantity,
    notes: c.notes.trim() || null,
    unit_price_snapshot: c.menuItem.price,
    modifier_option_ids: c.modifiers.map((m) => m.id),
  }));

  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const created = await orderApi.create({
      session_id: session.id,
      client_uuid: clientUuid,
      items: linePayloads.map((l) => ({
        menu_item_id: l.menu_item_id,
        quantity: l.quantity,
        notes: l.notes,
        modifier_option_ids: l.modifier_option_ids,
      })),
    });
    useSyncStore.getState().setOnline(true);
    return { order: created, queuedOffline: false };
  } catch (err) {
    if (!isOfflineOutageError(err)) throw err;

    useSyncStore.getState().setOnline(false);
    const seq = await nextOfflineSequence(`off_order_seq:${branchId}`);
    const orderNumber = `OFF-${seq}`;
    const localOrderId = clientUuid;

    const localItems: OrderItem[] = cart.map((c, idx) => ({
      id: linePayloads[idx].client_item_uuid,
      order_id: localOrderId,
      menu_item_id: c.menuItem.id,
      item_name_snapshot: c.menuItem.name,
      unit_price_snapshot: c.menuItem.price,
      quantity: c.quantity,
      notes: c.notes.trim() || null,
      status: "PENDING",
      void_reason: null,
      voided_by: null,
      voided_at: null,
      created_at: nowIso,
      modifiers: c.modifiers.map((m) => ({
        id: m.id,
        modifier_name_snapshot: m.name,
        price_delta_snapshot: m.price_delta,
      })),
    }));

    const localOrder: Order = {
      id: localOrderId,
      tenant_id: session.tenant_id,
      branch_id: branchId,
      session_id: session.id,
      client_uuid: clientUuid,
      order_number: orderNumber,
      created_by: userId,
      created_at: nowIso,
      items: localItems,
    };

    const storage = await getStorageAdapter();
    await storage.enqueueMutation({
      mutation_id: mutationId,
      entity_type: "ORDER",
      action: "CREATE_ORDER",
      client_uuid: clientUuid,
      branch_id: branchId,
      payload: {
        session_id: session.id,
        session_client_uuid: session.client_uuid ?? session.id,
        table_id: session.tables[0]?.id,
        items: linePayloads,
      },
      device_created_at: nowIso,
      actor_user_id: userId,
      status: "PENDING",
      attempts: 0,
    });

    const cached = await fetchSessionWithOfflineFallback(branchId, session.id);
    const updated = recomputeSessionTotals({
      ...cached,
      orders: [...cached.orders, localOrder],
    });
    await upsertCachedSession(branchId, updated);
    await updateCachedTableStatus(
      branchId,
      updated.tables.map((t) => t.id),
      {
        status: updated.tables[0]?.status ?? "OCCUPIED",
        active_session_id: updated.id,
        session_summary: {
          id: updated.id,
          status: updated.status,
          guest_count: updated.guest_count,
          opened_at: updated.opened_at,
          running_total: updated.items_subtotal,
        },
      },
    );

    const engine = await getSyncEngine();
    await engine.refreshQueueCounts(branchId);

    return { order: localOrder, queuedOffline: true };
  }
}

export async function voidOrderItemOfflineSafe(params: {
  branchId: string;
  sessionId: string;
  item: OrderItem;
  voidReason: string;
  userId: string;
  restockInventory?: boolean;
}): Promise<{ item: OrderItem; queuedOffline: boolean }> {
  const { branchId, sessionId, item, voidReason, userId, restockInventory } = params;
  const mutationId = generateClientUuid();
  const voidClientUuid = generateClientUuid();
  const nowIso = new Date().toISOString();

  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const res = await orderApi.voidItem(item.id, voidReason, restockInventory);
    useSyncStore.getState().setOnline(true);
    return { item: res, queuedOffline: false };
  } catch (err) {
    if (!isOfflineOutageError(err)) throw err;

    useSyncStore.getState().setOnline(false);
    const voidedLocal: OrderItem = {
      ...item,
      status: "VOIDED",
      void_reason: voidReason,
      voided_by: userId,
      voided_at: nowIso,
    };

    const storage = await getStorageAdapter();
    await storage.enqueueMutation({
      mutation_id: mutationId,
      entity_type: "ORDER_ITEM_VOID",
      action: "VOID_ITEM",
      client_uuid: voidClientUuid,
      branch_id: branchId,
      payload: {
        order_item_id: item.id,
        client_item_uuid: item.id,
        void_reason: voidReason,
        ...(restockInventory !== undefined ? { restock_inventory: restockInventory } : {}),
      },
      device_created_at: nowIso,
      actor_user_id: userId,
      status: "PENDING",
      attempts: 0,
    });

    const cached = await fetchSessionWithOfflineFallback(branchId, sessionId);
    const updated = recomputeSessionTotals({
      ...cached,
      orders: cached.orders.map((o) => ({
        ...o,
        items: o.items.map((oi) => (oi.id === item.id ? voidedLocal : oi)),
      })),
    });
    await upsertCachedSession(branchId, updated);
    const engine = await getSyncEngine();
    await engine.refreshQueueCounts(branchId);
    return { item: voidedLocal, queuedOffline: true };
  }
}

export async function generateBillOfflineSafe(params: {
  branchId: string;
  session: SessionDetail;
  splitType: SplitType;
  selectedItems?: Array<{ order_item_id: string; quantity?: number }>;
  splitCount?: number;
  discountAmount: string;
  serviceChargeRate: string;
  taxRate: string;
  userId: string;
}): Promise<{ bills: Bill[]; queuedOffline: boolean }> {
  const {
    branchId,
    session,
    splitType,
    selectedItems,
    splitCount = 2,
    discountAmount,
    serviceChargeRate,
    taxRate,
    userId,
  } = params;
  const billClientUuid = generateClientUuid();
  const mutationId = generateClientUuid();
  const nowIso = new Date().toISOString();

  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const created = await billApi.generate({
      session_id: session.id,
      split_type: splitType,
      selected_items: selectedItems,
      split_count: splitType === "EVENLY" ? splitCount : undefined,
      discount_amount: discountAmount,
      service_charge_rate: serviceChargeRate,
      tax_rate: taxRate,
      client_uuid: billClientUuid,
    });
    useSyncStore.getState().setOnline(true);
    return { bills: created, queuedOffline: false };
  } catch (err) {
    if (!isOfflineOutageError(err)) throw err;

    useSyncStore.getState().setOnline(false);
    const latestSession = await fetchSessionWithOfflineFallback(branchId, session.id);

    const billedByOi: Record<string, number> = {};
    for (const b of latestSession.bills) {
      if (b.status === "VOIDED") continue;
      for (const bi of b.items) {
        if (bi.order_item_id) {
          billedByOi[bi.order_item_id] = (billedByOi[bi.order_item_id] ?? 0) + bi.quantity;
        }
      }
    }

    const lineEntries: Array<{ oiId: string | null; desc: string; qty: number; total: number }> = [];
    const activeItemsMap = new Map<string, OrderItem>();
    for (const o of latestSession.orders) {
      for (const oi of o.items) {
        if (oi.status !== "VOIDED") activeItemsMap.set(oi.id, oi);
      }
    }

    if (splitType === "BY_ITEM" && selectedItems) {
      for (const sel of selectedItems) {
        const oi = activeItemsMap.get(sel.order_item_id);
        if (!oi) continue;
        const rem = oi.quantity - (billedByOi[oi.id] ?? 0);
        const qty = sel.quantity ?? rem;
        const mods = oi.modifiers.reduce((s, m) => s + toAmount(m.price_delta_snapshot), 0);
        const unit = toAmount(oi.unit_price_snapshot) + mods;
        lineEntries.push({
          oiId: oi.id,
          desc: oi.item_name_snapshot,
          qty,
          total: unit * qty,
        });
      }
    } else {
      for (const oi of activeItemsMap.values()) {
        const rem = oi.quantity - (billedByOi[oi.id] ?? 0);
        if (rem <= 0) continue;
        const mods = oi.modifiers.reduce((s, m) => s + toAmount(m.price_delta_snapshot), 0);
        const unit = toAmount(oi.unit_price_snapshot) + mods;
        lineEntries.push({
          oiId: oi.id,
          desc: oi.item_name_snapshot,
          qty: rem,
          total: unit * rem,
        });
      }
    }

    const subtotal = lineEntries.reduce((s, l) => s + l.total, 0);
    const disc = Math.min(toAmount(discountAmount), subtotal);
    const net = Math.max(0, subtotal - disc);
    const sc = (net * toAmount(serviceChargeRate)) / 100;
    const tax = (net * toAmount(taxRate)) / 100;

    const seq = await nextOfflineSequence(`off_bill_seq:${branchId}`);
    const localBills: Bill[] = [];

    if (splitType === "EVENLY") {
      const partSub = subtotal / splitCount;
      const partDisc = disc / splitCount;
      const partSc = sc / splitCount;
      const partTax = tax / splitCount;
      const partGrand = partSub - partDisc + partSc + partTax;

      for (let i = 0; i < splitCount; i += 1) {
        const bId = i === 0 ? billClientUuid : generateClientUuid();
        localBills.push({
          id: bId,
          tenant_id: latestSession.tenant_id,
          branch_id: branchId,
          session_id: latestSession.id,
          client_uuid: i === 0 ? billClientUuid : null,
          bill_number: `BILL-OFF-${seq + i}`,
          subtotal: toFixedMoney(partSub),
          discount_amount: toFixedMoney(partDisc),
          service_charge: toFixedMoney(partSc),
          tax_amount: toFixedMoney(partTax),
          grand_total: toFixedMoney(partGrand),
          paid_total: "0.00",
          balance_due: toFixedMoney(partGrand),
          status: partGrand <= 0 ? "PAID" : "UNPAID",
          split_type: "EVENLY",
          created_at: nowIso,
          paid_at: partGrand <= 0 ? nowIso : null,
          items: [
            {
              id: generateClientUuid(),
              bill_id: bId,
              order_item_id: null,
              description: `Even Split Share (${i + 1}/${splitCount})`,
              quantity: 1,
              line_total: toFixedMoney(partSub),
            },
          ],
          payments: [],
        });
      }
    } else {
      const grand = net + sc + tax;
      const itemsOut: BillItem[] = lineEntries.map((l) => ({
        id: generateClientUuid(),
        bill_id: billClientUuid,
        order_item_id: l.oiId,
        description: l.desc,
        quantity: l.qty,
        line_total: toFixedMoney(l.total),
      }));
      localBills.push({
        id: billClientUuid,
        tenant_id: latestSession.tenant_id,
        branch_id: branchId,
        session_id: latestSession.id,
        client_uuid: billClientUuid,
        bill_number: `BILL-OFF-${seq}`,
        subtotal: toFixedMoney(subtotal),
        discount_amount: toFixedMoney(disc),
        service_charge: toFixedMoney(sc),
        tax_amount: toFixedMoney(tax),
        grand_total: toFixedMoney(grand),
        paid_total: "0.00",
        balance_due: toFixedMoney(grand),
        status: grand <= 0 ? "PAID" : "UNPAID",
        split_type: splitType,
        created_at: nowIso,
        paid_at: grand <= 0 ? nowIso : null,
        items: itemsOut,
        payments: [],
      });
    }

    const storage = await getStorageAdapter();
    await storage.enqueueMutation({
      mutation_id: mutationId,
      entity_type: "BILL",
      action: "CREATE_BILL",
      client_uuid: billClientUuid,
      branch_id: branchId,
      payload: {
        session_id: latestSession.id,
        session_client_uuid: latestSession.client_uuid ?? latestSession.id,
        split_type: splitType,
        selected_items: selectedItems,
        split_count: splitType === "EVENLY" ? splitCount : undefined,
        discount_amount: discountAmount,
        service_charge_rate: serviceChargeRate,
        tax_rate: taxRate,
      },
      device_created_at: nowIso,
      actor_user_id: userId,
      status: "PENDING",
      attempts: 0,
    });

    const updated = recomputeSessionTotals({
      ...latestSession,
      bills: [...latestSession.bills, ...localBills],
    });
    await upsertCachedSession(branchId, updated);
    const engine = await getSyncEngine();
    await engine.refreshQueueCounts(branchId);
    return { bills: localBills, queuedOffline: true };
  }
}

export async function recordPaymentOfflineSafe(params: {
  branchId: string;
  session: SessionDetail;
  bill: Bill;
  method: PaymentMethod;
  amount: string;
  referenceNo: string | null;
  clientUuid: string;
  userId: string;
}): Promise<{
  payment: Payment;
  bill: Bill;
  session_closed: boolean;
  queuedOffline: boolean;
}> {
  const { branchId, session, bill, method, amount, referenceNo, clientUuid, userId } = params;
  const mutationId = generateClientUuid();
  const nowIso = new Date().toISOString();

  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Offline");
    }
    const res = await paymentApi.create({
      bill_id: bill.id,
      method,
      amount,
      reference_no: referenceNo,
      client_uuid: clientUuid,
    });
    useSyncStore.getState().setOnline(true);
    return { ...res, queuedOffline: false };
  } catch (err) {
    if (!isOfflineOutageError(err)) throw err;

    useSyncStore.getState().setOnline(false);
    const localPayment: Payment = {
      id: clientUuid,
      tenant_id: session.tenant_id,
      branch_id: branchId,
      bill_id: bill.id,
      shift_id: null,
      client_uuid: clientUuid,
      method,
      amount,
      reference_no: referenceNo,
      received_by: userId,
      created_at: nowIso,
    };

    const storage = await getStorageAdapter();
    await storage.enqueueMutation({
      mutation_id: mutationId,
      entity_type: "PAYMENT",
      action: "RECORD_PAYMENT",
      client_uuid: clientUuid,
      branch_id: branchId,
      payload: {
        bill_id: bill.id,
        bill_client_uuid: bill.client_uuid ?? bill.id,
        session_id: session.id,
        session_client_uuid: session.client_uuid ?? session.id,
        method,
        amount,
        reference_no: referenceNo,
      },
      device_created_at: nowIso,
      actor_user_id: userId,
      status: "PENDING",
      attempts: 0,
    });

    const latestSession = await fetchSessionWithOfflineFallback(branchId, session.id);
    const updatedBills = latestSession.bills.map((b) => {
      if (b.id !== bill.id) return b;
      const payments = [...b.payments, localPayment];
      const paidTotal = payments.reduce((s, p) => s + toAmount(p.amount), 0);
      const grand = toAmount(b.grand_total);
      const balance = Math.max(0, grand - paidTotal);
      const nextStatus: Bill["status"] =
        paidTotal >= grand ? "PAID" : paidTotal > 0 ? "PARTIALLY_PAID" : b.status;
      return {
        ...b,
        payments,
        paid_total: toFixedMoney(paidTotal),
        balance_due: toFixedMoney(balance),
        status: nextStatus,
        paid_at: nextStatus === "PAID" ? nowIso : b.paid_at,
      };
    });

    const updatedBill = updatedBills.find((b) => b.id === bill.id) ?? bill;
    const recomputed = recomputeSessionTotals({ ...latestSession, bills: updatedBills });
    const activeBills = recomputed.bills.filter((b) => b.status !== "VOIDED");
    const allPaid =
      activeBills.length > 0 &&
      activeBills.every((b) => b.status === "PAID") &&
      toAmount(recomputed.unbilled_subtotal) <= 0.001;

    const finalSession: SessionDetail = allPaid
      ? { ...recomputed, status: "CLOSED", closed_at: nowIso }
      : recomputed;

    await upsertCachedSession(branchId, finalSession);
    if (allPaid) {
      await updateCachedTableStatus(
        branchId,
        finalSession.tables.map((t) => t.id),
        {
          status: "AVAILABLE",
          active_session_id: null,
          session_summary: null,
        },
      );
    }

    const engine = await getSyncEngine();
    await engine.refreshQueueCounts(branchId);

    return {
      payment: localPayment,
      bill: updatedBill,
      session_closed: allPaid,
      queuedOffline: true,
    };
  }
}
