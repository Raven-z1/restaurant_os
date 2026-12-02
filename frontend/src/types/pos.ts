export type UserRole =
  | "SUPER_ADMIN"
  | "OWNER"
  | "MANAGER"
  | "CASHIER"
  | "WAITER"
  | "KITCHEN";

export type Station = "KITCHEN" | "BAR" | "NONE";
export type TableStatus = "AVAILABLE" | "OCCUPIED" | "BILL_REQUESTED";
export type SessionStatus = "OPEN" | "CLOSED" | "MERGED";
export type OrderItemStatus = "PENDING" | "PREPARING" | "READY" | "SERVED" | "VOIDED";
export type BillStatus = "UNPAID" | "PARTIALLY_PAID" | "PAID" | "VOIDED";
export type SplitType = "FULL" | "BY_ITEM" | "EVENLY";
export type PaymentMethod = "CASH" | "KBZPAY" | "WAVEPAY" | "CARD";
export type ShiftStatus = "OPEN" | "CLOSED";

export interface AuthUser {
  id: string;
  tenant_id: string | null;
  branch_id: string | null;
  full_name: string;
  email: string | null;
  role: UserRole;
  is_active: boolean;
  created_at: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  user: AuthUser;
  tenant_name: string | null;
  tenant_slug: string | null;
  currency: string;
  tax_rate_default: string;
  service_charge_default: string;
}

export interface PublicBranch {
  id: string;
  name: string;
  code: string;
}

export interface Branch {
  id: string;
  tenant_id: string;
  name: string;
  code: string;
  address: string | null;
  phone: string | null;
  is_active: boolean;
  created_at: string;
}

export interface TenantInfo {
  id: string;
  name: string;
  slug: string;
  subscription_status: string;
  max_branches: number;
  tax_rate_default: string;
  service_charge_default: string;
  currency: string;
}

export interface Category {
  id: string;
  tenant_id: string;
  name: string;
  sort_order: number;
  station: Station;
  is_active: boolean;
  created_at: string;
}

export interface ModifierOption {
  id: string;
  tenant_id: string;
  modifier_group_id: string;
  name: string;
  price_delta: string;
}

export interface ModifierGroup {
  id: string;
  tenant_id: string;
  name: string;
  is_required: boolean;
  max_select: number;
  options: ModifierOption[];
}

export interface MenuItem {
  id: string;
  tenant_id: string;
  category_id: string;
  name: string;
  price: string;
  description: string | null;
  image_url: string | null;
  is_available: boolean;
  created_at: string;
  modifier_groups: ModifierGroup[];
}

export interface ActiveSessionSummary {
  id: string;
  status: SessionStatus;
  guest_count: number;
  opened_at: string;
  running_total: string;
}

export interface DiningTable {
  id: string;
  tenant_id: string;
  branch_id: string;
  floor_zone_id: string;
  name: string;
  capacity: number;
  pos_x: number;
  pos_y: number;
  status: TableStatus;
  active_session_id: string | null;
  session_summary: ActiveSessionSummary | null;
}

export interface FloorZone {
  id: string;
  tenant_id: string;
  branch_id: string;
  name: string;
  sort_order: number;
  tables: DiningTable[];
}

export interface OrderItemModifier {
  id: string;
  modifier_name_snapshot: string;
  price_delta_snapshot: string;
}

export interface OrderItem {
  id: string;
  order_id: string;
  menu_item_id: string;
  item_name_snapshot: string;
  unit_price_snapshot: string;
  quantity: number;
  notes: string | null;
  status: OrderItemStatus;
  void_reason: string | null;
  voided_by: string | null;
  voided_at: string | null;
  created_at: string;
  modifiers: OrderItemModifier[];
}

export interface Order {
  id: string;
  tenant_id: string;
  branch_id: string;
  session_id: string;
  client_uuid: string | null;
  order_number: string;
  created_by: string;
  created_at: string;
  items: OrderItem[];
}

export interface BillItem {
  id: string;
  bill_id: string;
  order_item_id: string | null;
  description: string;
  quantity: number;
  line_total: string;
}

