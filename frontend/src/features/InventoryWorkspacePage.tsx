import { useState } from "react";
import { Boxes, ChefHat, ClipboardList, Truck } from "lucide-react";

import { InventoryStockPage } from "./InventoryStockPage";
import { PurchaseReceivePage } from "./PurchaseReceivePage";
import { RecipeBuilderPage } from "./RecipeBuilderPage";
import { StockOperationsPage } from "./StockOperationsPage";

type InventoryTab = "stock" | "purchases" | "recipes" | "operations";

export function InventoryWorkspacePage() {
  const [tab, setTab] = useState<InventoryTab>("stock");

  const tabs: Array<{
    id: InventoryTab;
    label: string;
    icon: typeof Boxes;
  }> = [
    { id: "stock", label: "Stock", icon: Boxes },
    { id: "purchases", label: "Receive", icon: Truck },
    { id: "recipes", label: "BOM", icon: ChefHat },
    { id: "operations", label: "Ops", icon: ClipboardList },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-base font-bold tracking-tight sm:text-lg">Inventory</h1>

        <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-zinc-200 bg-white p-1 dark:border-zinc-800 dark:bg-[#161A1E]">
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition ${
                  active
                    ? "bg-[#047857] text-white shadow-xs"
                    : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      {tab === "stock" && <InventoryStockPage />}
      {tab === "purchases" && <PurchaseReceivePage />}
      {tab === "recipes" && <RecipeBuilderPage />}
      {tab === "operations" && <StockOperationsPage />}
    </div>
  );
}
