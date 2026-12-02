from datetime import datetime
from decimal import Decimal
import uuid

from pydantic import BaseModel, ConfigDict, EmailStr, Field

from app.models.enums import SubscriptionStatus, UserRole


class EmailLoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=4, max_length=128)


class PinLoginRequest(BaseModel):
    pin: str = Field(pattern=r"^\d{4}$")
    branch_id: uuid.UUID | None = None
    tenant_slug: str | None = Field(default=None, min_length=2, max_length=120)
    branch_code: str | None = Field(default=None, min_length=1, max_length=50)


class SwitchBranchRequest(BaseModel):
    branch_id: uuid.UUID


class AuthUserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID | None
    branch_id: uuid.UUID | None
    full_name: str
    email: str | None
    role: UserRole
    is_active: bool
    created_at: datetime


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: AuthUserOut
    tenant_name: str | None = None
    tenant_slug: str | None = None
    currency: str = "MMK"
    tax_rate_default: Decimal = Decimal("5.00")
    service_charge_default: Decimal = Decimal("10.00")


class PublicBranchOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str
    code: str


class TenantCreate(BaseModel):
    name: str = Field(min_length=2, max_length=255)
    slug: str = Field(min_length=2, max_length=120, pattern=r"^[a-z0-9-]+$")
    subscription_status: SubscriptionStatus = SubscriptionStatus.ACTIVE
    max_branches: int = Field(default=5, ge=1, le=100)
    tax_rate_default: Decimal = Field(default=Decimal("5.00"), ge=0, le=100)
    service_charge_default: Decimal = Field(default=Decimal("10.00"), ge=0, le=100)
    currency: str = Field(default="MMK", min_length=3, max_length=10)


class TenantUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=255)
    tax_rate_default: Decimal | None = Field(default=None, ge=0, le=100)
    service_charge_default: Decimal | None = Field(default=None, ge=0, le=100)
    currency: str | None = Field(default=None, min_length=3, max_length=10)


class TenantOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str
    slug: str
    subscription_status: SubscriptionStatus
    max_branches: int
    tax_rate_default: Decimal
    service_charge_default: Decimal
    currency: str
    created_at: datetime
    updated_at: datetime


class BranchCreate(BaseModel):
    name: str = Field(min_length=2, max_length=255)
    code: str = Field(min_length=1, max_length=50)
    address: str | None = None
    phone: str | None = Field(default=None, max_length=50)
    is_active: bool = True


class BranchUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=255)
    code: str | None = Field(default=None, min_length=1, max_length=50)
    address: str | None = None
    phone: str | None = Field(default=None, max_length=50)
    is_active: bool | None = None


class BranchOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    name: str
    code: str
    address: str | None
    phone: str | None
    is_active: bool
    created_at: datetime


class StaffCreate(BaseModel):
    full_name: str = Field(min_length=2, max_length=255)
    email: EmailStr | None = None
    password: str | None = Field(default=None, min_length=6, max_length=128)
    pin: str | None = Field(default=None, pattern=r"^\d{4}$")
    role: UserRole
    branch_id: uuid.UUID | None = None
    is_active: bool = True


class StaffUpdate(BaseModel):
    full_name: str | None = Field(default=None, min_length=2, max_length=255)
    email: EmailStr | None = None
    password: str | None = Field(default=None, min_length=6, max_length=128)
    pin: str | None = Field(default=None, pattern=r"^\d{4}$")
    role: UserRole | None = None
    branch_id: uuid.UUID | None = None
    is_active: bool | None = None
