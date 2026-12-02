from datetime import datetime
from decimal import Decimal
from typing import Any, Literal
import uuid

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import (
    PrinterConnectionType,
    PrinterRole,
    Station,
    SyncConflictCode,
    SyncConflictStatus,
    SyncEntityType,
    SyncMutationStatus,
    TableStatus,
    UserRole,
)
from app.schemas.pos import OrderOut, SessionDetailOut


class OfflineStaffPinOut(BaseModel):
    user_id: uuid.UUID
    full_name: str
    role: UserRole
    offline_pin_verifier: str


class SyncCategoryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    name: str
    sort_order: int
    station: Station
    is_active: bool
    created_at: datetime
    updated_at: datetime
    version: int


class SyncModifierOptionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    modifier_group_id: uuid.UUID
    name: str
    price_delta: Decimal
    updated_at: datetime
    version: int


class SyncModifierGroupOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    name: str
    is_required: bool
    max_select: int
    updated_at: datetime
    version: int
    options: list[SyncModifierOptionOut] = Field(default_factory=list)


class SyncMenuItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    category_id: uuid.UUID
    name: str
    price: Decimal
    description: str | None
    image_url: str | None
    is_available: bool
    created_at: datetime
    updated_at: datetime
    version: int
    modifier_groups: list[SyncModifierGroupOut] = Field(default_factory=list)


class SyncFloorZoneOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    name: str
    sort_order: int


class SyncDiningTableOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    floor_zone_id: uuid.UUID
    name: str
    capacity: int
    pos_x: int
    pos_y: int
    status: TableStatus
    active_session_id: uuid.UUID | None
    updated_at: datetime
    version: int


class SyncPrinterOut(BaseModel):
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
    updated_at: datetime
    version: int


class SyncDeltaPayload(BaseModel):
    categories: list[SyncCategoryOut] = Field(default_factory=list)
    menu_items: list[SyncMenuItemOut] = Field(default_factory=list)
    modifier_groups: list[SyncModifierGroupOut] = Field(default_factory=list)
    modifier_options: list[SyncModifierOptionOut] = Field(default_factory=list)
    floor_zones: list[SyncFloorZoneOut] = Field(default_factory=list)
    dining_tables: list[SyncDiningTableOut] = Field(default_factory=list)
    printers: list[SyncPrinterOut] = Field(default_factory=list)
    open_sessions: list[SessionDetailOut] = Field(default_factory=list)
    open_orders: list[OrderOut] = Field(default_factory=list)
    active_staff_pins: list[OfflineStaffPinOut] = Field(default_factory=list)


class SyncPullResponse(BaseModel):
    server_time: datetime
    full_snapshot: bool
    delta: SyncDeltaPayload


class SyncMutationItem(BaseModel):
    mutation_id: uuid.UUID
    entity_type: SyncEntityType
    action: str = Field(min_length=1, max_length=64)
    client_uuid: uuid.UUID
    payload: dict[str, Any] = Field(default_factory=dict)
    device_created_at: datetime
    actor_user_id: uuid.UUID | None = None


class SyncPushRequest(BaseModel):
    device_id: str = Field(min_length=1, max_length=120)
    mutations: list[SyncMutationItem] = Field(min_length=1, max_length=100)


class SyncMutationResultOut(BaseModel):
    mutation_id: uuid.UUID
    status: SyncMutationStatus
    server_entity_id: uuid.UUID | None = None
    client_uuid: uuid.UUID | None = None
    conflict_id: uuid.UUID | None = None
    resolution_note: str | None = None


class SyncPushResponse(BaseModel):
    server_time: datetime
    results: list[SyncMutationResultOut] = Field(default_factory=list)
    id_map: dict[str, str] = Field(default_factory=dict)


class SyncConflictOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    device_id: str
    mutation_id: uuid.UUID
    entity_type: str
    client_uuid: uuid.UUID
    conflict_code: SyncConflictCode
    local_payload: dict[str, Any]
    server_snapshot: dict[str, Any]
    status: SyncConflictStatus
    resolved_by: uuid.UUID | None
    resolved_at: datetime | None
    notes: str | None
    created_at: datetime


class SyncConflictResolveRequest(BaseModel):
    resolution: Literal["KEEP_LOCAL", "KEEP_SERVER", "DISMISS"]
    notes: str | None = Field(default=None, max_length=500)


class SyncMutationLogOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    device_id: str
    mutation_id: uuid.UUID
    entity_type: SyncEntityType
    action: str
    status: SyncMutationStatus
    server_entity_id: uuid.UUID | None
    client_uuid: uuid.UUID | None
    resolution_note: str | None
    device_created_at: datetime
    processed_at: datetime


class BranchHubRegisterRequest(BaseModel):
    hub_name: str = Field(min_length=2, max_length=120)


class BranchHubOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    hub_name: str
    last_seen_at: datetime | None
    last_pull_cursor: datetime | None
    is_active: bool
    created_at: datetime


class BranchHubRegisterResponse(BaseModel):
    hub: BranchHubOut
    hub_token: str
