import { usePosStore } from "../store/usePosStore";
import type {
  AuthUser,
  Bill,
  Branch,
  Category,
  DailySummary,
  DiningTable,
  FloorZone,
  MenuItem,
  ModifierGroup,
  Order,
  OrderItem,
  OrderItemStatus,
  PaymentMethod,
  PaymentRecordResult,
  PublicBranch,
  SessionDetail,
  ShiftReport,
  SplitType,
  Station,
  TenantInfo,
  TokenResponse,
  UserRole,
  CashShift,
  Printer,
  PrinterConnectionType,
  PrinterRole,
  PrintJob,
  PrintJobStatus,
  PrintJobType,
  KdsOrderItem,
  KdsTicket,
  BaseUnit,
  BranchStock,
  ExpenseCategory,
  ExpensePaymentMethod,
  Ingredient,
  IngredientUom,
  MenuProfitability,
  OperatingExpense,
  PnlDashboard,
  PurchaseOrder,
  RecipeTargetSummary,
  StockMovement,
  StockMovementType,
  Stocktake,
  Supplier,
  BranchHub,
  BranchHubRegisterResponse,
  SyncConflict,
  SyncConflictStatus,
  SyncMutationLog,
  SyncPullResponse,
  SyncPushRequest,
  SyncPushResponse,
} from "../types/pos";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(
  path: string,
  options: RequestInit & { skipAuth?: boolean; skipBranchHeader?: boolean } = {},
): Promise<T> {
  const { token, activeBranchId, apiBaseUrl, logout } = usePosStore.getState();
  const baseUrl = apiBaseUrl || "";
  const headers = new Headers(options.headers);
  if (!headers.has("Content-Type") && options.body) {
    headers.set("Content-Type", "application/json");
  }
  if (!options.skipAuth && token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (!options.skipAuth && !options.skipBranchHeader && activeBranchId) {
    headers.set("X-Branch-Id", activeBranchId);
  }

  const resp = await fetch(`${baseUrl}/api/v1${path}`, {
    ...options,
    headers,
  });

  if (resp.status === 401 && !options.skipAuth) {
    logout();
  }

  if (resp.status === 204) {
    return undefined as T;
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const detail =
      typeof data?.detail === "string"
        ? data.detail
        : Array.isArray(data?.detail)
          ? data.detail.map((d: { msg?: string }) => d.msg).join(", ")
          : `Request failed (${resp.status})`;
    throw new ApiError(resp.status, detail);
  }
  return data as T;
}

export const authApi = {
  getPublicBranches: (tenantSlug: string) =>
    request<PublicBranch[]>(
      `/auth/branches?tenant_slug=${encodeURIComponent(tenantSlug)}`,
      { skipAuth: true },
    ),
  loginEmail: (email: string, password: string) =>
    request<TokenResponse>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
      skipAuth: true,
    }),
  loginPin: (payload: {
    pin: string;
    branch_id?: string;
    tenant_slug?: string;
    branch_code?: string;
  }) =>
    request<TokenResponse>("/auth/pin-login", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    }),
  me: () => request<AuthUser>("/auth/me"),
};

