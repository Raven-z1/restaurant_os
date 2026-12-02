from datetime import datetime
from typing import Literal
import uuid

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.models.enums import (
    OrderItemStatus,
    PrintJobStatus,
    PrintJobType,
    PrinterConnectionType,
    PrinterRole,
    Station,
)
from app.schemas.pos import OrderItemModifierOut


class PrinterCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    connection_type: PrinterConnectionType
    ip_address: str | None = Field(default=None, max_length=64)
    tcp_port: int = Field(default=9100, ge=1, le=65535)
    bt_mac_address: str | None = Field(default=None, max_length=64)
    bt_device_name: str | None = Field(default=None, max_length=120)
    paper_width_mm: Literal[58, 80] = 80
    role: PrinterRole
    auto_cut: bool = True
    open_cash_drawer: bool = False
    is_active: bool = True

    @model_validator(mode="after")
    def validate_connection_fields(self) -> "PrinterCreate":
        if self.connection_type == PrinterConnectionType.LAN_TCP and not (
            self.ip_address and self.ip_address.strip()
        ):
            raise ValueError("ip_address is required for LAN_TCP printers")
        if self.connection_type == PrinterConnectionType.BLUETOOTH_SPP and not (
            self.bt_mac_address and self.bt_mac_address.strip()
        ):
            raise ValueError("bt_mac_address is required for BLUETOOTH_SPP printers")
        return self


class PrinterUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    connection_type: PrinterConnectionType | None = None
    ip_address: str | None = Field(default=None, max_length=64)
    tcp_port: int | None = Field(default=None, ge=1, le=65535)
    bt_mac_address: str | None = Field(default=None, max_length=64)
    bt_device_name: str | None = Field(default=None, max_length=120)
    paper_width_mm: Literal[58, 80] | None = None
    role: PrinterRole | None = None
    auto_cut: bool | None = None
    open_cash_drawer: bool | None = None
    is_active: bool | None = None


class PrinterOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    name: str
    connection_type: PrinterConnectionType
    ip_address: str | None
    tcp_port: int
    bt_mac_address: str | None
    bt_device_name: str | None
    paper_width_mm: int
    role: PrinterRole
    auto_cut: bool
    open_cash_drawer: bool
    is_active: bool
    created_at: datetime


class PrintJobCreate(BaseModel):
    printer_id: uuid.UUID | None = None
    job_type: PrintJobType
    reference_id: uuid.UUID
    status: PrintJobStatus = PrintJobStatus.PENDING
    error_message: str | None = None
    attempts: int = Field(default=1, ge=1)


class PrintJobUpdate(BaseModel):
    status: PrintJobStatus
    error_message: str | None = None
    attempts: int | None = Field(default=None, ge=1)


class PrintJobOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    printer_id: uuid.UUID | None
    job_type: PrintJobType
    reference_id: uuid.UUID
    status: PrintJobStatus
    error_message: str | None
    attempts: int
    created_by: uuid.UUID
    created_at: datetime


class KdsOrderItemOut(BaseModel):
    id: uuid.UUID
    order_id: uuid.UUID
    menu_item_id: uuid.UUID
    item_name_snapshot: str
    quantity: int
    notes: str | None
    status: OrderItemStatus
    station: Station
    void_reason: str | None
    voided_at: datetime | None
    modifiers: list[OrderItemModifierOut] = Field(default_factory=list)


class KdsTicketOut(BaseModel):
    order_id: uuid.UUID
    order_number: str
    session_id: uuid.UUID
    table_names: list[str]
    waiter_name: str
    created_at: datetime
    items: list[KdsOrderItemOut] = Field(default_factory=list)


class KdsStationBody(BaseModel):
    station: Station | None = None