export interface Payment {
  id: string;
  tenant_id: string;
  branch_id: string;
  bill_id: string;
  shift_id: string | null;
  client_uuid: string | null;
  method: PaymentMethod;
  amount: string;
  reference_no: string | null;
  received_by: string;
  created_at: string;
}

export interface Bill {
  id: string;
  tenant_id: string;
  branch_id: string;
  session_id: string;
  client_uuid?: string | null;
  bill_number: string;
  subtotal: string;
  discount_amount: string;
  service_charge: string;
  tax_amount: string;
  grand_total: string;
  paid_total: string;
  balance_due: string;
  status: BillStatus;
  split_type: SplitType;
  created_at: string;
  paid_at: string | null;
  items: BillItem[];
  payments: Payment[];
}

export interface SessionDetail {
  id: string;
  tenant_id: string;
  branch_id: string;
  client_uuid?: string | null;
  status: SessionStatus;
  guest_count: number;
  opened_by: string;
  opened_at: string;
  closed_at: string | null;
  tables: DiningTable[];
  orders: Order[];
  bills: Bill[];
  items_subtotal: string;
  unbilled_subtotal: string;
}

export interface PaymentRecordResult {
  payment: Payment;
  bill: Bill;
  session_closed: boolean;
}

export interface CashShift {
  id: string;
  tenant_id: string;
  branch_id: string;
  opened_by: string;
  closed_by: string | null;
  opening_cash: string;
  expected_cash: string;
  counted_cash: string | null;
  variance: string | null;
  total_kbzpay: string;
  total_wavepay: string;
  total_card: string;
  status: ShiftStatus;
  opened_at: string;
  closed_at: string | null;
}

export interface ShiftReport {
  shift: CashShift;
  cash_sales: string;
  kbzpay_sales: string;
  wavepay_sales: string;
  card_sales: string;
  total_sales: string;
  payment_count: number;
  voided_item_count: number;
}

export interface DailySummary {
  date_yangon: string;
  branch_id: string;
  total_sales: string;
  cash_sales: string;
  kbzpay_sales: string;
  wavepay_sales: string;
  card_sales: string;
  paid_bill_count: number;
  payment_count: number;
  voided_item_count: number;
}

export interface CartItem {
  cartId: string;
  menuItem: MenuItem;
  quantity: number;
  notes: string;
  modifiers: ModifierOption[];
}

export type PrinterConnectionType = "LAN_TCP" | "BLUETOOTH_SPP";
export type PrinterRole = "RECEIPT" | "KITCHEN" | "BAR" | "ALL_KOT";
export type PrintJobType = "KOT" | "VOID_KOT" | "RECEIPT" | "Z_REPORT";
export type PrintJobStatus = "PENDING" | "SENT" | "FAILED";

export interface Printer {
  id: string;
  tenant_id: string;
  branch_id: string;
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
  created_at: string;
}

export interface PrintJob {
  id: string;
  tenant_id: string;
  branch_id: string;
  printer_id: string | null;
  job_type: PrintJobType;
  reference_id: string;
  status: PrintJobStatus;
  error_message: string | null;
  attempts: number;
  created_by: string;
  created_at: string;
}

export interface KdsOrderItem {
  id: string;
  order_id: string;
  menu_item_id: string;
  item_name_snapshot: string;
  quantity: number;
  notes: string | null;
  status: OrderItemStatus;
  station: Station;
  void_reason: string | null;
  voided_at: string | null;
  modifiers: OrderItemModifier[];
}

export interface KdsTicket {
  order_id: string;
  order_number: string;
  session_id: string;
  table_names: string[];
  waiter_name: string;
  created_at: string;
  items: KdsOrderItem[];
}

export type BaseUnit = "g" | "ml" | "pcs";

export type StockMovementType =
  | "PURCHASE_IN"
  | "SALE_DEDUCTION"
  | "VOID_RETURN"
  | "WASTAGE"
  | "STOCKTAKE_ADJ"
  | "TRANSFER_OUT"
  | "TRANSFER_IN";

export type PurchaseOrderStatus = "DRAFT" | "RECEIVED" | "CANCELLED";

export type ExpensePaymentMethod = "CASH" | "KBZPAY" | "WAVEPAY" | "BANK";

