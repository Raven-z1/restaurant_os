from decimal import Decimal
import uuid

from sqlalchemy import MetaData, Numeric
from sqlalchemy.orm import DeclarativeBase, mapped_column


NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}

MoneyNumeric = Numeric(12, 2)
FinanceMoneyNumeric = Numeric(14, 2)
QtyNumeric = Numeric(14, 4)
PctNumeric = Numeric(5, 2)
ZERO_MONEY = Decimal("0.00")
ZERO_QTY = Decimal("0.0000")


class Base(DeclarativeBase):
    """Base SQLAlchemy declarative model with consistent naming convention."""

    metadata = MetaData(naming_convention=NAMING_CONVENTION)


def uuid_pk():
    """Return a standard UUID primary key mapped column."""
    return mapped_column(primary_key=True, default=uuid.uuid4)
