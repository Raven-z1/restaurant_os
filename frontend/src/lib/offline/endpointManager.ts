import { usePosStore } from "../../store/usePosStore";
import { useSyncStore, type ConnectionMode } from "../../store/useSyncStore";

export interface HubHealthResponse {
  status: string;
  cloud_connected?: boolean;
  pending_upstream_count?: number;
  last_synced_at?: string | null;
  hub_mode?: boolean;
}

export function normalizeEndpointUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function applyConnectionMode(
  mode: ConnectionMode,
  hubUrl: string,
  cloudUrl?: string,
): void {
  const normalizedHub = normalizeEndpointUrl(hubUrl);
  const currentCloud = useSyncStore.getState().cloudBaseUrl;
  const normalizedCloud =
    cloudUrl !== undefined ? normalizeEndpointUrl(cloudUrl) : currentCloud;

  useSyncStore.getState().setConnectionConfig(mode, normalizedHub, normalizedCloud);
  const targetBaseUrl = mode === "hub" ? normalizedHub : normalizedCloud;
  usePosStore.getState().setApiBaseUrl(targetBaseUrl);
}

export function getActiveApiBaseUrl(): string {
  const syncState = useSyncStore.getState();
  if (syncState.connectionMode === "hub" && syncState.hubUrl) {
    return normalizeEndpointUrl(syncState.hubUrl);
  }
  return usePosStore.getState().apiBaseUrl || "";
}

export async function testEndpointHealth(url: string): Promise<HubHealthResponse> {
  const base = normalizeEndpointUrl(url);
  if (!base) {
    throw new Error("Enter a valid Hub or Server URL (e.g. http://192.168.1.50:8080)");
  }
  const resp = await fetch(`${base}/health`, {
    method: "GET",
    signal: AbortSignal.timeout(3500),
  });
  if (!resp.ok) {
    throw new Error(`Health check returned HTTP ${resp.status}`);
  }
  return (await resp.json()) as HubHealthResponse;
}
