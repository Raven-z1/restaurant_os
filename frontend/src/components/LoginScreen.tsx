import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Building2,
  Delete,
  KeyRound,
  Lock,
  Mail,
  Moon,
  Settings2,
  Sun,
  UtensilsCrossed,
} from "lucide-react";

import { ApiError, authApi } from "../lib/api";
import {
  attemptOfflinePinSwitch,
  cacheBranchAuthSnapshot,
} from "../lib/offline/offlinePinAuth";
import { isOfflineOutageError } from "../lib/offline/optimisticPos";
import { getStorageAdapter } from "../lib/offline/sqliteAdapter";
import { getSyncEngine } from "../lib/offline/syncEngine";
import { usePosStore } from "../store/usePosStore";
import { useSyncStore } from "../store/useSyncStore";
import type { PublicBranch } from "../types/pos";

type LoginMode = "pin" | "email";

export function LoginScreen() {
  const setAuth = usePosStore((s) => s.setAuth);
  const darkMode = usePosStore((s) => s.darkMode);
  const setDarkMode = usePosStore((s) => s.setDarkMode);
  const apiBaseUrl = usePosStore((s) => s.apiBaseUrl);
  const setApiBaseUrl = usePosStore((s) => s.setApiBaseUrl);

  const [mode, setMode] = useState<LoginMode>("pin");
  const [tenantSlug, setTenantSlug] = useState("golden-lotus");
  const [selectedBranchId, setSelectedBranchId] = useState<string>("");
  const [pin, setPin] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [showServerConfig, setShowServerConfig] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState(apiBaseUrl);

  const branchesQuery = useQuery({
    queryKey: ["public-branches", tenantSlug],
    queryFn: async () => {
      const slug = tenantSlug.trim();
      const storage = await getStorageAdapter();
      const key = `public_branches:${slug}`;
      try {
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          throw new Error("Offline");
        }
        const branches = await authApi.getPublicBranches(slug);
        await storage.setCatalog(key, branches);
        return branches;
      } catch (err) {
        if (!isOfflineOutageError(err)) throw err;
        const cached = await storage.getCatalog<PublicBranch[]>(key);
        if (cached && cached.length > 0) return cached;
        throw err;
      }
    },
    enabled: mode === "pin" && tenantSlug.trim().length >= 2,
    retry: false,
  });

  useEffect(() => {
    if (branchesQuery.data && branchesQuery.data.length > 0) {
      const stillValid = branchesQuery.data.some((b) => b.id === selectedBranchId);
      if (!stillValid) {
        setSelectedBranchId(branchesQuery.data[0].id);
      }
    } else if (branchesQuery.data && branchesQuery.data.length === 0) {
      setSelectedBranchId("");
    }
  }, [branchesQuery.data, selectedBranchId]);

  const submitPin = async (pinValue: string) => {
    if (pinValue.length !== 4 || !selectedBranchId) return;
    setError(null);
    setLoading(true);
    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        throw new Error("Offline");
      }
      const resp = await authApi.loginPin({
        pin: pinValue,
        branch_id: selectedBranchId,
      });
      await cacheBranchAuthSnapshot(selectedBranchId, resp);
      useSyncStore.getState().setOfflineOperator(false, null);
      useSyncStore.getState().setOnline(true);
      setAuth(resp);
      void getSyncEngine().then((eng) =>
        eng.syncBranchNow(selectedBranchId, useSyncStore.getState().deviceId),
      );
    } catch (err) {
      if (isOfflineOutageError(err)) {
        try {
          useSyncStore.getState().setOnline(false);
          await attemptOfflinePinSwitch(selectedBranchId, pinValue);
          return;
        } catch (offlineErr) {
          setPin("");
          setError(
            offlineErr instanceof Error ? offlineErr.message : "Offline PIN mismatch",
          );
          return;
        }
      }
      setPin("");
      setError(err instanceof ApiError ? err.message : "PIN sign-in failed");
    } finally {
      setLoading(false);
    }
  };

  const handleDigit = (digit: string) => {
    if (loading || pin.length >= 4) return;
    const next = pin + digit;
    setPin(next);
    setError(null);
    if (next.length === 4) {
      void submitPin(next);
    }
  };

  const handleBackspace = () => {
    if (loading) return;
    setPin((prev) => prev.slice(0, -1));
    setError(null);
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const resp = await authApi.loginEmail(email.trim(), password);
      if (resp.user.branch_id) {
        await cacheBranchAuthSnapshot(resp.user.branch_id, resp);
      }
      useSyncStore.getState().setOfflineOperator(false, null);
      useSyncStore.getState().setOnline(true);
      setAuth(resp);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Sign-in failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-[#F6F6F3] px-3 py-4 text-[#141619] dark:bg-[#0E1114] dark:text-[#F1F3F5] sm:px-6">
      <div className="w-full max-w-md space-y-3">
        {/* Compact Brand Bar */}
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#047857] text-white shadow-sm">
              <UtensilsCrossed className="h-4 w-4" />
            </div>
            <div>
              <p className="text-base font-bold leading-tight tracking-tight">RestaurantOS</p>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">POS Terminal</p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setDarkMode(!darkMode)}
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-700 transition hover:bg-zinc-100 active:scale-[0.98] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200"
            aria-label="Toggle theme"
          >
            {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>

        {/* Auth Card */}
        <div className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-[#161A1E] sm:p-5">
          <div className="mb-4 grid grid-cols-2 gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
            <button
              type="button"
              onClick={() => {
                setMode("pin");
                setError(null);
              }}
              className={`flex h-9 items-center justify-center gap-1.5 rounded-md text-xs font-semibold transition ${
                mode === "pin"
                  ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-600 dark:text-zinc-400"
              }`}
            >
              <KeyRound className="h-3.5 w-3.5" />
              PIN
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("email");
                setError(null);
              }}
              className={`flex h-9 items-center justify-center gap-1.5 rounded-md text-xs font-semibold transition ${
                mode === "email"
                  ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-600 dark:text-zinc-400"
              }`}
            >
              <Mail className="h-3.5 w-3.5" />
              Owner
            </button>
          </div>

          {error && (
            <div
              role="alert"
              className="mb-3 rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200"
            >
              {error}
            </div>
          )}

          {mode === "pin" ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label
                    htmlFor="workspace-slug"
                    className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400"
                  >
                    Slug
                  </label>
                  <div className="relative">
                    <Building2 className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-zinc-400" />
                    <input
                      id="workspace-slug"
                      type="text"
                      value={tenantSlug}
                      onChange={(e) => setTenantSlug(e.target.value)}
                      className="h-9 w-full rounded-lg border border-zinc-300 bg-white pr-2 pl-8 text-xs font-medium text-zinc-900 focus:border-[#047857] focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="branch-select"
                    className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400"
                  >
                    Branch
                  </label>
                  <select
                    id="branch-select"
                    value={selectedBranchId}
                    onChange={(e) => setSelectedBranchId(e.target.value)}
                    disabled={branchesQuery.isLoading || !branchesQuery.data?.length}
                    className="h-9 w-full rounded-lg border border-zinc-300 bg-white px-2 text-xs font-medium text-zinc-900 focus:border-[#047857] focus:outline-none disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  >
                    {branchesQuery.isLoading && <option value="">Loading...</option>}
                    {branchesQuery.isError && <option value="">Not found</option>}
                    {branchesQuery.data?.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.code})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex items-center justify-center gap-4 rounded-xl border border-zinc-200 bg-zinc-50 py-3 dark:border-zinc-800 dark:bg-zinc-900/60">
                {[0, 1, 2, 3].map((idx) => {
                  const filled = idx < pin.length;
                  return (
                    <div
                      key={idx}
                      className={`h-3.5 w-3.5 rounded-full border-2 transition ${
                        filled
                          ? "scale-110 border-[#047857] bg-[#047857]"
                          : "border-zinc-300 bg-white dark:border-zinc-600 dark:bg-zinc-800"
                      }`}
                    />
                  );
                })}
              </div>

              <div className="grid grid-cols-3 gap-2">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((digit) => (
                  <button
                    key={digit}
                    type="button"
                    disabled={loading || !selectedBranchId}
                    onClick={() => handleDigit(digit)}
                    className="font-mono-num h-12 rounded-lg border border-zinc-200 bg-zinc-50 text-lg font-semibold text-zinc-900 transition hover:bg-zinc-100 active:scale-[0.97] disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700"
                  >
                    {digit}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    setPin("");
                    setError(null);
                  }}
                  className="h-12 rounded-lg border border-zinc-200 bg-zinc-50 text-[11px] font-bold uppercase text-zinc-600 transition hover:bg-zinc-100 active:scale-[0.97] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={loading || !selectedBranchId}
                  onClick={() => handleDigit("0")}
                  className="font-mono-num h-12 rounded-lg border border-zinc-200 bg-zinc-50 text-lg font-semibold text-zinc-900 transition hover:bg-zinc-100 active:scale-[0.97] disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700"
                >
                  0
                </button>
                <button
                  type="button"
                  disabled={loading || pin.length === 0}
                  onClick={handleBackspace}
                  aria-label="Backspace"
                  className="flex h-12 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-700 transition hover:bg-zinc-100 active:scale-[0.97] disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                >
                  <Delete className="h-4 w-4" />
                </button>
              </div>

              <button
                type="button"
                disabled={loading || pin.length !== 4 || !selectedBranchId}
                onClick={() => void submitPin(pin)}
                className="h-11 w-full rounded-xl bg-[#047857] px-4 text-sm font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {loading ? "Signing in..." : "Unlock"}
              </button>
            </div>
          ) : (
            <form onSubmit={handleEmailSubmit} className="space-y-3">
              <div>
                <label
                  htmlFor="owner-email"
                  className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
                >
                  Email
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute top-3 left-3 h-4 w-4 text-zinc-400" />
                  <input
                    id="owner-email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="owner@goldenlotus.mm"
                    className="h-10 w-full rounded-lg border border-zinc-300 bg-white pr-3 pl-9 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#047857] focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="owner-password"
                  className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
                >
                  Password
                </label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute top-3 left-3 h-4 w-4 text-zinc-400" />
                  <input
                    id="owner-password"
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Password"
                    className="h-10 w-full rounded-lg border border-zinc-300 bg-white pr-3 pl-9 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#047857] focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="h-11 w-full rounded-xl bg-[#047857] px-4 text-sm font-bold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
              >
                {loading ? "Signing in..." : "Sign In"}
              </button>
            </form>
          )}

          {/* Compact Demo Quick-Fill */}
          <div className="mt-3.5 border-t border-zinc-200 pt-3 dark:border-zinc-800">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold text-zinc-400">Demo:</span>
              {[
                { label: "Cashier 1111", pinVal: "1111" },
                { label: "Waiter 2222", pinVal: "2222" },
                { label: "KDS 3333", pinVal: "3333" },
              ].map((d) => (
                <button
                  key={d.pinVal}
                  type="button"
                  onClick={() => {
                    setMode("pin");
                    setTenantSlug("golden-lotus");
                    setPin("");
                    if (selectedBranchId) {
                      setPin(d.pinVal);
                      void submitPin(d.pinVal);
                    }
                  }}
                  className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] font-medium text-zinc-700 hover:border-[#047857] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                >
                  {d.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  setMode("email");
                  setEmail("owner@goldenlotus.mm");
                  setPassword("Owner@1234");
                  setError(null);
                }}
                className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] font-medium text-zinc-700 hover:border-[#047857] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
              >
                Owner
              </button>
            </div>

            <div className="mt-2.5 flex items-center justify-between">
              <button
                type="button"
                onClick={() => setShowServerConfig((v) => !v)}
                className="flex items-center gap-1 text-[11px] font-medium text-zinc-500 hover:text-zinc-800 dark:text-zinc-400"
              >
                <Settings2 className="h-3 w-3" />
                Server URL
              </button>
            </div>

            {showServerConfig && (
              <div className="mt-2 flex gap-1.5">
                <input
                  id="api-base-url"
                  type="url"
                  value={serverUrlDraft}
                  onChange={(e) => setServerUrlDraft(e.target.value)}
                  placeholder="http://192.168.1.50:8080"
                  className="h-8 min-w-0 flex-1 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                />
                <button
                  type="button"
                  onClick={() => {
                    setApiBaseUrl(serverUrlDraft);
                    setShowServerConfig(false);
                  }}
                  className="h-8 rounded-lg bg-zinc-900 px-3 text-xs font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900"
                >
                  Save
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
