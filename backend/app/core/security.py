from datetime import UTC, datetime, timedelta
import hashlib
from typing import Any
import uuid

import jwt
from passlib.context import CryptContext

from app.core.config import settings

pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")


def hash_hub_token(raw_token: str) -> str:
    """Return deterministic SHA-256 hex digest for a raw Local LAN Hub token."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def compute_offline_pin_verifier(branch_id: uuid.UUID, pin: str) -> str:
    """Return branch-salted SHA-256 digest used solely for offline UI operator switching."""
    return hashlib.sha256(f"{branch_id}:{pin}".encode("utf-8")).hexdigest()


def hash_secret(plain_secret: str) -> str:
    """Hash a password or 4-digit PIN using bcrypt."""
    return pwd_context.hash(plain_secret)


def verify_secret(plain_secret: str, hashed_secret: str | None) -> bool:
    """Verify a plaintext password or PIN against a bcrypt hash."""
    if not hashed_secret:
        return False
    return pwd_context.verify(plain_secret, hashed_secret)


def create_access_token(
    *,
    user_id: uuid.UUID,
    tenant_id: uuid.UUID | None,
    branch_id: uuid.UUID | None,
    role: str,
    expires_delta: timedelta | None = None,
) -> str:
    """Create a signed JWT containing multi-tenant identity claims."""
    now = datetime.now(UTC)
    expire = now + (
        expires_delta
        if expires_delta is not None
        else timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    )
    payload: dict[str, Any] = {
        "sub": str(user_id),
        "tenant_id": str(tenant_id) if tenant_id else None,
        "branch_id": str(branch_id) if branch_id else None,
        "role": role,
        "iat": int(now.timestamp()),
        "exp": int(expire.timestamp()),
    }
    return jwt.encode(payload, settings.JWT_SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


def decode_access_token(token: str) -> dict[str, Any]:
    """Decode and validate a JWT access token."""
    return jwt.decode(
        token,
        settings.JWT_SECRET_KEY,
        algorithms=[settings.JWT_ALGORITHM],
    )
