from enum import StrEnum


class SubscriptionStatus(StrEnum):
    ACTIVE = "ACTIVE"
    TRIAL = "TRIAL"
    SUSPENDED = "SUSPENDED"
    CANCELLED = "CANCELLED"


class UserRole(StrEnum):
    SUPER_ADMIN = "SUPER_ADMIN"
    OWNER = "OWNER"
    MANAGER = "MANAGER"
    CASHIER = "CASHIER"
    WAITER = "WAITER"
    KITCHEN = "KITCHEN"


class Station(StrEnum):
    KITCHEN = "KITCHEN"
    BAR = "BAR"
    NONE = "NONE"


class TableStatus(StrEnum):
    AVAILABLE = "AVAILABLE"
    OCCUPIED = "OCCUPIED"
    BILL_REQUESTED = "BILL_REQUESTED"


class SessionStatus(StrEnum):
    OPEN = "OPEN"
    CLOSED = "CLOSED"
    MERGED = "MERGED"


class OrderItemStatus(StrEnum):
    PENDING = "PENDING"
    PREPARING = "PREPARING"
    READY = "READY"
    SERVED = "SERVED"
    VOIDED = "VOIDED"


class BillStatus(StrEnum):
    UNPAID = "UNPAID"
    PARTIALLY_PAID = "PARTIALLY_PAID"
    PAID = "PAID"
    VOIDED = "VOIDED"


class SplitType(StrEnum):
    FULL = "FULL"
    BY_ITEM = "BY_ITEM"
    EVENLY = "EVENLY"


class PaymentMethod(StrEnum):
    CASH = "CASH"
    KBZPAY = "KBZPAY"
    WAVEPAY = "WAVEPAY"
    CARD = "CARD"


class ShiftStatus(StrEnum):
    OPEN = "OPEN"
    CLOSED = "CLOSED"


class PrinterConnectionType(StrEnum):
    LAN_TCP = "LAN_TCP"
    BLUETOOTH_SPP = "BLUETOOTH_SPP"


class PrinterRole(StrEnum):
    RECEIPT = "RECEIPT"
    KITCHEN = "KITCHEN"
    BAR = "BAR"
    ALL_KOT = "ALL_KOT"


class PrintJobType(StrEnum):
    KOT = "KOT"
    VOID_KOT = "VOID_KOT"
    RECEIPT = "RECEIPT"
    Z_REPORT = "Z_REPORT"


class PrintJobStatus(StrEnum):
    PENDING = "PENDING"
    SENT = "SENT"
    FAILED = "FAILED"


class BaseUnit(StrEnum):
    G = "g"
    ML = "ml"
    PCS = "pcs"


class StockMovementType(StrEnum):
    PURCHASE_IN = "PURCHASE_IN"
    SALE_DEDUCTION = "SALE_DEDUCTION"
    VOID_RETURN = "VOID_RETURN"
    WASTAGE = "WASTAGE"
    STOCKTAKE_ADJ = "STOCKTAKE_ADJ"
    TRANSFER_OUT = "TRANSFER_OUT"
    TRANSFER_IN = "TRANSFER_IN"


class PurchaseOrderStatus(StrEnum):
    DRAFT = "DRAFT"
    RECEIVED = "RECEIVED"
    CANCELLED = "CANCELLED"


class ExpensePaymentMethod(StrEnum):
    CASH = "CASH"
    KBZPAY = "KBZPAY"
    WAVEPAY = "WAVEPAY"
    BANK = "BANK"


class SyncEntityType(StrEnum):
    SESSION = "SESSION"
    ORDER = "ORDER"
    ORDER_ITEM_VOID = "ORDER_ITEM_VOID"
    BILL = "BILL"
    PAYMENT = "PAYMENT"
    SHIFT = "SHIFT"


class SyncMutationStatus(StrEnum):
    APPLIED = "APPLIED"
    DUPLICATE = "DUPLICATE"
    MERGED = "MERGED"
    APPLIED_WITH_NOTICE = "APPLIED_WITH_NOTICE"
    CONFLICT = "CONFLICT"
    FAILED = "FAILED"


class SyncConflictCode(StrEnum):
    BILL_ALREADY_PAID = "BILL_ALREADY_PAID"
    SESSION_CLOSED = "SESSION_CLOSED"
    ITEM_ALREADY_VOIDED = "ITEM_ALREADY_VOIDED"
    SHIFT_MISMATCH = "SHIFT_MISMATCH"


class SyncConflictStatus(StrEnum):
    OPEN = "OPEN"
    RESOLVED_KEEP_LOCAL = "RESOLVED_KEEP_LOCAL"
    RESOLVED_KEEP_SERVER = "RESOLVED_KEEP_SERVER"
    DISMISSED = "DISMISSED"
