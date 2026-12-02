from dataclasses import dataclass, field
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
import uuid

from fastapi import HTTPException, status
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.money import quantize_money
from app.models import (
    Bill,
    BillItem,
    BranchHub,
    CashShift,
    Category,
    DiningTable,
    FloorZone,
    MenuItem,
    ModifierGroup,
    ModifierOption,
    Order,
    OrderItem,
    OrderItemModifier,
    Payment,
    Printer,
    SyncConflict,
    SyncMutationsLog,
    TableSession,
    Tenant,
    User,
)
from app.models.enums import (
    BillStatus,
    OrderItemStatus,
    PaymentMethod,
    SessionStatus,
    ShiftStatus,
    SplitType,
    SyncConflictCode,
    SyncConflictStatus,
    SyncEntityType,
    SyncMutationStatus,
    TableStatus,
)
from app.schemas.sync import (
    OfflineStaffPinOut,
    SyncCategoryOut,
    SyncDeltaPayload,
    SyncDiningTableOut,
    SyncFloorZoneOut,
    SyncMenuItemOut,
    SyncModifierGroupOut,
    SyncModifierOptionOut,
    SyncMutationItem,
    SyncMutationResultOut,
    SyncPrinterOut,
    SyncPullResponse,
    SyncPushResponse,
)
from app.services.inventory_service import InventoryService
from app.services.pos_helpers import (
    calculate_order_item_unit_price,
    compute_session_billing_state,
    is_session_fully_settled,
    load_session_detail,
    load_session_orders_and_bills,
)
from app.schemas.pos import OrderOut


@dataclass
class _MutationOutcome:
    status: SyncMutationStatus
    server_entity_id: uuid.UUID | None = None
    client_uuid: uuid.UUID | None = None
    conflict_code: SyncConflictCode | None = None
    server_snapshot: dict[str, Any] = field(default_factory=dict)
    resolution_note: str | None = None
    ws_events: list[tuple[str, dict[str, Any]]] = field(default_factory=list)


def _parse_uuid(val: Any) -> uuid.UUID | None:
    if val is None or val == "":
        return None
    if isinstance(val, uuid.UUID):
        return val
    return uuid.UUID(str(val))


def _split_decimal_evenly(total: Decimal, count: int) -> list[Decimal]:
    total_cents = int((quantize_money(total) * 100).to_integral_value())
    base_cents, remainder = divmod(total_cents, count)
    parts = [Decimal(base_cents) / Decimal(100) for _ in range(count)]
    if remainder:
        parts[-1] = quantize_money(parts[-1] + (Decimal(remainder) / Decimal(100)))
    return [quantize_money(p) for p in parts]


