const CLAWROUTER_DEFAULT_BASE_URL = "https://clawrouter.openclaw.ai";

export function normalizeClawRouterRootUrl(baseUrl: string | undefined): string {
  const normalized = (baseUrl?.trim() || CLAWROUTER_DEFAULT_BASE_URL).replace(/\/+$/, "");
  return normalized.endsWith("/v1") ? normalized.slice(0, -3) : normalized;
}

export function normalizeClawRouterApiBaseUrl(baseUrl: string | undefined): string {
  return `${normalizeClawRouterRootUrl(baseUrl)}/v1`;
}

export function isClawRouterRouteId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]*$/u.test(value);
}

export function clawRouterProviderPaths(providerId: unknown) {
  return isClawRouterRouteId(providerId)
    ? { native: `/v1/native/${providerId}`, proxy: `/v1/proxy/${providerId}` }
    : undefined;
}
