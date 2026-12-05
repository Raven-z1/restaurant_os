import asyncio
from decimal import Decimal

from sqlalchemy import select

from app.core.security import compute_offline_pin_verifier, hash_secret
from app.db.session import AsyncSessionLocal
from app.models import (
    Branch,
    Category,
    DiningTable,
    ExpenseCategory,
    FloorZone,
    Ingredient,
    IngredientUom,
    MenuItem,
    MenuItemModifierGroup,
    ModifierGroup,
    ModifierOption,
    Printer,
    RecipeItem,
    Supplier,
    Tenant,
    User,
)
from app.models.enums import (
    BaseUnit,
    PrinterConnectionType,
    PrinterRole,
    Station,
    SubscriptionStatus,
    TableStatus,
    UserRole,
)
from app.services.inventory_service import InventoryService, PurchaseLineInput

SEEDED_MENU_IMAGE_MAP: dict[str, str] = {
    "Mohinga": "/menu/mohinga.jpg",
    "Shan Noodles": "/menu/shan-noodles.jpg",
    "Tea Leaf Salad": "/menu/tea-leaf-salad.jpg",
    "Coconut Chicken Noodles": "/menu/coconut-noodles.jpg",
    "Myanmar Milk Tea": "/menu/milk-tea.jpg",
    "Iced Yangon Latte": "/menu/iced-latte.jpg",
    "Mandalay Cold Brew": "/menu/cold-brew.jpg",
    "Fresh Lime Soda": "/menu/lime-soda.jpg",
    "Crispy Samosa": "/menu/samosa.jpg",
    "Kaya Toast": "/menu/kaya-toast.jpg",
}


def _resolve_seeded_image_url(item_name: str) -> str | None:
    for prefix, path in SEEDED_MENU_IMAGE_MAP.items():
        if prefix in item_name:
            return path
    return None


async def _ensure_phase2_seed(session, tenant: Tenant, main_yangon: Branch) -> None:
    """Idempotently ensure demo kitchen staff and 2 demo thermal printers exist."""
    existing_kitchen = await session.scalar(
        select(User).where(
            User.tenant_id == tenant.id,
            User.branch_id == main_yangon.id,
            User.role == UserRole.KITCHEN,
        )
    )
    if existing_kitchen is None:
        session.add(
            User(
                tenant_id=tenant.id,
                branch_id=main_yangon.id,
                full_name="Ko Sai Kitchen",
                email="kitchen@goldenlotus.mm",
                password_hash=hash_secret("Staff@1234"),
                pin_hash=hash_secret("3333"),
                offline_pin_verifier=compute_offline_pin_verifier(main_yangon.id, "3333"),
                role=UserRole.KITCHEN,
                is_active=True,
            )
        )

    existing_printers = (
        await session.scalars(
            select(Printer).where(
                Printer.tenant_id == tenant.id,
                Printer.branch_id == main_yangon.id,
            )
        )
    ).all()
    if not existing_printers:
        session.add_all(
            [
                Printer(
                    tenant_id=tenant.id,
                    branch_id=main_yangon.id,
                    name="Kitchen LAN 80mm",
                    connection_type=PrinterConnectionType.LAN_TCP,
                    ip_address="192.168.1.201",
                    tcp_port=9100,
                    paper_width_mm=80,
                    role=PrinterRole.KITCHEN,
                    auto_cut=True,
                    open_cash_drawer=False,
                    is_active=True,
                ),
                Printer(
                    tenant_id=tenant.id,
                    branch_id=main_yangon.id,
                    name="Cashier BT 58mm",
                    connection_type=PrinterConnectionType.BLUETOOTH_SPP,
                    bt_mac_address="00:11:22:33:44:55",
                    bt_device_name="Xprinter-58BT",
                    paper_width_mm=58,
                    role=PrinterRole.RECEIPT,
                    auto_cut=True,
                    open_cash_drawer=True,
                    is_active=True,
                ),
            ]
        )