export interface IngredientUom {
  id: string;
  tenant_id: string;
  ingredient_id: string;
  unit_name: string;
  to_base_factor: string;
}

export interface Ingredient {
  id: string;
  tenant_id: string;
  name: string;
  sku: string | null;
  category: string;
  base_unit: BaseUnit;
  low_stock_threshold: string;
  is_active: boolean;
  created_at: string;
  uoms: IngredientUom[];
}

export interface BranchStock {
  ingredient_id: string;
  ingredient_name: string;
  sku: string | null;
  category: string;
  base_unit: BaseUnit;
  low_stock_threshold: string;
  on_hand_qty: string;
  avg_unit_cost: string;
  stock_value: string;
  is_low_stock: boolean;
  is_negative: boolean;
  updated_at: string | null;
  uoms: IngredientUom[];
}

export interface StockMovement {
  id: string;
  tenant_id: string;
  branch_id: string;
  ingredient_id: string;
  ingredient_name: string | null;
  base_unit: BaseUnit | null;
  movement_type: StockMovementType;
  qty_delta: string;
  unit_cost_snapshot: string;
  total_cost: string;
  reference_type: string | null;
  reference_id: string | null;
  reason: string | null;
  created_by: string;
  created_at: string;
}

export interface StocktakeItem {
  id: string;
  ingredient_id: string;
  ingredient_name: string | null;
  base_unit: BaseUnit | null;
  system_qty: string;
  counted_qty: string;
  variance_qty: string;
  variance_cost: string;
}

export interface Stocktake {
  id: string;
  tenant_id: string;
  branch_id: string;
  notes: string | null;
  created_by: string;
  created_at: string;
  items: StocktakeItem[];
}

export interface Supplier {
  id: string;
  tenant_id: string;
  name: string;
  phone: string | null;
  address: string | null;
  notes: string | null;
  is_active: boolean;
  created_at: string;
}

export interface PurchaseOrderItem {
  id: string;
  purchase_order_id: string;
  ingredient_id: string;
  ingredient_name: string | null;
  base_unit: BaseUnit | null;
  input_qty: string;
  input_unit_name: string;
  to_base_factor: string;
  base_qty: string;
  line_total_cost: string;
  unit_cost_per_base: string;
}

export interface PurchaseOrder {
  id: string;
  tenant_id: string;
  branch_id: string;
  supplier_id: string | null;
  supplier_name: string | null;
  invoice_no: string | null;
  status: PurchaseOrderStatus;
  total_amount: string;
  received_at: string | null;
  created_by: string;
  created_at: string;
  items: PurchaseOrderItem[];
}

export interface RecipeItem {
  id: string;
  ingredient_id: string;
  ingredient_name: string;
  base_unit: BaseUnit;
  qty_base: string;
  yield_loss_pct: string;
  effective_qty_base: string;
  avg_unit_cost: string;
  line_cost: string;
}

export interface RecipeTargetSummary {
  target_type: "MENU_ITEM" | "MODIFIER_OPTION";
  target_id: string;
  target_name: string;
  selling_price: string;
  total_cost: string;
  food_cost_pct: string;
  items: RecipeItem[];
}

export interface ExpenseCategory {
  id: string;
  tenant_id: string;
  name: string;
}

export interface OperatingExpense {
  id: string;
  tenant_id: string;
  branch_id: string;
  category_id: string;
  category_name: string | null;
  amount: string;
  expense_date: string;
  payment_method: ExpensePaymentMethod;
  description: string;
  reference_no: string | null;
  created_by: string;
  created_at: string;
}

export interface ExpenseCategoryBreakdown {
  category_id: string;
  category_name: string;
  total_amount: string;
}

export interface PnlMetrics {
  branch_id: string | null;
  branch_name: string | null;
  gross_sales: string;
  total_discounts: string;
  net_sales: string;
  tax_collected: string;
  service_charge_collected: string;
  cogs: string;
  wastage_and_shrinkage: string;
  total_food_cost: string;
  food_cost_pct: string;
  gross_profit: string;
  gross_margin_pct: string;
  total_operating_expenses: string;
  operating_expenses_by_category: ExpenseCategoryBreakdown[];
  net_profit: string;
  net_margin_pct: string;
  paid_bill_count: number;
}

