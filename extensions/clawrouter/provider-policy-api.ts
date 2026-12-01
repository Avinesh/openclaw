import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import type {
  ProviderFastModePolicyContext,
  ProviderNativeWebSearchPolicyContext,
  ProviderResponseModelEquivalenceContext,
} from "openclaw/plugin-sdk/provider-model-types";
import {
  asOptionalRecord,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  clawRouterProviderPaths,
  isClawRouterRouteId,
  normalizeClawRouterApiBaseUrl,
  normalizeClawRouterRootUrl,
} from "./base-url.js";

export const CLAWROUTER_ROUTE_METADATA_KEY = "clawrouterRoute";

export type ClawRouterRouteMetadata = {
  catalogProviderId?: string;
  manifestEndpoint?: string;
  api: NonNullable<ModelDefinitionConfig["api"]>;
  baseUrl: string;
  upstreamModel?: string;
  serviceTiers?: string[];
  permittedServiceTiers?: string[];
  hostedWebSearch?: true;
};

export function readClawRouterTransport(
  params: ProviderRuntimeModel["params"],
): Pick<ClawRouterRouteMetadata, "api" | "baseUrl" | "upstreamModel"> | undefined {
  const row = asOptionalRecord(params?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  const baseUrl = normalizeOptionalString(row?.baseUrl);
  const api = normalizeOptionalString(row?.api);
  if (
    !baseUrl ||
    (api !== "openai-responses" &&
      api !== "openai-completions" &&
      api !== "anthropic-messages" &&
      api !== "google-generative-ai" &&
      api !== "bedrock-converse-stream")
  ) {
    return undefined;
  }
  const upstreamModel = normalizeOptionalString(row?.upstreamModel);
  return {
    api,
    baseUrl,
    ...(upstreamModel ? { upstreamModel } : {}),
  };
}

const catalogRouteFacts = {
  parameter: CLAWROUTER_ROUTE_METADATA_KEY,
  fields: {
    upstreamModel: "string",
    hostedWebSearch: "boolean",
    serviceTiers: "string[]",
    permittedServiceTiers: "string[]",
  },
} as const;

export function describeCatalogModelRoute(
  model: Pick<ModelDefinitionConfig, "api" | "baseUrl" | "params">,
  providerBaseUrl: string,
) {
  const baseUrl = model.baseUrl ?? providerBaseUrl;
  if (baseUrl === normalizeClawRouterApiBaseUrl(providerBaseUrl)) {
    return catalogRouteFacts;
  }
  const route = asOptionalRecord(model.params?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  const paths = clawRouterProviderPaths(route?.catalogProviderId);
  if (paths && route) {
    const root = normalizeClawRouterRootUrl(providerBaseUrl);
    const native = root + paths.native;
    const suffix = baseUrl.slice(native.length);
    const nativeMount =
      baseUrl.startsWith(native) &&
      /^(?:\/(?:anthropic|compatibility\/v1|v\d+(?:alpha|beta)?))?$/u.test(suffix);
    const manifest =
      model.api === "bedrock-converse-stream" &&
      isClawRouterRouteId(route.manifestEndpoint) &&
      baseUrl === `${root}${paths.proxy}/${route.manifestEndpoint}`;
    if (nativeMount || manifest) {
      // Both kinds are rooted below the configured catalog. Other offer paths stay live-only.
      return {
        ...catalogRouteFacts,
        publicPath: baseUrl.slice(providerBaseUrl.replace(/\/+$/u, "").length + 1),
      };
    }
  }
  return catalogRouteFacts;
}

/**
 * Routed ids are `<vendor>/<upstream>`; the upstream reports its own id without the vendor
 * namespace. Any other response id, or a different vendor, is a real reroute.
 */
export function isResponseModelEquivalent(params: ProviderResponseModelEquivalenceContext) {
  if (params.provider.trim().toLowerCase() !== "clawrouter") {
    return false;
  }
  const separator = params.requestedModelId.indexOf("/");
  const upstream = separator > 0 ? params.requestedModelId.slice(separator + 1) : "";
  return upstream.length > 0 && params.responseModelId === upstream;
}

/** Catalog support and per-key admission apply only to the exact resolved route. */
export function resolveNativeWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const searchProvider = ctx.config?.tools?.web?.search?.provider?.trim().toLowerCase();
  const route = asOptionalRecord(ctx.modelParams?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  return (
    ctx.provider === "clawrouter" &&
    ctx.config?.tools?.web?.search?.enabled !== false &&
    (!searchProvider || searchProvider === "auto" || searchProvider === "openai") &&
    ctx.api === "openai-responses" &&
    route?.api === ctx.api &&
    route.baseUrl === ctx.baseUrl &&
    route.hostedWebSearch === true
  );
}

// Catalog tier facts belong to the exact selected route, never a model-name guess.
export function resolveClawRouterServiceTiers(
  model: Pick<ProviderRuntimeModel, "api" | "baseUrl" | "params">,
  scope: "permitted" | "direct" = "permitted",
): string[] | undefined {
  const route = asOptionalRecord(model.params?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  if (
    model.api !== "openai-responses" ||
    route?.api !== model.api ||
    route.baseUrl !== model.baseUrl
  ) {
    return undefined;
  }
  const tiers = normalizeTrimmedStringList(route.serviceTiers);
  if (Array.isArray(route.permittedServiceTiers)) {
    const permitted = normalizeTrimmedStringList(route.permittedServiceTiers);
    // Direct requests keep their explicit speed; only the service can reject a priced tier.
    return scope === "direct" ? [...new Set([...tiers, ...permitted])] : permitted;
  }
  return tiers.length > 0 ? tiers : undefined;
}

export function resolveServiceTiers(
  ctx: ProviderFastModePolicyContext,
): readonly string[] | undefined {
  if (ctx.provider !== "clawrouter" || ctx.runtimeId !== "openclaw") {
    return undefined;
  }
  return resolveClawRouterServiceTiers({
    api: ctx.api ?? "",
    baseUrl: ctx.baseUrl ?? "",
    params: ctx.modelParams,
  });
}

export function resolveFastModeSupport(ctx: ProviderFastModePolicyContext): boolean | undefined {
  if (ctx.runtimeId !== "openclaw") {
    return undefined;
  }
  return resolveServiceTiers(ctx)?.includes("priority") ?? false;
}