class SyncService:
    """Delta pull, idempotent ordered batch push, and conflict persistence engine."""

    @staticmethod
    async def pull_delta(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        since: datetime | None = None,
        hub_id: uuid.UUID | None = None,
    ) -> SyncPullResponse:
        server_time = datetime.now(UTC)
        full_snapshot = since is None
        cutoff = since
        if cutoff is not None and cutoff.tzinfo is None:
            cutoff = cutoff.replace(tzinfo=UTC)

        cat_stmt = select(Category).where(Category.tenant_id == tenant_id)
        if cutoff is not None:
            cat_stmt = cat_stmt.where(Category.updated_at > cutoff)
        categories = (
            await db.scalars(cat_stmt.order_by(Category.sort_order.asc(), Category.created_at.asc()))
        ).all()

        opt_stmt = select(ModifierOption).where(ModifierOption.tenant_id == tenant_id)
        if cutoff is not None:
            opt_stmt = opt_stmt.where(ModifierOption.updated_at > cutoff)
        modifier_options = (await db.scalars(opt_stmt)).all()

        grp_stmt = (
            select(ModifierGroup)
            .where(ModifierGroup.tenant_id == tenant_id)
            .options(selectinload(ModifierGroup.options))
        )
        if cutoff is not None:
            grp_stmt = grp_stmt.where(ModifierGroup.updated_at > cutoff)
        modifier_groups = (await db.scalars(grp_stmt)).all()

        menu_stmt = (
            select(MenuItem)
            .where(MenuItem.tenant_id == tenant_id)
            .options(selectinload(MenuItem.modifier_groups).selectinload(ModifierGroup.options))
        )
        if cutoff is not None:
            menu_stmt = menu_stmt.where(MenuItem.updated_at > cutoff)
        menu_items = (await db.scalars(menu_stmt.order_by(MenuItem.name.asc()))).all()

        floor_zones = (
            await db.scalars(
                select(FloorZone)
                .where(FloorZone.tenant_id == tenant_id, FloorZone.branch_id == branch_id)
                .order_by(FloorZone.sort_order.asc())
            )
        ).all()

        table_stmt = select(DiningTable).where(
            DiningTable.tenant_id == tenant_id, DiningTable.branch_id == branch_id
        )
        if cutoff is not None:
            table_stmt = table_stmt.where(DiningTable.updated_at > cutoff)
        dining_tables = (
            await db.scalars(table_stmt.order_by(DiningTable.name.asc()))
        ).all()

        printer_stmt = select(Printer).where(
            Printer.tenant_id == tenant_id, Printer.branch_id == branch_id
        )
        if cutoff is not None:
            printer_stmt = printer_stmt.where(Printer.updated_at > cutoff)
        printers = (await db.scalars(printer_stmt.order_by(Printer.name.asc()))).all()

        # Sessions: always include active OPEN sessions, plus any modified since cursor
        sess_stmt = select(TableSession).where(
            TableSession.tenant_id == tenant_id,
            TableSession.branch_id == branch_id,
        )
        if cutoff is not None:
            sess_stmt = sess_stmt.where(
                (TableSession.status == SessionStatus.OPEN)
                | (TableSession.updated_at > cutoff)
            )
        else:
            sess_stmt = sess_stmt.where(TableSession.status == SessionStatus.OPEN)
        sessions = (
            await db.scalars(sess_stmt.order_by(TableSession.opened_at.asc()))
        ).all()

        open_sessions = [
            await load_session_detail(db, tenant_id, branch_id, s.id)
            for s in sessions
        ]
        open_session_ids = [s.id for s in sessions if s.status == SessionStatus.OPEN]

        open_orders_stmt = (
            select(Order)
            .where(Order.tenant_id == tenant_id, Order.branch_id == branch_id)
            .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
        )
        if cutoff is not None:
            if open_session_ids:
                open_orders_stmt = open_orders_stmt.where(
                    Order.session_id.in_(open_session_ids) | (Order.updated_at > cutoff)
                )
            else:
                open_orders_stmt = open_orders_stmt.where(Order.updated_at > cutoff)
        elif open_session_ids:
            open_orders_stmt = open_orders_stmt.where(Order.session_id.in_(open_session_ids))
        else:
            open_orders_stmt = open_orders_stmt.where(Order.id.is_(None))

        open_orders = (
            await db.scalars(open_orders_stmt.order_by(Order.created_at.asc()))
        ).all()

        staff_rows = (
            await db.scalars(
                select(User)
                .where(
                    User.tenant_id == tenant_id,
                    User.branch_id == branch_id,
                    User.is_active.is_(True),
                    User.offline_pin_verifier.is_not(None),
                )
                .order_by(User.full_name.asc())
            )
        ).all()

        if hub_id is not None:
            hub = await db.scalar(select(BranchHub).where(BranchHub.id == hub_id))
            if hub is not None:
                hub.last_pull_cursor = server_time
                hub.last_seen_at = server_time
                await db.commit()

        return SyncPullResponse(
            server_time=server_time,
            full_snapshot=full_snapshot,
            delta=SyncDeltaPayload(
                categories=[SyncCategoryOut.model_validate(c) for c in categories],
                menu_items=[SyncMenuItemOut.model_validate(m) for m in menu_items],
                modifier_groups=[SyncModifierGroupOut.model_validate(g) for g in modifier_groups],
                modifier_options=[
                    SyncModifierOptionOut.model_validate(o) for o in modifier_options
                ],
                floor_zones=[SyncFloorZoneOut.model_validate(z) for z in floor_zones],
                dining_tables=[SyncDiningTableOut.model_validate(t) for t in dining_tables],
                printers=[SyncPrinterOut.model_validate(p) for p in printers],
                open_sessions=open_sessions,
                open_orders=[OrderOut.model_validate(o) for o in open_orders],
                active_staff_pins=[
                    OfflineStaffPinOut(
                        user_id=u.id,
                        full_name=u.full_name,
                        role=u.role,
                        offline_pin_verifier=u.offline_pin_verifier,
                    )
                    for u in staff_rows
                    if u.offline_pin_verifier
                ],
            ),
        )

    @staticmethod
    async def _resolve_actor(
        db: AsyncSession,
        tenant_id: uuid.UUID,
        requested_actor_id: uuid.UUID | None,
        fallback_actor_id: uuid.UUID,
    ) -> uuid.UUID:
        if requested_actor_id is not None:
            user = await db.scalar(
                select(User).where(
                    User.id == requested_actor_id,
                    User.tenant_id == tenant_id,
                    User.is_active.is_(True),
                )
            )
            if user is not None:
                return user.id
        return fallback_actor_id

    @staticmethod
    async def _resolve_session(
        db: AsyncSession,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        payload: dict[str, Any],
        id_map: dict[uuid.UUID, uuid.UUID],
    ) -> TableSession | None:
        raw_id = _parse_uuid(payload.get("session_id"))
        raw_cu = _parse_uuid(payload.get("session_client_uuid"))

        for candidate in (raw_cu, raw_id):
            if candidate is None:
                continue
            mapped = id_map.get(candidate)
            if mapped is not None:
                found = await db.scalar(
                    select(TableSession).where(
                        TableSession.id == mapped,
                        TableSession.tenant_id == tenant_id,
                        TableSession.branch_id == branch_id,
                    )
                )
                if found is not None:
                    return found

            found = await db.scalar(
                select(TableSession).where(
                    TableSession.tenant_id == tenant_id,
                    TableSession.branch_id == branch_id,
                    (TableSession.id == candidate) | (TableSession.client_uuid == candidate),
                )
            )
            if found is not None:
                return found

            # Also check aliased MERGED OPEN_SESSION log entries
            log_match = await db.scalar(
                select(SyncMutationsLog)
                .where(
                    SyncMutationsLog.tenant_id == tenant_id,
                    SyncMutationsLog.branch_id == branch_id,
                    SyncMutationsLog.entity_type == SyncEntityType.SESSION,
                    SyncMutationsLog.client_uuid == candidate,
                    SyncMutationsLog.server_entity_id.is_not(None),
                )
                .order_by(SyncMutationsLog.processed_at.desc())
            )
            if log_match is not None and log_match.server_entity_id is not None:
                found = await db.scalar(
                    select(TableSession).where(
                        TableSession.id == log_match.server_entity_id,
                        TableSession.tenant_id == tenant_id,
                        TableSession.branch_id == branch_id,
                    )
                )
                if found is not None:
                    return found
        return None

    @staticmethod
    async def _resolve_bill(
        db: AsyncSession,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        payload: dict[str, Any],
        id_map: dict[uuid.UUID, uuid.UUID],
    ) -> Bill | None:
        raw_id = _parse_uuid(payload.get("bill_id"))
        raw_cu = _parse_uuid(payload.get("bill_client_uuid"))
        for candidate in (raw_cu, raw_id):
            if candidate is None:
                continue
            mapped = id_map.get(candidate)
            if mapped is not None:
                found = await db.scalar(
                    select(Bill)
                    .where(
                        Bill.id == mapped,
                        Bill.tenant_id == tenant_id,
                        Bill.branch_id == branch_id,
                    )
                    .options(selectinload(Bill.items), selectinload(Bill.payments))
                    .with_for_update()
                )
                if found is not None:
                    return found
            found = await db.scalar(
                select(Bill)
                .where(
                    Bill.tenant_id == tenant_id,
                    Bill.branch_id == branch_id,
                    (Bill.id == candidate) | (Bill.client_uuid == candidate),
                )
                .options(selectinload(Bill.items), selectinload(Bill.payments))
                .with_for_update()
            )
            if found is not None:
                return found

            log_match = await db.scalar(
                select(SyncMutationsLog)
                .where(
                    SyncMutationsLog.tenant_id == tenant_id,
                    SyncMutationsLog.branch_id == branch_id,
                    SyncMutationsLog.entity_type == SyncEntityType.BILL,
                    SyncMutationsLog.client_uuid == candidate,
                    SyncMutationsLog.server_entity_id.is_not(None),
                )
                .order_by(SyncMutationsLog.processed_at.desc())
            )
            if log_match is not None and log_match.server_entity_id is not None:
                found = await db.scalar(
                    select(Bill)
                    .where(
                        Bill.id == log_match.server_entity_id,
                        Bill.tenant_id == tenant_id,
                        Bill.branch_id == branch_id,
                    )
                    .options(selectinload(Bill.items), selectinload(Bill.payments))
                    .with_for_update()
                )
                if found is not None:
                    return found
        return None

    @staticmethod
    async def _handle_open_session(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        actor_id: uuid.UUID,
        item: SyncMutationItem,
        id_map: dict[uuid.UUID, uuid.UUID],
    ) -> _MutationOutcome:
        existing = await db.scalar(
            select(TableSession).where(
                TableSession.tenant_id == tenant_id,
                TableSession.client_uuid == item.client_uuid,
            )
        )
        if existing is not None:
            return _MutationOutcome(
                status=SyncMutationStatus.DUPLICATE,
                server_entity_id=existing.id,
                client_uuid=item.client_uuid,
            )

        table_id = _parse_uuid(item.payload.get("table_id"))
        if table_id is None:
            raise ValueError("table_id is required for OPEN_SESSION")

        table = await db.scalar(
            select(DiningTable)
            .where(
                DiningTable.id == table_id,
                DiningTable.tenant_id == tenant_id,
                DiningTable.branch_id == branch_id,
            )
            .with_for_update()
        )
        if table is None:
            raise ValueError("Dining table not found in branch")

        if table.active_session_id is not None:
            return _MutationOutcome(
                status=SyncMutationStatus.MERGED,
                server_entity_id=table.active_session_id,
                client_uuid=item.client_uuid,
                resolution_note="Table already occupied; merged client session reference into active session",
            )

        guest_count = int(item.payload.get("guest_count", 2) or 2)
        sess = TableSession(
            tenant_id=tenant_id,
            branch_id=branch_id,
            client_uuid=item.client_uuid,
            status=SessionStatus.OPEN,
            guest_count=max(1, guest_count),
            opened_by=actor_id,
            opened_at=item.device_created_at,
        )
        db.add(sess)
        await db.flush()

        table.active_session_id = sess.id
        table.status = TableStatus.OCCUPIED
        table.updated_at = datetime.now(UTC)
        table.version += 1

        return _MutationOutcome(
            status=SyncMutationStatus.APPLIED,
            server_entity_id=sess.id,
            client_uuid=item.client_uuid,
            ws_events=[
                (
                    "table.updated",
                    {
                        "table_id": str(table.id),
                        "status": table.status.value,
                        "active_session_id": str(sess.id),
                    },
                )
            ],
        )

    @staticmethod
    async def _handle_create_order(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        actor_id: uuid.UUID,
        item: SyncMutationItem,
        id_map: dict[uuid.UUID, uuid.UUID],
    ) -> _MutationOutcome:
        existing_order = await db.scalar(
            select(Order).where(
                Order.tenant_id == tenant_id,
                Order.client_uuid == item.client_uuid,
            )
        )
        if existing_order is not None:
            return _MutationOutcome(
                status=SyncMutationStatus.DUPLICATE,
                server_entity_id=existing_order.id,
                client_uuid=item.client_uuid,
            )

        session_obj = await SyncService._resolve_session(
            db, tenant_id, branch_id, item.payload, id_map
        )
        if session_obj is None:
            raise ValueError("Target session not found for CREATE_ORDER")

        notices: list[str] = []
        if session_obj.status == SessionStatus.MERGED:
            table_id = _parse_uuid(item.payload.get("table_id"))
            redirected = None
            if table_id is not None:
                tbl = await db.scalar(
                    select(DiningTable).where(
                        DiningTable.id == table_id,
                        DiningTable.tenant_id == tenant_id,
                        DiningTable.branch_id == branch_id,
                    )
                )
                if tbl and tbl.active_session_id:
                    redirected = await db.scalar(
                        select(TableSession).where(TableSession.id == tbl.active_session_id)
                    )
            if redirected is not None:
                session_obj = redirected
                notices.append("Redirected order from merged session to active table session")

        if session_obj.status != SessionStatus.OPEN:
            has_payments = await db.scalar(
                select(Payment.id)
                .join(Bill, Payment.bill_id == Bill.id)
                .where(
                    Bill.tenant_id == tenant_id,
                    Bill.session_id == session_obj.id,
                    Bill.status != BillStatus.VOIDED,
                )
            )
            if has_payments is not None or session_obj.status == SessionStatus.MERGED:
                return _MutationOutcome(
                    status=SyncMutationStatus.CONFLICT,
                    client_uuid=item.client_uuid,
                    conflict_code=SyncConflictCode.SESSION_CLOSED,
                    server_snapshot={
                        "session_id": str(session_obj.id),
                        "status": session_obj.status.value,
                        "closed_at": (
                            session_obj.closed_at.isoformat() if session_obj.closed_at else None
                        ),
                    },
                    resolution_note="Order placed offline on an already paid/closed session",
                )
            notices.append("Post-close adjustment order attached to unpaid closed session")

        raw_lines = item.payload.get("items") or []
        if not raw_lines:
            raise ValueError("CREATE_ORDER requires at least one item")

        menu_ids = {
            mid
            for line in raw_lines
            if (mid := _parse_uuid(line.get("menu_item_id"))) is not None
        }
        menu_rows = (
            await db.scalars(
                select(MenuItem)
                .where(MenuItem.tenant_id == tenant_id, MenuItem.id.in_(menu_ids))
                .options(selectinload(MenuItem.modifier_groups).selectinload(ModifierGroup.options))
            )
        ).all()
        menu_by_id = {m.id: m for m in menu_rows}
        if len(menu_by_id) != len(menu_ids):
            raise ValueError("One or more menu items not found in tenant")

        opt_ids = {
            oid
            for line in raw_lines
            for raw_oid in (line.get("modifier_option_ids") or [])
            if (oid := _parse_uuid(raw_oid)) is not None
        }
        opt_by_id: dict[uuid.UUID, ModifierOption] = {}
        if opt_ids:
            opts = (
                await db.scalars(
                    select(ModifierOption).where(
                        ModifierOption.tenant_id == tenant_id, ModifierOption.id.in_(opt_ids)
                    )
                )
            ).all()
            opt_by_id = {o.id: o for o in opts}

        existing_count = await db.scalar(
            select(func.count(Order.id)).where(
                Order.tenant_id == tenant_id, Order.branch_id == branch_id
            )
        )
        order = Order(
            tenant_id=tenant_id,
            branch_id=branch_id,
            session_id=session_obj.id,
            client_uuid=item.client_uuid,
            order_number=f"ORD-{(existing_count or 0) + 1:04d}",
            created_by=actor_id,
            created_at=item.device_created_at,
        )
        db.add(order)
        await db.flush()

        oi_pairs: list[tuple[OrderItem, list[uuid.UUID]]] = []
        for line in raw_lines:
            mid = _parse_uuid(line.get("menu_item_id"))
            assert mid is not None
            mi = menu_by_id[mid]
            qty = max(1, int(line.get("quantity", 1)))
            snapshot_raw = line.get("unit_price_snapshot")
            client_unit_price = (
                quantize_money(Decimal(str(snapshot_raw)))
                if snapshot_raw is not None
                else mi.price
            )
            if not mi.is_available:
                notices.append(f"Menu item '{mi.name}' unavailable on server; accepted offline order")
            if client_unit_price != mi.price:
                notices.append(
                    f"Price changed for '{mi.name}' (offline {client_unit_price} vs server {mi.price}); honored offline snapshot"
                )

            oi = OrderItem(
                tenant_id=tenant_id,
                branch_id=branch_id,
                order_id=order.id,
                menu_item_id=mi.id,
                item_name_snapshot=mi.name,
                unit_price_snapshot=client_unit_price,
                quantity=qty,
                notes=line.get("notes"),
                status=OrderItemStatus.PENDING,
            )
            db.add(oi)
            await db.flush()

            line_client_id = _parse_uuid(line.get("client_item_uuid"))
            if line_client_id is not None:
                id_map[line_client_id] = oi.id

            sel_opt_ids: list[uuid.UUID] = []
            for raw_oid in line.get("modifier_option_ids") or []:
                oid = _parse_uuid(raw_oid)
                if oid is None or oid not in opt_by_id:
                    continue
                opt = opt_by_id[oid]
                sel_opt_ids.append(opt.id)
                db.add(
                    OrderItemModifier(
                        tenant_id=tenant_id,
                        order_item_id=oi.id,
                        modifier_name_snapshot=opt.name,
                        price_delta_snapshot=quantize_money(opt.price_delta),
                    )
                )
            oi_pairs.append((oi, sel_opt_ids))

        await InventoryService.deduct_for_order(
            db,
            tenant_id=tenant_id,
            branch_id=branch_id,
            user_id=actor_id,
            order=order,
            order_items_with_option_ids=oi_pairs,
        )

        status_out = (
            SyncMutationStatus.APPLIED_WITH_NOTICE if notices else SyncMutationStatus.APPLIED
        )
        return _MutationOutcome(
            status=status_out,
            server_entity_id=order.id,
            client_uuid=item.client_uuid,
            resolution_note="; ".join(notices) if notices else None,
            ws_events=[
                (
                    "order.created",
                    {
                        "order_id": str(order.id),
                        "session_id": str(session_obj.id),
                        "order_number": order.order_number,
                    },
                )
            ],
        )

    @staticmethod
    async def _handle_void_item(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        actor_id: uuid.UUID,
        item: SyncMutationItem,
        id_map: dict[uuid.UUID, uuid.UUID],
    ) -> _MutationOutcome:
        raw_oi = _parse_uuid(item.payload.get("order_item_id")) or _parse_uuid(
            item.payload.get("client_item_uuid")
        )
        target_oi_id = id_map.get(raw_oi) if raw_oi is not None else None
        oi: OrderItem | None = None
        if target_oi_id is not None:
            oi = await db.scalar(
                select(OrderItem).where(
                    OrderItem.id == target_oi_id,
                    OrderItem.tenant_id == tenant_id,
                    OrderItem.branch_id == branch_id,
                )
            )
        elif raw_oi is not None:
            oi = await db.scalar(
                select(OrderItem).where(
                    OrderItem.id == raw_oi,
                    OrderItem.tenant_id == tenant_id,
                    OrderItem.branch_id == branch_id,
                )
            )

        if oi is None:
            raise ValueError("OrderItem not found for VOID_ITEM")

        if oi.status == OrderItemStatus.VOIDED:
            return _MutationOutcome(
                status=SyncMutationStatus.CONFLICT,
                client_uuid=item.client_uuid,
                conflict_code=SyncConflictCode.ITEM_ALREADY_VOIDED,
                server_snapshot={
                    "order_item_id": str(oi.id),
                    "status": oi.status.value,
                    "void_reason": oi.void_reason,
                    "voided_at": oi.voided_at.isoformat() if oi.voided_at else None,
                },
                resolution_note="Item was already voided on server",
            )

        prior_status = oi.status
        reason = str(item.payload.get("void_reason") or "Offline void").strip()
        restock = item.payload.get("restock_inventory")
        oi.status = OrderItemStatus.VOIDED
        oi.void_reason = reason
        oi.voided_by = actor_id
        oi.voided_at = item.device_created_at

        await InventoryService.handle_void(
            db,
            tenant_id=tenant_id,
            branch_id=branch_id,
            user_id=actor_id,
            order_item=oi,
            prior_status=prior_status,
            void_reason=reason,
            restock_inventory=restock if isinstance(restock, bool) else None,
        )
        return _MutationOutcome(
            status=SyncMutationStatus.APPLIED,
            server_entity_id=oi.id,
            client_uuid=item.client_uuid,
            ws_events=[
                (
                    "order_item.status_changed",
                    {"order_item_id": str(oi.id), "status": oi.status.value},
                )
            ],
        )

    @staticmethod
    async def _handle_create_bill(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        item: SyncMutationItem,
        id_map: dict[uuid.UUID, uuid.UUID],
    ) -> _MutationOutcome:
        existing_bill = await db.scalar(
            select(Bill).where(
                Bill.tenant_id == tenant_id,
                Bill.client_uuid == item.client_uuid,
            )
        )
        if existing_bill is not None:
            return _MutationOutcome(
                status=SyncMutationStatus.DUPLICATE,
                server_entity_id=existing_bill.id,
                client_uuid=item.client_uuid,
            )

        session_obj = await SyncService._resolve_session(
            db, tenant_id, branch_id, item.payload, id_map
        )
        if session_obj is None:
            raise ValueError("Session not found for CREATE_BILL")

        tenant = await db.scalar(select(Tenant).where(Tenant.id == tenant_id))
        assert tenant is not None

        orders, existing_bills = await load_session_orders_and_bills(
            db, tenant_id, session_obj.id
        )
        billed_qty, _, unbilled_subtotal = compute_session_billing_state(
            orders, existing_bills
        )

        split_type = SplitType(str(item.payload.get("split_type") or SplitType.FULL.value))
        if unbilled_subtotal <= Decimal("0.00"):
            active_bills = [b for b in existing_bills if b.status != BillStatus.VOIDED]
            paid_bill = next((b for b in active_bills if b.status == BillStatus.PAID), None)
            if paid_bill is not None:
                return _MutationOutcome(
                    status=SyncMutationStatus.CONFLICT,
                    client_uuid=item.client_uuid,
                    conflict_code=SyncConflictCode.BILL_ALREADY_PAID,
                    server_snapshot={
                        "bill_id": str(paid_bill.id),
                        "bill_number": paid_bill.bill_number,
                        "status": paid_bill.status.value,
                        "grand_total": str(paid_bill.grand_total),
                    },
                    resolution_note="Session items were already billed and paid",
                )
            if active_bills:
                return _MutationOutcome(
                    status=SyncMutationStatus.MERGED,
                    server_entity_id=active_bills[0].id,
                    client_uuid=item.client_uuid,
                    resolution_note="Linked to existing unpaid bill for session",
                )
            raise ValueError("No unbilled items remaining in session")

        service_rate = (
            Decimal(str(item.payload["service_charge_rate"]))
            if item.payload.get("service_charge_rate") is not None
            else tenant.service_charge_default
        )
        tax_rate = (
            Decimal(str(item.payload["tax_rate"]))
            if item.payload.get("tax_rate") is not None
            else tenant.tax_rate_default
        )
        discount_req = Decimal(str(item.payload.get("discount_amount") or "0.00"))

        bill_count = await db.scalar(
            select(func.count(Bill.id)).where(
                Bill.tenant_id == tenant_id, Bill.branch_id == branch_id
            )
        )
        next_seq = (bill_count or 0) + 1

        if split_type == SplitType.EVENLY:
            split_count = int(item.payload.get("split_count") or 2)
            discount_total = min(quantize_money(discount_req), unbilled_subtotal)
            net_sub = quantize_money(unbilled_subtotal - discount_total)
            sc_total = quantize_money(net_sub * service_rate / Decimal("100"))
            tax_total = quantize_money(net_sub * tax_rate / Decimal("100"))
            sub_parts = _split_decimal_evenly(unbilled_subtotal, split_count)
            disc_parts = _split_decimal_evenly(discount_total, split_count)
            sc_parts = _split_decimal_evenly(sc_total, split_count)
            tax_parts = _split_decimal_evenly(tax_total, split_count)

            first_bill_id: uuid.UUID | None = None
            for idx in range(split_count):
                part_grand = quantize_money(
                    sub_parts[idx] - disc_parts[idx] + sc_parts[idx] + tax_parts[idx]
                )
                bill_status = (
                    BillStatus.PAID if part_grand == Decimal("0.00") else BillStatus.UNPAID
                )
                bill = Bill(
                    tenant_id=tenant_id,
                    branch_id=branch_id,
                    session_id=session_obj.id,
                    client_uuid=item.client_uuid if idx == 0 else None,
                    bill_number=f"BILL-{next_seq + idx:04d}",
                    subtotal=sub_parts[idx],
                    discount_amount=disc_parts[idx],
                    service_charge=sc_parts[idx],
                    tax_amount=tax_parts[idx],
                    grand_total=part_grand,
                    status=bill_status,
                    split_type=SplitType.EVENLY,
                    paid_at=item.device_created_at if bill_status == BillStatus.PAID else None,
                )
                db.add(bill)
                await db.flush()
                if first_bill_id is None:
                    first_bill_id = bill.id
                db.add(
                    BillItem(
                        tenant_id=tenant_id,
                        bill_id=bill.id,
                        order_item_id=None,
                        description=f"Even Split Share ({idx + 1}/{split_count})",
                        quantity=1,
                        line_total=sub_parts[idx],
                    )
                )
            return _MutationOutcome(
                status=SyncMutationStatus.APPLIED,
                server_entity_id=first_bill_id,
                client_uuid=item.client_uuid,
            )

        all_items = {
            oi.id: oi
            for o in orders
            for oi in o.items
            if oi.status != OrderItemStatus.VOIDED
        }
        line_entries: list[tuple[uuid.UUID, str, int, Decimal]] = []

        if split_type == SplitType.BY_ITEM:
            selected = item.payload.get("selected_items") or []
            for sel in selected:
                raw_oi = _parse_uuid(sel.get("order_item_id"))
                resolved_oi_id = id_map.get(raw_oi, raw_oi) if raw_oi else None
                if resolved_oi_id is None or resolved_oi_id not in all_items:
                    raise ValueError("Selected order item not found in session")
                oi = all_items[resolved_oi_id]
                rem = oi.quantity - billed_qty.get(oi.id, 0)
                qty = int(sel.get("quantity") or rem)
                if qty <= 0 or qty > rem:
                    raise ValueError("Invalid BY_ITEM quantity")
                line_total = quantize_money(calculate_order_item_unit_price(oi) * qty)
                line_entries.append((oi.id, oi.item_name_snapshot, qty, line_total))
        else:
            for oi in all_items.values():
                rem = oi.quantity - billed_qty.get(oi.id, 0)
                if rem <= 0:
                    continue
                line_total = quantize_money(calculate_order_item_unit_price(oi) * rem)
                line_entries.append((oi.id, oi.item_name_snapshot, rem, line_total))

        if not line_entries:
            raise ValueError("No billable items remaining for bill")

        subtotal = quantize_money(sum((e[3] for e in line_entries), Decimal("0.00")))
        discount_amount = min(quantize_money(discount_req), subtotal)
        net_sub = quantize_money(subtotal - discount_amount)
        service_charge = quantize_money(net_sub * service_rate / Decimal("100"))
        tax_amount = quantize_money(net_sub * tax_rate / Decimal("100"))
        grand_total = quantize_money(net_sub + service_charge + tax_amount)
        bill_status = BillStatus.PAID if grand_total == Decimal("0.00") else BillStatus.UNPAID

        bill = Bill(
            tenant_id=tenant_id,
            branch_id=branch_id,
            session_id=session_obj.id,
            client_uuid=item.client_uuid,
            bill_number=f"BILL-{next_seq:04d}",
            subtotal=subtotal,
            discount_amount=discount_amount,
            service_charge=service_charge,
            tax_amount=tax_amount,
            grand_total=grand_total,
            status=bill_status,
            split_type=split_type,
            paid_at=item.device_created_at if bill_status == BillStatus.PAID else None,
        )
        db.add(bill)
        await db.flush()
        for oi_id, desc, qty, line_total in line_entries:
            db.add(
                BillItem(
                    tenant_id=tenant_id,
                    bill_id=bill.id,
                    order_item_id=oi_id,
                    description=desc[:255],
                    quantity=qty,
                    line_total=line_total,
                )
            )
        return _MutationOutcome(
            status=SyncMutationStatus.APPLIED,
            server_entity_id=bill.id,
            client_uuid=item.client_uuid,
        )

    @staticmethod
    async def _handle_record_payment(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        actor_id: uuid.UUID,
        item: SyncMutationItem,
        id_map: dict[uuid.UUID, uuid.UUID],
    ) -> _MutationOutcome:
        existing_pay = await db.scalar(
            select(Payment).where(
                Payment.tenant_id == tenant_id,
                Payment.client_uuid == item.client_uuid,
            )
        )
        if existing_pay is not None:
            return _MutationOutcome(
                status=SyncMutationStatus.DUPLICATE,
                server_entity_id=existing_pay.id,
                client_uuid=item.client_uuid,
            )

        bill = await SyncService._resolve_bill(db, tenant_id, branch_id, item.payload, id_map)
        if bill is None:
            raise ValueError("Target bill not found for RECORD_PAYMENT")

        if bill.status in (BillStatus.PAID, BillStatus.VOIDED):
            return _MutationOutcome(
                status=SyncMutationStatus.CONFLICT,
                client_uuid=item.client_uuid,
                conflict_code=SyncConflictCode.BILL_ALREADY_PAID,
                server_snapshot={
                    "bill_id": str(bill.id),
                    "bill_number": bill.bill_number,
                    "status": bill.status.value,
                    "grand_total": str(bill.grand_total),
                    "paid_at": bill.paid_at.isoformat() if bill.paid_at else None,
                    "existing_payments": [
                        {
                            "id": str(p.id),
                            "method": p.method.value,
                            "amount": str(p.amount),
                            "reference_no": p.reference_no,
                        }
                        for p in bill.payments
                    ],
                },
                resolution_note=f"Bill {bill.bill_number} already {bill.status.value}",
            )

        requested_shift_id = _parse_uuid(item.payload.get("shift_id"))
        shift_id: uuid.UUID | None = None
        if requested_shift_id is not None:
            shift = await db.scalar(
                select(CashShift).where(
                    CashShift.id == requested_shift_id,
                    CashShift.tenant_id == tenant_id,
                    CashShift.branch_id == branch_id,
                )
            )
            if shift is not None:
                shift_id = shift.id
        if shift_id is None:
            open_shift = await db.scalar(
                select(CashShift).where(
                    CashShift.tenant_id == tenant_id,
                    CashShift.branch_id == branch_id,
                    CashShift.status == ShiftStatus.OPEN,
                )
            )
            if open_shift is not None:
                shift_id = open_shift.id

        payment = Payment(
            tenant_id=tenant_id,
            branch_id=branch_id,
            bill_id=bill.id,
            shift_id=shift_id,
            client_uuid=item.client_uuid,
            method=PaymentMethod(str(item.payload.get("method") or PaymentMethod.CASH.value)),
            amount=quantize_money(Decimal(str(item.payload["amount"]))),
            reference_no=item.payload.get("reference_no"),
            received_by=actor_id,
            created_at=item.device_created_at,
        )
        db.add(payment)
        await db.flush()

        total_paid = quantize_money(
            sum((p.amount for p in bill.payments), Decimal("0.00")) + payment.amount
        )
        if total_paid >= bill.grand_total:
            bill.status = BillStatus.PAID
            bill.paid_at = item.device_created_at
        elif total_paid > Decimal("0.00"):
            bill.status = BillStatus.PARTIALLY_PAID
        bill.updated_at = datetime.now(UTC)
        bill.version += 1
        await db.flush()

        ws_events: list[tuple[str, dict[str, Any]]] = []
        session_closed = False
        orders, session_bills = await load_session_orders_and_bills(
            db, tenant_id, bill.session_id
        )
        if is_session_fully_settled(orders, session_bills):
            session_obj = await db.scalar(
                select(TableSession)
                .where(
                    TableSession.id == bill.session_id,
                    TableSession.tenant_id == tenant_id,
                    TableSession.branch_id == branch_id,
                )
                .with_for_update()
            )
            if session_obj is not None and session_obj.status == SessionStatus.OPEN:
                session_obj.status = SessionStatus.CLOSED
                session_obj.closed_at = item.device_created_at
                session_obj.updated_at = datetime.now(UTC)
                session_obj.version += 1
                await db.execute(
                    update(DiningTable)
                    .where(
                        DiningTable.tenant_id == tenant_id,
                        DiningTable.branch_id == branch_id,
                        DiningTable.active_session_id == session_obj.id,
                    )
                    .values(
                        status=TableStatus.AVAILABLE,
                        active_session_id=None,
                        updated_at=datetime.now(UTC),
                        version=DiningTable.version + 1,
                    )
                )
                session_closed = True

        if bill.status == BillStatus.PAID:
            ws_events.append(
                (
                    "bill.paid",
                    {
                        "bill_id": str(bill.id),
                        "session_id": str(bill.session_id),
                        "grand_total": str(bill.grand_total),
                        "session_closed": session_closed,
                    },
                )
            )
        if session_closed:
            ws_events.append(
                (
                    "table.updated",
                    {
                        "session_id": str(bill.session_id),
                        "status": TableStatus.AVAILABLE.value,
                    },
                )
            )

        return _MutationOutcome(
            status=SyncMutationStatus.APPLIED,
            server_entity_id=payment.id,
            client_uuid=item.client_uuid,
            ws_events=ws_events,
        )

    @staticmethod
    async def _handle_shift(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        actor_id: uuid.UUID,
        item: SyncMutationItem,
    ) -> _MutationOutcome:
        action = item.action.upper()
        if action == "OPEN_SHIFT":
            existing_open = await db.scalar(
                select(CashShift).where(
                    CashShift.tenant_id == tenant_id,
                    CashShift.branch_id == branch_id,
                    CashShift.status == ShiftStatus.OPEN,
                )
            )
            if existing_open is not None:
                return _MutationOutcome(
                    status=SyncMutationStatus.CONFLICT,
                    client_uuid=item.client_uuid,
                    conflict_code=SyncConflictCode.SHIFT_MISMATCH,
                    server_snapshot={
                        "shift_id": str(existing_open.id),
                        "status": existing_open.status.value,
                        "opened_at": existing_open.opened_at.isoformat(),
                    },
                    resolution_note="Another cash shift is already OPEN in this branch",
                )
            shift = CashShift(
                tenant_id=tenant_id,
                branch_id=branch_id,
                opened_by=actor_id,
                opening_cash=quantize_money(
                    Decimal(str(item.payload.get("opening_cash") or "0.00"))
                ),
                status=ShiftStatus.OPEN,
                opened_at=item.device_created_at,
            )
            db.add(shift)
            await db.flush()
            return _MutationOutcome(
                status=SyncMutationStatus.APPLIED,
                server_entity_id=shift.id,
                client_uuid=item.client_uuid,
            )

        raise ValueError(f"Unsupported shift action '{item.action}'")

    @staticmethod
    async def _apply_mutation(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        actor_id: uuid.UUID,
        item: SyncMutationItem,
        id_map: dict[uuid.UUID, uuid.UUID],
    ) -> _MutationOutcome:
        if item.entity_type == SyncEntityType.SESSION:
            return await SyncService._handle_open_session(
                db,
                tenant_id=tenant_id,
                branch_id=branch_id,
                actor_id=actor_id,
                item=item,
                id_map=id_map,
            )
        if item.entity_type == SyncEntityType.ORDER:
            return await SyncService._handle_create_order(
                db,
                tenant_id=tenant_id,
                branch_id=branch_id,
                actor_id=actor_id,
                item=item,
                id_map=id_map,
            )
        if item.entity_type == SyncEntityType.ORDER_ITEM_VOID:
            return await SyncService._handle_void_item(
                db,
                tenant_id=tenant_id,
                branch_id=branch_id,
                actor_id=actor_id,
                item=item,
                id_map=id_map,
            )
        if item.entity_type == SyncEntityType.BILL:
            return await SyncService._handle_create_bill(
                db,
                tenant_id=tenant_id,
                branch_id=branch_id,
                item=item,
                id_map=id_map,
            )
        if item.entity_type == SyncEntityType.PAYMENT:
            return await SyncService._handle_record_payment(
                db,
                tenant_id=tenant_id,
                branch_id=branch_id,
                actor_id=actor_id,
                item=item,
                id_map=id_map,
            )
        if item.entity_type == SyncEntityType.SHIFT:
            return await SyncService._handle_shift(
                db,
                tenant_id=tenant_id,
                branch_id=branch_id,
                actor_id=actor_id,
                item=item,
            )
        raise ValueError(f"Unsupported sync entity type: {item.entity_type}")

    @staticmethod
    async def push_batch(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        fallback_actor_id: uuid.UUID,
        device_id: str,
        mutations: list[SyncMutationItem],
    ) -> tuple[SyncPushResponse, list[tuple[str, dict[str, Any]]]]:
        ordered = [
            m
            for _, m in sorted(
                enumerate(mutations),
                key=lambda pair: (pair[1].device_created_at, pair[0]),
            )
        ]

        id_map: dict[uuid.UUID, uuid.UUID] = {}
        results: list[SyncMutationResultOut] = []
        ws_events: list[tuple[str, dict[str, Any]]] = []

        for item in ordered:
            existing_log = await db.scalar(
                select(SyncMutationsLog).where(
                    SyncMutationsLog.tenant_id == tenant_id,
                    SyncMutationsLog.mutation_id == item.mutation_id,
                )
            )
            if existing_log is not None:
                if existing_log.client_uuid and existing_log.server_entity_id:
                    id_map[existing_log.client_uuid] = existing_log.server_entity_id
                results.append(
                    SyncMutationResultOut(
                        mutation_id=item.mutation_id,
                        status=SyncMutationStatus.DUPLICATE,
                        server_entity_id=existing_log.server_entity_id,
                        client_uuid=existing_log.client_uuid,
                        resolution_note=existing_log.resolution_note,
                    )
                )
                continue

            actor_id = await SyncService._resolve_actor(
                db, tenant_id, item.actor_user_id, fallback_actor_id
            )

            try:
                async with db.begin_nested():
                    outcome = await SyncService._apply_mutation(
                        db,
                        tenant_id=tenant_id,
                        branch_id=branch_id,
                        actor_id=actor_id,
                        item=item,
                        id_map=id_map,
                    )
                    conflict_id: uuid.UUID | None = None
                    if outcome.conflict_code is not None:
                        conflict = SyncConflict(
                            tenant_id=tenant_id,
                            branch_id=branch_id,
                            device_id=device_id,
                            mutation_id=item.mutation_id,
                            entity_type=item.entity_type.value,
                            client_uuid=item.client_uuid,
                            conflict_code=outcome.conflict_code,
                            local_payload=item.payload,
                            server_snapshot=outcome.server_snapshot,
                            status=SyncConflictStatus.OPEN,
                            notes=outcome.resolution_note,
                        )
                        db.add(conflict)
                        await db.flush()
                        conflict_id = conflict.id
                        ws_events.append(
                            (
                                "sync.conflict",
                                {
                                    "conflict_id": str(conflict.id),
                                    "conflict_code": outcome.conflict_code.value,
                                    "entity_type": item.entity_type.value,
                                },
                            )
                        )

                    log_entry = SyncMutationsLog(
                        tenant_id=tenant_id,
                        branch_id=branch_id,
                        device_id=device_id,
                        mutation_id=item.mutation_id,
                        entity_type=item.entity_type,
                        action=item.action,
                        status=outcome.status,
                        server_entity_id=outcome.server_entity_id,
                        client_uuid=outcome.client_uuid or item.client_uuid,
                        resolution_note=outcome.resolution_note,
                        device_created_at=item.device_created_at,
                    )
                    db.add(log_entry)
                    await db.flush()

                if outcome.server_entity_id is not None:
                    id_map[item.client_uuid] = outcome.server_entity_id
                ws_events.extend(outcome.ws_events)
                results.append(
                    SyncMutationResultOut(
                        mutation_id=item.mutation_id,
                        status=outcome.status,
                        server_entity_id=outcome.server_entity_id,
                        client_uuid=outcome.client_uuid or item.client_uuid,
                        conflict_id=conflict_id,
                        resolution_note=outcome.resolution_note,
                    )
                )
            except Exception as exc:
                err_msg = str(exc)[:480]
                async with db.begin_nested():
                    db.add(
                        SyncMutationsLog(
                            tenant_id=tenant_id,
                            branch_id=branch_id,
                            device_id=device_id,
                            mutation_id=item.mutation_id,
                            entity_type=item.entity_type,
                            action=item.action,
                            status=SyncMutationStatus.FAILED,
                            server_entity_id=None,
                            client_uuid=item.client_uuid,
                            resolution_note=err_msg,
                            device_created_at=item.device_created_at,
                        )
                    )
                results.append(
                    SyncMutationResultOut(
                        mutation_id=item.mutation_id,
                        status=SyncMutationStatus.FAILED,
                        client_uuid=item.client_uuid,
                        resolution_note=err_msg,
                    )
                )

        await db.commit()
        return (
            SyncPushResponse(
                server_time=datetime.now(UTC),
                results=results,
                id_map={str(k): str(v) for k, v in id_map.items()},
            ),
            ws_events,
        )

    @staticmethod
    async def resolve_conflict(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        conflict_id: uuid.UUID,
        resolver_id: uuid.UUID,
        resolution: str,
        notes: str | None,
    ) -> SyncConflict:
        conflict = await db.scalar(
            select(SyncConflict).where(
                SyncConflict.id == conflict_id,
                SyncConflict.tenant_id == tenant_id,
            )
        )
        if conflict is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Sync conflict not found"
            )
        if conflict.status != SyncConflictStatus.OPEN:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Conflict already {conflict.status.value}",
            )

        if resolution == "KEEP_LOCAL":
            conflict.status = SyncConflictStatus.RESOLVED_KEEP_LOCAL
        elif resolution == "KEEP_SERVER":
            conflict.status = SyncConflictStatus.RESOLVED_KEEP_SERVER
        elif resolution == "DISMISS":
            conflict.status = SyncConflictStatus.DISMISSED
        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid resolution action"
            )

        conflict.resolved_by = resolver_id
        conflict.resolved_at = datetime.now(UTC)
        if notes is not None:
            conflict.notes = notes.strip() or conflict.notes
        await db.commit()
        await db.refresh(conflict)
        return conflict
