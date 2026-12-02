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
            offlineErr instanceof Error
              ? offlineErr.message
              : "Offline PIN verification failed",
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
      setError(err instanceof ApiError ? err.message : "Email sign-in failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-[100dvh] bg-[#F6F6F3] px-4 py-6 text-[#141619] dark:bg-[#0E1114] dark:text-[#F1F3F5] sm:px-6 lg:flex lg:items-center lg:justify-center">
      <div className="mx-auto grid w-full max-w-5xl gap-8 lg:grid-cols-[1fr_440px] lg:items-center">
        <div className="flex flex-col justify-between space-y-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#047857] text-white shadow-sm">
                <UtensilsCrossed className="h-5 w-5" />
              </div>
              <div>
                <p className="text-lg font-bold tracking-tight">RestaurantOS</p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Multi-Branch Floor & Billing POS
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setDarkMode(!darkMode)}
              className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-700 transition hover:bg-zinc-100 active:scale-[0.98] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              aria-label="Toggle color theme"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>

          <div className="space-y-3">
            <h1 className="text-3xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100 sm:text-4xl">
              Fast floor service for Yangon and Mandalay dining rooms.
            </h1>
            <p className="max-w-[56ch] text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
              Sign in with a 4-digit branch staff PIN to manage tables, kitchen orders, split bills,
              KBZPay and WavePay mixed settlements, or sign in as Owner for multi-branch controls.
            </p>
          </div>

          <div className="rounded-xl border border-zinc-200/90 bg-white p-4 dark:border-zinc-800 dark:bg-[#161A1E]">
            <p className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Demo Workspace Quick Fill
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  setMode("pin");
                  setTenantSlug("golden-lotus");
                  setPin("");
                  if (selectedBranchId) {
                    setPin("1111");
                    void submitPin("1111");
                  }
                }}
                className="min-h-[38px] rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium text-zinc-800 transition hover:border-[#047857] hover:bg-emerald-50 active:scale-[0.98] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:border-emerald-500"
              >
                Cashier PIN: 1111
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("pin");
                  setTenantSlug("golden-lotus");
                  setPin("");
                  if (selectedBranchId) {
                    setPin("2222");
                    void submitPin("2222");
                  }
                }}
                className="min-h-[38px] rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium text-zinc-800 transition hover:border-[#047857] hover:bg-emerald-50 active:scale-[0.98] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:border-emerald-500"
              >
                Waiter PIN: 2222
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("pin");
                  setTenantSlug("golden-lotus");
                  setPin("");
                  if (selectedBranchId) {
                    setPin("3333");
                    void submitPin("3333");
                  }
                }}
                className="min-h-[38px] rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium text-zinc-800 transition hover:border-[#047857] hover:bg-emerald-50 active:scale-[0.98] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:border-emerald-500"
              >
                Kitchen PIN: 3333
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("email");
                  setEmail("owner@goldenlotus.mm");
                  setPassword("Owner@1234");
                  setError(null);
                }}
                className="min-h-[38px] rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-medium text-zinc-800 transition hover:border-[#047857] hover:bg-emerald-50 active:scale-[0.98] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:border-emerald-500"
              >
                Fill Owner Login
              </button>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-[#161A1E] sm:p-6">
          <div className="mb-5 grid grid-cols-2 gap-1.5 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
            <button
              type="button"
              onClick={() => {
                setMode("pin");
                setError(null);
              }}
              className={`flex min-h-[42px] items-center justify-center gap-2 rounded-lg text-sm font-semibold transition ${
                mode === "pin"
                  ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
              }`}
            >
              <KeyRound className="h-4 w-4" />
              Staff PIN
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("email");
                setError(null);
              }}
              className={`flex min-h-[42px] items-center justify-center gap-2 rounded-lg text-sm font-semibold transition ${
                mode === "email"
                  ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
              }`}
            >
              <Mail className="h-4 w-4" />
              Owner Email
            </button>
          </div>

          {error && (
            <div
              role="alert"
              className="mb-4 rounded-lg border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-sm font-medium text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200"
            >
              {error}
            </div>
          )}

          {mode === "pin" ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="workspace-slug"
                    className="mb-1.5 block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
                  >
                    Restaurant Slug
                  </label>
                  <div className="relative">
                    <Building2 className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-zinc-400" />
                    <input
                      id="workspace-slug"
                      type="text"
                      value={tenantSlug}
                      onChange={(e) => setTenantSlug(e.target.value)}
                      className="min-h-[42px] w-full rounded-lg border border-zinc-300 bg-white pl-9 pr-3 text-sm text-zinc-900 focus:border-[#047857] focus:outline-none focus:ring-2 focus:ring-[#047857]/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="branch-select"
                    className="mb-1.5 block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
                  >
                    Branch Terminal
                  </label>
                  <select
                    id="branch-select"
                    value={selectedBranchId}
                    onChange={(e) => setSelectedBranchId(e.target.value)}
                    disabled={branchesQuery.isLoading || !branchesQuery.data?.length}
                    className="min-h-[42px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm text-zinc-900 focus:border-[#047857] focus:outline-none focus:ring-2 focus:ring-[#047857]/20 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  >
                    {branchesQuery.isLoading && <option value="">Loading branches...</option>}
                    {branchesQuery.isError && <option value="">Workspace not found</option>}
                    {branchesQuery.data?.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.code})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-200 bg-zinc-50 py-3.5 text-center dark:border-zinc-800 dark:bg-zinc-900/60">
                <p className="mb-2 text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  Enter 4-Digit Staff PIN
                </p>
                <div className="flex justify-center gap-4">
                  {[0, 1, 2, 3].map((idx) => {
                    const filled = idx < pin.length;
                    return (
                      <div
                        key={idx}
                        className={`h-4 w-4 rounded-full border-2 transition ${
                          filled
                            ? "border-[#047857] bg-[#047857] scale-110"
                            : "border-zinc-300 bg-white dark:border-zinc-600 dark:bg-zinc-800"
                        }`}
                      />
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((digit) => (
                  <button
                    key={digit}
                    type="button"
                    disabled={loading || !selectedBranchId}
                    onClick={() => handleDigit(digit)}
                    className="font-mono-num min-h-[54px] rounded-lg border border-zinc-200 bg-zinc-50 text-xl font-semibold text-zinc-900 transition hover:bg-zinc-100 active:scale-[0.97] disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700"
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
                  className="min-h-[54px] rounded-lg border border-zinc-200 bg-zinc-50 text-xs font-semibold uppercase tracking-wide text-zinc-600 transition hover:bg-zinc-100 active:scale-[0.97] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={loading || !selectedBranchId}
                  onClick={() => handleDigit("0")}
                  className="font-mono-num min-h-[54px] rounded-lg border border-zinc-200 bg-zinc-50 text-xl font-semibold text-zinc-900 transition hover:bg-zinc-100 active:scale-[0.97] disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700"
                >
                  0
                </button>
                <button
                  type="button"
                  disabled={loading || pin.length === 0}
                  onClick={handleBackspace}
                  aria-label="Backspace"
                  className="flex min-h-[54px] items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-700 transition hover:bg-zinc-100 active:scale-[0.97] disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                >
                  <Delete className="h-5 w-5" />
                </button>
              </div>

              <button
                type="button"
                disabled={loading || pin.length !== 4 || !selectedBranchId}
                onClick={() => void submitPin(pin)}
                className="min-h-[46px] w-full rounded-lg bg-[#047857] px-4 text-sm font-semibold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {loading ? "Signing in..." : "Unlock POS Terminal"}
              </button>
            </div>
          ) : (
            <form onSubmit={handleEmailSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="owner-email"
                  className="mb-1.5 block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
                >
                  Email Address
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-zinc-400" />
                  <input
                    id="owner-email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="owner@goldenlotus.mm"
                    className="min-h-[44px] w-full rounded-lg border border-zinc-300 bg-white pl-9 pr-3 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#047857] focus:outline-none focus:ring-2 focus:ring-[#047857]/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="owner-password"
                  className="mb-1.5 block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
                >
                  Password
                </label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-zinc-400" />
                  <input
                    id="owner-password"
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter password"
                    className="min-h-[44px] w-full rounded-lg border border-zinc-300 bg-white pl-9 pr-3 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#047857] focus:outline-none focus:ring-2 focus:ring-[#047857]/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="min-h-[46px] w-full rounded-lg bg-[#047857] px-4 text-sm font-semibold text-white transition hover:bg-[#065F46] active:scale-[0.98] disabled:opacity-50"
              >
                {loading ? "Signing in..." : "Sign In as Owner"}
              </button>
            </form>
          )}

          <div className="mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800">
            <button
              type="button"
              onClick={() => setShowServerConfig((v) => !v)}
              className="flex items-center gap-1.5 text-xs font-medium text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              <Settings2 className="h-3.5 w-3.5" />
              API Endpoint Settings
            </button>
            {showServerConfig && (
              <div className="mt-2.5 space-y-2">
                <label
                  htmlFor="api-base-url"
                  className="block text-xs font-medium text-zinc-600 dark:text-zinc-400"
                >
                  Backend Base URL (leave empty for local dev proxy)
                </label>
                <div className="flex gap-2">
                  <input
                    id="api-base-url"
                    type="url"
                    value={serverUrlDraft}
                    onChange={(e) => setServerUrlDraft(e.target.value)}
                    placeholder="http://192.168.1.10:8000"
                    className="min-h-[38px] flex-1 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setApiBaseUrl(serverUrlDraft);
                      setShowServerConfig(false);
                    }}
                    className="min-h-[38px] rounded-lg bg-zinc-900 px-3 text-xs font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    Save
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