export const tenantApi = {
  getCurrent: () => request<TenantInfo>("/tenants/current"),
  updateCurrent: (payload: {
    name?: string;
    tax_rate_default?: string;
    service_charge_default?: string;
  }) =>
    request<TenantInfo>("/tenants/current", {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
};

export const branchApi = {
  list: () => request<Branch[]>("/branches"),
  create: (payload: {
    name: string;
    code: string;
    address?: string | null;
    phone?: string | null;
  }) =>
    request<Branch>("/branches", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  update: (
    branchId: string,
    payload: { name?: string; address?: string | null; phone?: string | null; is_active?: boolean },
  ) =>
    request<Branch>(`/branches/${branchId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
};

export const staffApi = {
  list: () => request<AuthUser[]>("/staff"),
  create: (payload: {
    full_name: string;
    email?: string | null;
    password?: string | null;
    pin?: string | null;
    role: UserRole;
    branch_id?: string | null;
  }) =>
    request<AuthUser>("/staff", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  update: (
    userId: string,
    payload: {
      full_name?: string;
      pin?: string | null;
      role?: UserRole;
      branch_id?: string | null;
      is_active?: boolean;
    },
  ) =>
    request<AuthUser>(`/staff/${userId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
};

export const menuApi = {
  listCategories: (includeInactive = false) =>
    request<Category[]>(`/menu/categories?include_inactive=${includeInactive}`),
  createCategory: (payload: { name: string; sort_order: number; station: Station }) =>
    request<Category>("/menu/categories", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateCategory: (
    id: string,
    payload: { name?: string; sort_order?: number; station?: Station; is_active?: boolean },
  ) =>
    request<Category>(`/menu/categories/${id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  listModifierGroups: () => request<ModifierGroup[]>("/menu/modifier-groups"),
  createModifierGroup: (payload: {
    name: string;
    is_required: boolean;
    max_select: number;
    options: Array<{ name: string; price_delta: string }>;
  }) =>
    request<ModifierGroup>("/menu/modifier-groups", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listItems: (includeUnavailable = true) =>
    request<MenuItem[]>(`/menu/items?include_unavailable=${includeUnavailable}`),
  createItem: (payload: {
    category_id: string;
    name: string;
    price: string;
    description?: string | null;
    image_url?: string | null;
    is_available?: boolean;
    modifier_group_ids?: string[];
  }) =>
    request<MenuItem>("/menu/items", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateItem: (
    id: string,
    payload: {
      category_id?: string;
      name?: string;
      price?: string;
      description?: string | null;
      image_url?: string | null;
      is_available?: boolean;
      modifier_group_ids?: string[];
    },
  ) =>
    request<MenuItem>(`/menu/items/${id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
};

export const floorApi = {
  listZones: () => request<FloorZone[]>("/floor/zones"),
  createZone: (payload: { name: string; sort_order: number }) =>
    request<FloorZone>("/floor/zones", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  createTable: (payload: {
    floor_zone_id: string;
    name: string;
    capacity: number;
    pos_x: number;
    pos_y: number;
  }) =>
    request<DiningTable>("/floor/tables", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteTable: (tableId: string) =>
    request<void>(`/floor/tables/${tableId}`, { method: "DELETE" }),
};

export const sessionApi = {
  open: (tableId: string, guestCount: number, clientUuid?: string) =>
    request<SessionDetail>("/sessions/open", {
      method: "POST",
      body: JSON.stringify({
        table_id: tableId,
        guest_count: guestCount,
        ...(clientUuid ? { client_uuid: clientUuid } : {}),
      }),
    }),
  get: (sessionId: string) => request<SessionDetail>(`/sessions/${sessionId}`),
  transfer: (fromTableId: string, toTableId: string) =>
    request<SessionDetail>("/sessions/transfer", {
      method: "POST",
      body: JSON.stringify({ from_table_id: fromTableId, to_table_id: toTableId }),
    }),
  merge: (targetTableId: string, sourceTableId: string) =>
    request<SessionDetail>("/sessions/merge", {
      method: "POST",
      body: JSON.stringify({ target_table_id: targetTableId, source_table_id: sourceTableId }),
    }),
  requestBill: (sessionId: string) =>
    request<SessionDetail>(`/sessions/${sessionId}/request-bill`, { method: "POST" }),
};

export const orderApi = {
  create: (payload: {
    session_id: string;
    client_uuid: string;
    items: Array<{
      menu_item_id: string;
      quantity: number;
      notes: string | null;
      modifier_option_ids: string[];
    }>;
  }) =>
    request<Order>("/orders", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateItemStatus: (orderItemId: string, status: OrderItemStatus) =>
    request<OrderItem>(`/orders/items/${orderItemId}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),
  voidItem: (orderItemId: string, voidReason: string, restockInventory?: boolean) =>
    request<OrderItem>(`/orders/items/${orderItemId}/void`, {
      method: "POST",
      body: JSON.stringify({
        void_reason: voidReason,
        ...(restockInventory !== undefined ? { restock_inventory: restockInventory } : {}),
      }),
    }),
};

export const billApi = {
  generate: (payload: {
    session_id: string;
    split_type: SplitType;
    selected_items?: Array<{ order_item_id: string; quantity?: number }>;
    split_count?: number;
    discount_amount?: string;
    service_charge_rate?: string;
    tax_rate?: string;
    client_uuid?: string;
  }) =>
    request<Bill[]>("/bills/generate", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  voidBill: (billId: string) =>
    request<Bill>(`/bills/${billId}/void`, { method: "POST" }),
};

export const paymentApi = {
  create: (payload: {
    bill_id: string;
    method: PaymentMethod;
    amount: string;
    reference_no?: string | null;
    client_uuid: string;
  }) =>
    request<PaymentRecordResult>("/payments", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};

export const shiftApi = {
  getCurrent: () => request<ShiftReport | null>("/shifts/current"),
  list: () => request<CashShift[]>("/shifts"),
  open: (openingCash: string) =>
    request<ShiftReport>("/shifts/open", {
      method: "POST",
      body: JSON.stringify({ opening_cash: openingCash }),
    }),
  close: (shiftId: string, countedCash: string) =>
    request<ShiftReport>(`/shifts/${shiftId}/close`, {
      method: "POST",
      body: JSON.stringify({ counted_cash: countedCash }),
    }),
  dailySummary: (dateStr?: string) =>
    request<DailySummary>(
      dateStr ? `/shifts/daily-summary?date=${encodeURIComponent(dateStr)}` : "/shifts/daily-summary",
    ),
};

export const printerApi = {
  list: (activeOnly = false) =>
    request<Printer[]>(`/printers?active_only=${activeOnly}`),
  create: (payload: {
    name: string;
    connection_type: PrinterConnectionType;
    ip_address?: string | null;
    tcp_port?: number;
    bt_mac_address?: string | null;
    bt_device_name?: string | null;
    paper_width_mm: 58 | 80;
    role: PrinterRole;
    auto_cut: boolean;
    open_cash_drawer: boolean;
  }) =>
    request<Printer>("/printers", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  update: (
    printerId: string,
    payload: Partial<{
      name: string;
      connection_type: PrinterConnectionType;
      ip_address: string | null;
      tcp_port: number;
      bt_mac_address: string | null;
      bt_device_name: string | null;
      paper_width_mm: 58 | 80;
      role: PrinterRole;
      auto_cut: boolean;
      open_cash_drawer: boolean;
      is_active: boolean;
    }>,
  ) =>
    request<Printer>(`/printers/${printerId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  delete: (printerId: string) =>
    request<void>(`/printers/${printerId}`, { method: "DELETE" }),
};

export const printJobApi = {
  list: () => request<PrintJob[]>("/print-jobs"),
  create: (payload: {
    printer_id?: string | null;
    job_type: PrintJobType;
    reference_id: string;
    status: PrintJobStatus;
    error_message?: string | null;
    attempts?: number;
  }) =>
    request<PrintJob>("/print-jobs", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  update: (
    jobId: string,
    payload: { status: PrintJobStatus; error_message?: string | null; attempts?: number },
  ) =>
    request<PrintJob>(`/print-jobs/${jobId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
};

export const kdsApi = {
  listOrders: (station?: Station, includeBumped = false) => {
    const params = new URLSearchParams();
    if (station && station !== "NONE") params.set("station", station);
    params.set("include_bumped", String(includeBumped));
    return request<KdsTicket[]>(`/kds/orders?${params.toString()}`);
  },
  updateItemStatus: (orderItemId: string, status: OrderItemStatus) =>
    request<KdsOrderItem>(`/kds/items/${orderItemId}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),
  bumpOrder: (orderId: string, station?: Station) => {
    const query = station && station !== "NONE" ? `?station=${encodeURIComponent(station)}` : "";
    return request<KdsTicket>(`/kds/orders/${orderId}/bump${query}`, {
      method: "PATCH",
    });
  },
  recallOrder: (orderId: string, station?: Station) => {
    const query = station && station !== "NONE" ? `?station=${encodeURIComponent(station)}` : "";
    return request<KdsTicket>(`/kds/orders/${orderId}/recall${query}`, {
      method: "PATCH",
    });
  },
};

export const ingredientApi = {
  list: (includeInactive = false) =>
    request<Ingredient[]>(`/ingredients?include_inactive=${includeInactive}`),
  create: (payload: {
    name: string;
    sku?: string | null;
    category: string;
    base_unit: BaseUnit;
    low_stock_threshold: string;
    is_active?: boolean;
    uoms?: Array<{ unit_name: string; to_base_factor: string }>;
  }) =>
    request<Ingredient>("/ingredients", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  update: (
    ingredientId: string,
    payload: {
      name?: string;
      sku?: string | null;
      category?: string;
      low_stock_threshold?: string;
      is_active?: boolean;
    },
  ) =>
    request<Ingredient>(`/ingredients/${ingredientId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  addUom: (
    ingredientId: string,
    payload: { unit_name: string; to_base_factor: string },
  ) =>
    request<IngredientUom>(`/ingredients/${ingredientId}/uoms`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteUom: (ingredientId: string, uomId: string) =>
    request<void>(`/ingredients/${ingredientId}/uoms/${uomId}`, {
      method: "DELETE",
    }),
};

export const supplierApi = {
  list: () => request<Supplier[]>("/suppliers"),
  create: (payload: {
    name: string;
    phone?: string | null;
    address?: string | null;
    notes?: string | null;
  }) =>
    request<Supplier>("/suppliers", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  update: (
    supplierId: string,
    payload: {
      name?: string;
      phone?: string | null;
      address?: string | null;
      notes?: string | null;
      is_active?: boolean;
    },
  ) =>
    request<Supplier>(`/suppliers/${supplierId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
};

export const purchaseApi = {
  list: () => request<PurchaseOrder[]>("/purchases"),
  create: (payload: {
    supplier_id?: string | null;
    invoice_no?: string | null;
    receive_immediately: boolean;
    items: Array<{
      ingredient_id: string;
      input_qty: string;
      input_unit_name: string;
      to_base_factor: string;
      line_total_cost: string;
    }>;
  }) =>
    request<PurchaseOrder>("/purchases", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  receive: (poId: string) =>
    request<PurchaseOrder>(`/purchases/${poId}/receive`, {
      method: "POST",
    }),
};

export const recipeApi = {
  listAll: () => request<RecipeTargetSummary[]>("/recipes"),
  getMenuItem: (menuItemId: string) =>
    request<RecipeTargetSummary>(`/recipes/menu-items/${menuItemId}`),
  setMenuItem: (
    menuItemId: string,
    items: Array<{ ingredient_id: string; qty_base: string; yield_loss_pct: string }>,
  ) =>
    request<RecipeTargetSummary>(`/recipes/menu-items/${menuItemId}`, {
      method: "PUT",
      body: JSON.stringify({ items }),
    }),
  getModifierOption: (optionId: string) =>
    request<RecipeTargetSummary>(`/recipes/modifier-options/${optionId}`),
  setModifierOption: (
    optionId: string,
    items: Array<{ ingredient_id: string; qty_base: string; yield_loss_pct: string }>,
  ) =>
    request<RecipeTargetSummary>(`/recipes/modifier-options/${optionId}`, {
      method: "PUT",
      body: JSON.stringify({ items }),
    }),
};

export const inventoryApi = {
  listStock: () => request<BranchStock[]>("/inventory/stock"),
  listMovements: (ingredientId?: string, movementType?: StockMovementType) => {
    const params = new URLSearchParams();
    if (ingredientId) params.set("ingredient_id", ingredientId);
    if (movementType) params.set("movement_type", movementType);
    const qs = params.toString();
    return request<StockMovement[]>(`/inventory/movements${qs ? `?${qs}` : ""}`);
  },
  recordWastage: (payload: {
    ingredient_id: string;
    qty_base: string;
    reason: string;
  }) =>
    request<StockMovement>("/inventory/wastage", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listStocktakes: () => request<Stocktake[]>("/inventory/stocktakes"),
  createStocktake: (payload: {
    notes?: string | null;
    items: Array<{ ingredient_id: string; counted_qty: string }>;
  }) =>
    request<Stocktake>("/inventory/stocktakes", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  createTransfer: (payload: {
    from_branch_id?: string | null;
    to_branch_id: string;
    ingredient_id: string;
    qty_base: string;
    notes?: string | null;
  }) =>
    request<{ out_movement: StockMovement; in_movement: StockMovement }>(
      "/inventory/transfers",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
};

export const expenseApi = {
  listCategories: () => request<ExpenseCategory[]>("/expense-categories"),
  createCategory: (name: string) =>
    request<ExpenseCategory>("/expense-categories", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  list: (params?: { branchId?: string | null; startDate?: string; endDate?: string }) => {
    const q = new URLSearchParams();
    if (params?.branchId) q.set("branch_id", params.branchId);
    if (params?.startDate) q.set("start_date", params.startDate);
    if (params?.endDate) q.set("end_date", params.endDate);
    const qs = q.toString();
    return request<OperatingExpense[]>(`/expenses${qs ? `?${qs}` : ""}`, {
      skipBranchHeader: true,
    });
  },
  create: (payload: {
    category_id: string;
    amount: string;
    expense_date: string;
    payment_method: ExpensePaymentMethod;
    description: string;
    reference_no?: string | null;
  }) =>
    request<OperatingExpense>("/expenses", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  remove: (expenseId: string) =>
    request<void>(`/expenses/${expenseId}`, {
      method: "DELETE",
    }),
};

export const analyticsApi = {
  getPnl: (params: { startDate: string; endDate: string; branchId?: string | null }) => {
    const q = new URLSearchParams();
    q.set("start_date", params.startDate);
    q.set("end_date", params.endDate);
    if (params.branchId) q.set("branch_id", params.branchId);
    return request<PnlDashboard>(`/analytics/pnl?${q.toString()}`, {
      skipBranchHeader: true,
    });
  },
  getMenuProfitability: (params: {
    startDate: string;
    endDate: string;
    branchId?: string | null;
  }) => {
    const q = new URLSearchParams();
    q.set("start_date", params.startDate);
    q.set("end_date", params.endDate);
    if (params.branchId) q.set("branch_id", params.branchId);
    return request<MenuProfitability>(`/analytics/menu-profitability?${q.toString()}`, {
      skipBranchHeader: true,
    });
  },
};

export const syncApi = {
  pull: (since?: string | null) => {
    const q = since ? `?since=${encodeURIComponent(since)}` : "";
    return request<SyncPullResponse>(`/sync/pull${q}`);
  },
  push: (payload: SyncPushRequest) =>
    request<SyncPushResponse>("/sync/push", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listConflicts: (statusFilter?: SyncConflictStatus) => {
    const q = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : "";
    return request<SyncConflict[]>(`/sync/conflicts${q}`);
  },
  resolveConflict: (
    conflictId: string,
    payload: { resolution: "KEEP_LOCAL" | "KEEP_SERVER" | "DISMISS"; notes?: string | null },
  ) =>
    request<SyncConflict>(`/sync/conflicts/${conflictId}/resolve`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listMutations: () => request<SyncMutationLog[]>("/sync/mutations"),
};

export const hubApi = {
  list: () => request<BranchHub[]>("/hubs"),
  register: (hubName: string) =>
    request<BranchHubRegisterResponse>("/hubs/register", {
      method: "POST",
      body: JSON.stringify({ hub_name: hubName }),
    }),
  deactivate: (hubId: string) =>
    request<void>(`/hubs/${hubId}`, { method: "DELETE" }),
};