async def _ensure_phase3_seed(session, tenant: Tenant, main_yangon: Branch) -> None:
    """Idempotently ensure Phase 3 ingredients, UOMs, initial WAC purchases, recipes, and expense categories exist."""
    existing_exp_cats = (
        await session.scalars(
            select(ExpenseCategory).where(ExpenseCategory.tenant_id == tenant.id)
        )
    ).all()
    if not existing_exp_cats:
        for cat_name in (
            "Rent",
            "Staff Salary",
            "Electricity & Generator",
            "Gas/Charcoal",
            "Maintenance",
            "Misc",
        ):
            session.add(ExpenseCategory(tenant_id=tenant.id, name=cat_name))

    existing_ingredients = (
        await session.scalars(
            select(Ingredient).where(Ingredient.tenant_id == tenant.id)
        )
    ).all()
    if existing_ingredients:
        return

    owner = await session.scalar(
        select(User).where(User.tenant_id == tenant.id, User.role == UserRole.OWNER)
    )
    if owner is None:
        owner = await session.scalar(select(User).where(User.tenant_id == tenant.id))
    assert owner is not None

    supplier = Supplier(
        tenant_id=tenant.id,
        name="Shwe Mingalar Wholesale",
        phone="+95 9 45000 1122",
        address="Bayintnaung Market, Yangon",
        notes="Daily fresh meat, rice, oil, and dry goods",
        is_active=True,
    )
    session.add(supplier)
    await session.flush()

    ing_specs = [
        (
            "Chicken Breast",
            "ING-CHK",
            "Meat",
            BaseUnit.G,
            Decimal("2000.0000"),
            [
                ("kg", Decimal("1000.0000")),
                ("Viss (ပိဿာ)", Decimal("1632.9300")),
                ("Tical (ကျပ်သား)", Decimal("16.3300")),
            ],
        ),
        (
            "Basmati Rice",
            "ING-RICE",
            "Dry Goods",
            BaseUnit.G,
            Decimal("5000.0000"),
            [
                ("kg", Decimal("1000.0000")),
                ("Pyi (ပြည်)", Decimal("2130.0000")),
                ("Viss (ပိဿာ)", Decimal("1632.9300")),
            ],
        ),
        (
            "Cooking Oil",
            "ING-OIL",
            "Dry Goods",
            BaseUnit.ML,
            Decimal("3000.0000"),
            [
                ("L", Decimal("1000.0000")),
                ("Viss (ပိဿာ)", Decimal("1632.9300")),
            ],
        ),
        (
            "Eggs",
            "ING-EGG",
            "Meat",
            BaseUnit.PCS,
            Decimal("30.0000"),
            [
                ("Tray 30", Decimal("30.0000")),
                ("pcs", Decimal("1.0000")),
            ],
        ),
        (
            "Coffee Beans",
            "ING-COF",
            "Beverage",
            BaseUnit.G,
            Decimal("1000.0000"),
            [
                ("kg", Decimal("1000.0000")),
                ("Bag 500g", Decimal("500.0000")),
            ],
        ),
    ]

    ing_by_name: dict[str, Ingredient] = {}
    for name, sku, cat, unit, threshold, uoms in ing_specs:
        ing = Ingredient(
            tenant_id=tenant.id,
            name=name,
            sku=sku,
            category=cat,
            base_unit=unit,
            low_stock_threshold=threshold,
            is_active=True,
        )
        session.add(ing)
        await session.flush()
        ing_by_name[name] = ing
        for u_name, factor in uoms:
            session.add(
                IngredientUom(
                    tenant_id=tenant.id,
                    ingredient_id=ing.id,
                    unit_name=u_name,
                    to_base_factor=factor,
                )
            )
    await session.flush()

    await InventoryService.create_and_receive_purchase_order(
        session,
        tenant_id=tenant.id,
        branch_id=main_yangon.id,
        user_id=owner.id,
        supplier_id=supplier.id,
        invoice_no="PO-INIT-001",
        receive_immediately=True,
        items=[
            PurchaseLineInput(
                ingredient_id=ing_by_name["Chicken Breast"].id,
                input_qty=Decimal("5.0000"),
                input_unit_name="Viss (ပိဿာ)",
                to_base_factor=Decimal("1632.9300"),
                line_total_cost=Decimal("130634.40"),  # 16.0000 Ks/g
            ),
            PurchaseLineInput(
                ingredient_id=ing_by_name["Basmati Rice"].id,
                input_qty=Decimal("20.0000"),
                input_unit_name="kg",
                to_base_factor=Decimal("1000.0000"),
                line_total_cost=Decimal("120000.00"),  # 6.0000 Ks/g
            ),
            PurchaseLineInput(
                ingredient_id=ing_by_name["Cooking Oil"].id,
                input_qty=Decimal("10.0000"),
                input_unit_name="Viss (ပိဿာ)",
                to_base_factor=Decimal("1632.9300"),
                line_total_cost=Decimal("163293.00"),  # 10.0000 Ks/ml
            ),
            PurchaseLineInput(
                ingredient_id=ing_by_name["Eggs"].id,
                input_qty=Decimal("5.0000"),
                input_unit_name="Tray 30",
                to_base_factor=Decimal("30.0000"),
                line_total_cost=Decimal("60000.00"),  # 400.0000 Ks/pcs
            ),
            PurchaseLineInput(
                ingredient_id=ing_by_name["Coffee Beans"].id,
                input_qty=Decimal("4.0000"),
                input_unit_name="kg",
                to_base_factor=Decimal("1000.0000"),
                line_total_cost=Decimal("240000.00"),  # 60.0000 Ks/g
            ),
        ],
    )

    menu_items = (
        await session.scalars(select(MenuItem).where(MenuItem.tenant_id == tenant.id))
    ).all()
    for m_item in menu_items:
        if "Mohinga" in m_item.name:
            session.add_all(
                [
                    RecipeItem(
                        tenant_id=tenant.id,
                        menu_item_id=m_item.id,
                        ingredient_id=ing_by_name["Basmati Rice"].id,
                        qty_base=Decimal("180.0000"),
                        yield_loss_pct=Decimal("5.00"),
                    ),
                    RecipeItem(
                        tenant_id=tenant.id,
                        menu_item_id=m_item.id,
                        ingredient_id=ing_by_name["Cooking Oil"].id,
                        qty_base=Decimal("25.0000"),
                        yield_loss_pct=Decimal("0.00"),
                    ),
                    RecipeItem(
                        tenant_id=tenant.id,
                        menu_item_id=m_item.id,
                        ingredient_id=ing_by_name["Eggs"].id,
                        qty_base=Decimal("1.0000"),
                        yield_loss_pct=Decimal("0.00"),
                    ),
                ]
            )
        elif "Shan Noodles" in m_item.name:
            session.add_all(
                [
                    RecipeItem(
                        tenant_id=tenant.id,
                        menu_item_id=m_item.id,
                        ingredient_id=ing_by_name["Chicken Breast"].id,
                        qty_base=Decimal("120.0000"),
                        yield_loss_pct=Decimal("10.00"),
                    ),
                    RecipeItem(
                        tenant_id=tenant.id,
                        menu_item_id=m_item.id,
                        ingredient_id=ing_by_name["Basmati Rice"].id,
                        qty_base=Decimal("160.0000"),
                        yield_loss_pct=Decimal("0.00"),
                    ),
                    RecipeItem(
                        tenant_id=tenant.id,
                        menu_item_id=m_item.id,
                        ingredient_id=ing_by_name["Cooking Oil"].id,
                        qty_base=Decimal("20.0000"),
                        yield_loss_pct=Decimal("0.00"),
                    ),
                ]
            )
        elif "Coconut Chicken" in m_item.name:
            session.add_all(
                [
                    RecipeItem(
                        tenant_id=tenant.id,
                        menu_item_id=m_item.id,
                        ingredient_id=ing_by_name["Chicken Breast"].id,
                        qty_base=Decimal("140.0000"),
                        yield_loss_pct=Decimal("10.00"),
                    ),
                    RecipeItem(
                        tenant_id=tenant.id,
                        menu_item_id=m_item.id,
                        ingredient_id=ing_by_name["Cooking Oil"].id,
                        qty_base=Decimal("30.0000"),
                        yield_loss_pct=Decimal("0.00"),
                    ),
                ]
            )
        elif "Latte" in m_item.name:
            session.add(
                RecipeItem(
                    tenant_id=tenant.id,
                    menu_item_id=m_item.id,
                    ingredient_id=ing_by_name["Coffee Beans"].id,
                    qty_base=Decimal("18.0000"),
                    yield_loss_pct=Decimal("2.00"),
                )
            )
        elif "Cold Brew" in m_item.name:
            session.add(
                RecipeItem(
                    tenant_id=tenant.id,
                    menu_item_id=m_item.id,
                    ingredient_id=ing_by_name["Coffee Beans"].id,
                    qty_base=Decimal("24.0000"),
                    yield_loss_pct=Decimal("0.00"),
                )
            )
        elif "Kaya Toast" in m_item.name:
            session.add(
                RecipeItem(
                    tenant_id=tenant.id,
                    menu_item_id=m_item.id,
                    ingredient_id=ing_by_name["Eggs"].id,
                    qty_base=Decimal("2.0000"),
                    yield_loss_pct=Decimal("0.00"),
                )
            )

    egg_modifier = await session.scalar(
        select(ModifierOption).where(
            ModifierOption.tenant_id == tenant.id,
            ModifierOption.name.ilike("%Egg%"),
        )
    )
    if egg_modifier is not None:
        session.add(
            RecipeItem(
                tenant_id=tenant.id,
                modifier_option_id=egg_modifier.id,
                ingredient_id=ing_by_name["Eggs"].id,
                qty_base=Decimal("1.0000"),
                yield_loss_pct=Decimal("0.00"),
            )
        )


