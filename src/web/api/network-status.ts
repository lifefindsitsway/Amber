import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { NETWORK_STATUS_REFRESH_MS, NETWORK_STATUS_REFRESH_SERVER_MS } from "../../shared/defaults.ts";
import { networkStatusDtoSchema, type NetworkStatusDto } from "../../shared/dto/network.ts";
import type { RunMode } from "../../shared/enums.ts";
import type { ApiClient } from "./client.ts";
import { useApi } from "./context.tsx";

/** One cache entry for the whole app: the sidebar keeps it fresh, everyone else reads it. */
export const NETWORK_STATUS_KEY = ["network", "status"] as const;

/** Reading the status probes nothing: the server only reports the proxy configuration and the outcome of the last real request through it. */
export function fetchNetworkStatus(client: ApiClient): Promise<NetworkStatusDto> {
  return client.get("/api/network/status", networkStatusDtoSchema);
}

/** Re-reads the status now, for whoever holds it (after a request that went out through the proxy, for instance). */
export function refreshNetworkStatus(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: NETWORK_STATUS_KEY });
}

/** Whether the page is on screen; a hidden page (another tab, a minimised window) polls nothing. */
function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const onChange = (): void => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}

/** Interval of the one poller: the desktop client follows a system proxy that can change at any moment; a server's comes from its environment. */
export function networkStatusRefreshMs(mode: RunMode | undefined): number {
  return mode === "server" ? NETWORK_STATUS_REFRESH_SERVER_MS : NETWORK_STATUS_REFRESH_MS;
}

/**
 * The network status. Exactly one subscriber polls (`poll: true`, the sidebar, mounted on every
 * page): while the page is visible it re-reads at the mode's interval and once more right when the
 * page comes back. Every other subscriber shares that cache entry and never triggers a read of its
 * own once the entry holds data; before that, the first one mounted fetches and the others join
 * the same request. A failed read is not retried sooner than the next tick: the app's queries do
 * not retry and do not refetch on focus.
 */
export function useNetworkStatus(options: { poll?: boolean } = {}) {
  const client = useApi();
  const poll = options.poll === true;
  const visible = useDocumentVisible();
  const query = useQuery({
    queryKey: NETWORK_STATUS_KEY,
    queryFn: () => fetchNetworkStatus(client),
    ...(poll ? { refetchInterval: visible ? networkStatusRefreshMs(client.mode) : false, refetchIntervalInBackground: false } : { staleTime: Infinity }),
  });
  const { refetch } = query;
  const wasVisible = useRef(visible);
  useEffect(() => {
    // Coming back from hidden: the status may be one change behind, so read it right away.
    if (poll && visible && !wasVisible.current) void refetch();
    wasVisible.current = visible;
  }, [poll, visible, refetch]);
  return query;
}

/** Whether proxied requests go through the Windows system proxy (desktop client) rather than a proxy from the environment. */
export function usesSystemProxy(status: NetworkStatusDto | undefined, mode: RunMode | undefined): boolean {
  return (status?.source ?? (mode === "server" ? "env" : "system")) === "system";
}

/** `usesSystemProxy` for the shared status, following it as it changes; before the first read the run mode decides. */
export function useSystemProxyRoute(): boolean {
  const client = useApi();
  return usesSystemProxy(useNetworkStatus().data, client.mode);
}
