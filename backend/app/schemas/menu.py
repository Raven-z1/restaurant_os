from datetime import datetime
from decimal import Decimal
import uuid

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import Station


class CategoryCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    sort_order: int = 0
    station: Station = Station.KITCHEN
    is_active: bool = True


class CategoryUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    sort_order: int | None = None
    station: Station | None = None
    is_active: bool | None = None


class CategoryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    name: str
    sort_order: int
    station: Station
    is_active: bool
    created_at: datetime


class ModifierOptionCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    price_delta: Decimal = Field(default=Decimal("0.00"), ge=0)


class ModifierOptionUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    price_delta: Decimal | None = Field(default=None, ge=0)


class ModifierOptionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    modifier_group_id: uuid.UUID
    name: str
    price_delta: Decimal


class ModifierGroupCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    is_required: bool = False
    max_select: int = Field(default=1, ge=1, le=20)
    options: list[ModifierOptionCreate] = Field(default_factory=list)


class ModifierGroupUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    is_required: bool | None = None
    max_select: int | None = Field(default=None, ge=1, le=20)


class ModifierGroupOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    name: str
    is_required: bool
    max_select: int
    options: list[ModifierOptionOut] = Field(default_factory=list)


class MenuItemCreate(BaseModel):
    category_id: uuid.UUID
    name: str = Field(min_length=1, max_length=255)
    price: Decimal = Field(ge=0)
    description: str | None = None
    image_url: str | None = Field(default=None, max_length=500)
    is_available: bool = True
    modifier_group_ids: list[uuid.UUID] = Field(default_factory=list)


class MenuItemUpdate(BaseModel):
    category_id: uuid.UUID | None = None
    name: str | None = Field(default=None, min_length=1, max_length=255)
    price: Decimal | None = Field(default=None, ge=0)
    description: str | None = None
    image_url: str | None = Field(default=None, max_length=500)
    is_available: bool | None = None
    modifier_group_ids: list[uuid.UUID] | None = None


class MenuItemOut(BaseModel):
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
    modifier_groups: list[ModifierGroupOut] = Field(default_factory=list)