async def seed_demo_data() -> None:
    """Seed demo multi-tenant restaurant POS dataset idempotently."""
    async with AsyncSessionLocal() as session:
        existing_tenant = await session.scalar(
            select(Tenant).where(Tenant.slug == "golden-lotus")
        )
        if existing_tenant is not None:
            main_branch = await session.scalar(
                select(Branch).where(
                    Branch.tenant_id == existing_tenant.id, Branch.code == "YGN-01"
                )
            )
            if main_branch is not None:
                await _ensure_phase2_seed(session, existing_tenant, main_branch)
                await _ensure_phase3_seed(session, existing_tenant, main_branch)
                # Ensure offline_pin_verifier is populated for seeded PIN users
                demo_pins = {
                    "cashier@goldenlotus.mm": "1111",
                    "waiter@goldenlotus.mm": "2222",
                    "kitchen@goldenlotus.mm": "3333",
                }
                staff_rows = (
                    await session.scalars(
                        select(User).where(
                            User.tenant_id == existing_tenant.id,
                            User.branch_id == main_branch.id,
                            User.email.in_(list(demo_pins.keys())),
                        )
                    )
                ).all()
                for st_user in staff_rows:
                    if st_user.offline_pin_verifier is None and st_user.email in demo_pins:
                        st_user.offline_pin_verifier = compute_offline_pin_verifier(
                            main_branch.id, demo_pins[st_user.email]
                        )
                menu_rows = (
                    await session.scalars(
                        select(MenuItem).where(MenuItem.tenant_id == existing_tenant.id)
                    )
                ).all()
                for mi in menu_rows:
                    if mi.image_url is None:
                        resolved_img = _resolve_seeded_image_url(mi.name)
                        if resolved_img is not None:
                            mi.image_url = resolved_img
                await session.commit()
            print(f"Seed ensured for existing tenant '{existing_tenant.slug}'.")
            return

        tenant = Tenant(
            name="Golden Lotus Bistro",
            slug="golden-lotus",
            subscription_status=SubscriptionStatus.ACTIVE,
            max_branches=5,
            tax_rate_default=Decimal("5.00"),
            service_charge_default=Decimal("10.00"),
            currency="MMK",
        )
        session.add(tenant)
        await session.flush()

        main_yangon = Branch(
            tenant_id=tenant.id,
            name="Main Yangon",
            code="YGN-01",
            address="No. 48, Sayar San Road, Bahan Township, Yangon",
            phone="+95 9 42100 8821",
            is_active=True,
        )
        mandalay_branch = Branch(
            tenant_id=tenant.id,
            name="Mandalay Branch",
            code="MDY-01",
            address="No. 19, 73rd Street, Chanayethazan Township, Mandalay",
            phone="+95 9 79500 3412",
            is_active=True,
        )
        session.add_all([main_yangon, mandalay_branch])
        await session.flush()

        owner = User(
            tenant_id=tenant.id,
            branch_id=None,
            full_name="U Kyaw Zin",
            email="owner@goldenlotus.mm",
            password_hash=hash_secret("Owner@1234"),
            pin_hash=None,
            role=UserRole.OWNER,
            is_active=True,
        )
        cashier = User(
            tenant_id=tenant.id,
            branch_id=main_yangon.id,
            full_name="Ma Hsu Myat",
            email="cashier@goldenlotus.mm",
            password_hash=hash_secret("Staff@1234"),
            pin_hash=hash_secret("1111"),
            offline_pin_verifier=compute_offline_pin_verifier(main_yangon.id, "1111"),
            role=UserRole.CASHIER,
            is_active=True,
        )
        waiter = User(
            tenant_id=tenant.id,
            branch_id=main_yangon.id,
            full_name="Ko Min Khant",
            email="waiter@goldenlotus.mm",
            password_hash=hash_secret("Staff@1234"),
            pin_hash=hash_secret("2222"),
            offline_pin_verifier=compute_offline_pin_verifier(main_yangon.id, "2222"),
            role=UserRole.WAITER,
            is_active=True,
        )
        session.add_all([owner, cashier, waiter])

        cat_burmese = Category(
            tenant_id=tenant.id,
            name="Signature Burmese",
            sort_order=1,
            station=Station.KITCHEN,
            is_active=True,
        )
        cat_coffee_tea = Category(
            tenant_id=tenant.id,
            name="Coffee & Tea",
            sort_order=2,
            station=Station.BAR,
            is_active=True,
        )
        cat_snacks = Category(
            tenant_id=tenant.id,
            name="Snacks & Bakery",
            sort_order=3,
            station=Station.KITCHEN,
            is_active=True,
        )
        session.add_all([cat_burmese, cat_coffee_tea, cat_snacks])
        await session.flush()

        spice_group = ModifierGroup(
            tenant_id=tenant.id,
            name="Spice Level",
            is_required=True,
            max_select=1,
        )
        noodle_addons = ModifierGroup(
            tenant_id=tenant.id,
            name="Noodle Add-ons",
            is_required=False,
            max_select=3,
        )
        drink_options = ModifierGroup(
            tenant_id=tenant.id,
            name="Drink Customizations",
            is_required=False,
            max_select=2,
        )
        session.add_all([spice_group, noodle_addons, drink_options])
        await session.flush()

        session.add_all(
            [
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=spice_group.id,
                    name="Mild",
                    price_delta=Decimal("0.00"),
                ),
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=spice_group.id,
                    name="Medium",
                    price_delta=Decimal("0.00"),
                ),
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=spice_group.id,
                    name="Extra Spicy",
                    price_delta=Decimal("500.00"),
                ),
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=noodle_addons.id,
                    name="Boiled Egg (ကြက်ဥပြုတ်)",
                    price_delta=Decimal("800.00"),
                ),
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=noodle_addons.id,
                    name="Pe Kyaw Fritter (ပဲကြော်)",
                    price_delta=Decimal("1000.00"),
                ),
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=noodle_addons.id,
                    name="Extra Shredded Chicken",
                    price_delta=Decimal("1500.00"),
                ),
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=drink_options.id,
                    name="Less Sugar",
                    price_delta=Decimal("0.00"),
                ),
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=drink_options.id,
                    name="Extra Espresso Shot",
                    price_delta=Decimal("1200.00"),
                ),
                ModifierOption(
                    tenant_id=tenant.id,
                    modifier_group_id=drink_options.id,
                    name="Oat Milk",
                    price_delta=Decimal("1000.00"),
                ),
            ]
        )

        menu_specs = [
            (
                cat_burmese.id,
                "Mohinga Special (မုန့်ဟင်းခါး ရှယ်)",
                Decimal("4500.00"),
                "Traditional catfish lemongrass broth with rice vermicelli and banana stem.",
                [spice_group, noodle_addons],
            ),
            (
                cat_burmese.id,
                "Shan Noodles (ရှမ်းခေါက်ဆွဲ)",
                Decimal("4000.00"),
                "Sticky rice noodles tossed with slow-braised chicken and roasted peanuts.",
                [spice_group, noodle_addons],
            ),
            (
                cat_burmese.id,
                "Tea Leaf Salad (လက်ဖက်သုပ်)",
                Decimal("5500.00"),
                "Fermented Laphet leaves, crisp beans, sesame, tomato, and green chili.",
                [spice_group],
            ),
            (
                cat_burmese.id,
                "Coconut Chicken Noodles (အုန်းနို့ခေါက်ဆွဲ)",
                Decimal("5000.00"),
                "Rich coconut curry broth with egg noodles and crispy wonton strips.",
                [spice_group, noodle_addons],
            ),
            (
                cat_coffee_tea.id,
                "Myanmar Milk Tea (မြန်မာလက်ဖက်ရည်)",
                Decimal("2200.00"),
                "Brewed black tea pulled with condensed and evaporated milk.",
                [drink_options],
            ),
            (
                cat_coffee_tea.id,
                "Iced Yangon Latte (ရန်ကုန် အိုင်စ်လတ်တေး)",
                Decimal("4200.00"),
                "Single-origin Shan Highlands espresso over chilled milk.",
                [drink_options],
            ),
            (
                cat_coffee_tea.id,
                "Mandalay Cold Brew (မန္တလေး ကော်ဖီအေး)",
                Decimal("4800.00"),
                "16-hour slow-steeped Pyin Oo Lwin Arabica cold brew.",
                [drink_options],
            ),
            (
                cat_coffee_tea.id,
                "Fresh Lime Soda (သံပရာဆိုဒါ)",
                Decimal("2800.00"),
                "Hand-pressed Myanmar lime, sparkling water, and cane syrup.",
                [drink_options],
            ),
            (
                cat_snacks.id,
                "Crispy Samosa Platter (စမူဆာကြော်)",
                Decimal("3500.00"),
                "Four golden potato-spiced pastries served with tamarind mint dip.",
                [spice_group],
            ),
            (
                cat_snacks.id,
                "Kaya Toast & Soft Egg (ကယားပေါင်မုန့်မီးကင်)",
                Decimal("3800.00"),
                "Charcoal-toasted milk bread with house pandan kaya and butter.",
                [],
            ),
        ]

        for category_id, name, price, description, groups in menu_specs:
            item = MenuItem(
                tenant_id=tenant.id,
                category_id=category_id,
                name=name,
                price=price,
                description=description,
                image_url=_resolve_seeded_image_url(name),
                is_available=True,
            )
            session.add(item)
            await session.flush()
            for group in groups:
                session.add(
                    MenuItemModifierGroup(
                        tenant_id=tenant.id,
                        menu_item_id=item.id,
                        modifier_group_id=group.id,
                    )
                )

        floor_main = FloorZone(
            tenant_id=tenant.id,
            branch_id=main_yangon.id,
            name="Main Dining Hall",
            sort_order=1,
        )
        floor_garden = FloorZone(
            tenant_id=tenant.id,
            branch_id=main_yangon.id,
            name="Garden Terrace",
            sort_order=2,
        )
        session.add_all([floor_main, floor_garden])
        await session.flush()

        main_tables = [
            ("T-01", 2, 0, 0),
            ("T-02", 2, 1, 0),
            ("T-03", 4, 2, 0),
            ("T-04", 4, 3, 0),
            ("T-05", 4, 0, 1),
            ("T-06", 6, 1, 1),
            ("T-07", 6, 2, 1),
            ("T-08", 8, 3, 1),
        ]
        garden_tables = [
            ("G-01", 2, 0, 0),
            ("G-02", 4, 1, 0),
            ("G-03", 4, 2, 0),
            ("G-04", 6, 3, 0),
        ]
        for t_name, cap, px, py in main_tables:
            session.add(
                DiningTable(
                    tenant_id=tenant.id,
                    branch_id=main_yangon.id,
                    floor_zone_id=floor_main.id,
                    name=t_name,
                    capacity=cap,
                    pos_x=px,
                    pos_y=py,
                    status=TableStatus.AVAILABLE,
                )
            )
        for t_name, cap, px, py in garden_tables:
            session.add(
                DiningTable(
                    tenant_id=tenant.id,
                    branch_id=main_yangon.id,
                    floor_zone_id=floor_garden.id,
                    name=t_name,
                    capacity=cap,
                    pos_x=px,
                    pos_y=py,
                    status=TableStatus.AVAILABLE,
                )
            )

        await _ensure_phase2_seed(session, tenant, main_yangon)
        await _ensure_phase3_seed(session, tenant, main_yangon)
        await session.commit()
        print("Seeded demo tenant 'Golden Lotus Bistro' successfully.")


if __name__ == "__main__":
    asyncio.run(seed_demo_data())