export interface PnlDashboard {
  start_date: string;
  end_date: string;
  consolidated: PnlMetrics;
  branches: PnlMetrics[];
}

export type ProfitabilityClassification =
  | "STAR"
  | "HIGH_VOLUME"
  | "HIGH_MARGIN"
  | "LOW_MARGIN";

export interface MenuProfitabilityRow {
  menu_item_id: string;
  item_name: string;
  qty_sold: number;
  revenue: string;
  total_cogs: string;
  gross_profit: string;
  food_cost_pct: string;
  margin_pct: string;
  classification: ProfitabilityClassification;
}

export interface MenuProfitability {
  start_date: string;
  end_date: string;
  items: MenuProfitabilityRow[];
}

export type SyncEntityType =
  | "SESSION"
  | "ORDER"
  | "ORDER_ITEM_VOID"
  | "BILL"
  | "PAYMENT"
  | "SHIFT";

export type SyncMutationStatus =
  | "APPLIED"
  | "DUPLICATE"
  | "MERGED"
  | "APPLIED_WITH_NOTICE"
  | "CONFLICT"
  | "FAILED";

export type SyncConflictCode =
  | "BILL_ALREADY_PAID"
  | "SESSION_CLOSED"
  | "ITEM_ALREADY_VOIDED"
  | "SHIFT_MISMATCH";

export type SyncConflictStatus =
  | "OPEN"
  | "RESOLVED_KEEP_LOCAL"
  | "RESOLVED_KEEP_SERVER"
  | "DISMISSED";

export interface OfflineStaffPin {
  user_id: string;
  full_name: string;
  role: UserRole;
  offline_pin_verifier: string;
}

export interface SyncPullResponse {
  server_time: string;
  full_snapshot: boolean;
  delta: {
    categories: Category[];
    menu_items: MenuItem[];
    modifier_groups: ModifierGroup[];
    modifier_options: ModifierOption[];
    floor_zones: FloorZone[];
    dining_tables: DiningTable[];
    printers: Printer[];
    open_sessions: SessionDetail[];
    open_orders: Order[];
    active_staff_pins: OfflineStaffPin[];
  };
}

export interface SyncMutationPushItem {
  mutation_id: string;
  entity_type: SyncEntityType;
  action: string;
  client_uuid: string;
  payload: Record<string, unknown>;
  device_created_at: string;
  actor_user_id?: string | null;
}

export interface SyncPushRequest {
  device_id: string;
  mutations: SyncMutationPushItem[];
}

export interface SyncMutationResult {
  mutation_id: string;
  status: SyncMutationStatus;
  server_entity_id: string | null;
  client_uuid: string | null;
  conflict_id: string | null;
  resolution_note: string | null;
}

export interface SyncPushResponse {
  server_time: string;
  results: SyncMutationResult[];
  id_map: Record<string, string>;
}

export interface SyncConflict {
  id: string;
  tenant_id: string;
  branch_id: string;
  device_id: string;
  mutation_id: string;
  entity_type: string;
  client_uuid: string;
  conflict_code: SyncConflictCode;
  local_payload: Record<string, unknown>;
  server_snapshot: Record<string, unknown>;
  status: SyncConflictStatus;
  resolved_by: string | null;
  resolved_at: string | null;
  notes: string | null;
  created_at: string;
}

export interface SyncMutationLog {
  id: string;
  tenant_id: string;
  branch_id: string;
  device_id: string;
  mutation_id: string;
  entity_type: SyncEntityType;
  action: string;
  status: SyncMutationStatus;
  server_entity_id: string | null;
  client_uuid: string | null;
  resolution_note: string | null;
  device_created_at: string;
  processed_at: string;
}

export interface BranchHub {
  id: string;
  tenant_id: string;
  branch_id: string;
  hub_name: string;
  last_seen_at: string | null;
  last_pull_cursor: string | null;
  is_active: boolean;
  created_at: string;
}

export interface BranchHubRegisterResponse {
  hub: BranchHub;
  hub_token: string;
}
