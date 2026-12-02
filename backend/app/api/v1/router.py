from fastapi import APIRouter

from app.api.v1 import (
    analytics,
    auth,
    bills,
    branches,
    expenses,
    floor,
    hubs,
    ingredients,
    inventory,
    kds,
    menu,
    orders,
    payments,
    print_jobs,
    printers,
    purchases,
    recipes,
    sessions,
    shifts,
    staff,
    suppliers,
    sync,
    tenants,
)

api_router = APIRouter()
api_router.include_router(auth.router)
api_router.include_router(tenants.router)
api_router.include_router(branches.router)
api_router.include_router(staff.router)
api_router.include_router(menu.router)
api_router.include_router(floor.router)
api_router.include_router(sessions.router)
api_router.include_router(orders.router)
api_router.include_router(orders.order_items_router)
api_router.include_router(bills.router)
api_router.include_router(payments.router)
api_router.include_router(shifts.router)
api_router.include_router(printers.router)
api_router.include_router(print_jobs.router)
api_router.include_router(kds.router)
api_router.include_router(ingredients.router)
api_router.include_router(suppliers.router)
api_router.include_router(purchases.router)
api_router.include_router(recipes.router)
api_router.include_router(inventory.router)
api_router.include_router(expenses.router)
api_router.include_router(analytics.router)
api_router.include_router(sync.router)
api_router.include_router(hubs.router)
