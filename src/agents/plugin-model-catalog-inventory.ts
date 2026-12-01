import { MODEL_CATALOG_THINKING_LEVELS } from "@openclaw/model-catalog-core/model-catalog-types";
import { ModelInferenceCapabilitiesSchema } from "@openclaw/model-catalog-core/model-inference-capabilities";
import { normalizeConfiguredProviderCatalogModelRef } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { asOptionalRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { createModelProviderRouteOverrideResolver } from "../config/model-provider-config.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ModelCompatSchema } from "../config/zod-schema.model-compat.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.types.js";
import { resolveProviderPolicySurfaceForOwner } from "../plugins/provider-public-artifacts.js";
import { normalizeProviderModelsForConfig } from "./models-config.providers.catalog.js";
import { runProviderIsolatedSync } from "./provider-failure-isolation.js";

// Do not persist a signed URL, userinfo or an opaque path that may itself be a credential.
function cacheableEndpoint(value: string, declared?: string, publicEndpoint?: string): boolean {
  const url = URL.parse(value);
  return Boolean(
    url &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (value === declared ||
      value === publicEndpoint ||
      /^https?:\/\/[a-z\d.:[\]-]+(?:\/(?:api(?:\/|$))?(?:v\d+(?:beta)?)?)?\/?$/iu.test(value)),
  );
}

const inventoryCompat = ModelCompatSchema.unwrap().strip();
const effortMapKeys = [...MODEL_CATALOG_THINKING_LEVELS, "adaptive", "ultra", "none"];

function projectLevelMap<T extends string | null>(
  map: Partial<Record<string, T>> | undefined,
  keys: readonly string[],
): Partial<Record<string, T>> | undefined {
  if (!map) {
    return undefined;
  }
  return Object.fromEntries(
    keys.flatMap((key) => {
      const value = map[key];
      return typeof value === "string" || value === null ? [[key, value]] : [];
    }),
  );
}

function projectModel(
  model: ModelDefinitionConfig,
  baseUrl: string | undefined,
  routeParams?: ModelDefinitionConfig["params"],
): ModelDefinitionConfig | undefined {
  const inference = model.inference && ModelInferenceCapabilitiesSchema.safeParse(model.inference);
  const compat =
    model.compat &&
    inventoryCompat.safeParse({
      ...model.compat,
      reasoningEffortMap: projectLevelMap(model.compat.reasoningEffortMap, effortMapKeys),
      thinkingLevelLabels: projectLevelMap(model.compat.thinkingLevelLabels, effortMapKeys),
    });
  // Losing declared capabilities could turn a non-chat row into chat or change its wire route.
  if ((inference && !inference.success) || (compat && !compat.success)) {
    return undefined;
  }
  const cost = model.cost;
  const image = model.mediaInput?.image;
  return {
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl,
    params: routeParams,
    reasoning: model.reasoning,
    input: model.input,
    cost: cost && {
      input: cost.input,
      output: cost.output,
      cacheRead: cost.cacheRead,
      cacheWrite: cost.cacheWrite,
      tieredPricing: cost.tieredPricing?.map(({ input, output, cacheRead, cacheWrite, range }) => ({
        input,
        output,
        cacheRead,
        cacheWrite,
        range,
      })),
    },
    contextWindow: model.contextWindow,
    contextTokens: model.contextTokens,
    maxTokens: model.maxTokens,
    parameterCount: model.parameterCount,
    family: model.family,
    thinkingLevelMap: projectLevelMap(model.thinkingLevelMap, MODEL_CATALOG_THINKING_LEVELS),
    inference: inference?.data,
    compat: compat?.data,
    agentRuntime: model.agentRuntime && { id: model.agentRuntime.id },
    responseModelEquivalent: model.responseModelEquivalent,
    metadataSource: model.metadataSource,
    mediaInput: image && {
      image: {
        maxBytes: image.maxBytes,
        maxPixels: image.maxPixels,
        maxSidePx: image.maxSidePx,
        preferredSidePx: image.preferredSidePx,
        tokenMode: image.tokenMode,
      },
    },
  };
}

/** Project discovery into saved inventory, never a source of request credentials or arbitrary params. */
export function projectPluginModelCatalogProvider({
  provider,
  id,
  manifest,
  configured,
  authoredConfig,
  listedModels,
  mergedModels,
}: {
  provider: ModelProviderConfig;
  id: string;
  manifest?: PluginManifestRecord;
  configured?: ModelProviderConfig;
  authoredConfig?: OpenClawConfig;
  listedModels?: ModelDefinitionConfig[];
  mergedModels: ModelDefinitionConfig[];
}): (Omit<ModelProviderConfig, "baseUrl"> & { baseUrl?: string }) | undefined {
  const declared =
    manifest?.origin === "bundled" ? manifest.modelCatalog?.providers?.[id]?.baseUrl : undefined;
  const baseUrl = cacheableEndpoint(provider.baseUrl, declared) ? provider.baseUrl : undefined;
  if (!baseUrl && provider.baseUrl !== configured?.baseUrl) {
    return undefined;
  }
  const configuredRoutes = new Map(configured?.models?.map((model) => [model.id, model.baseUrl]));
  const scope = { providerIds: [id], stage: "saved catalog route policy" };
  const describeRoute =
    baseUrl && manifest && listedModels?.some((model) => model.params)
      ? runProviderIsolatedSync(
          scope,
          () => resolveProviderPolicySurfaceForOwner(manifest)?.describeCatalogModelRoute,
        )
      : undefined;
  const listedById = describeRoute && new Map(listedModels?.map((model) => [model.id, model]));
  const requestOverrides =
    describeRoute &&
    createModelProviderRouteOverrideResolver({
      provider: id,
      authoredConfig,
      canonicalizeModelId: normalizeConfiguredProviderCatalogModelRef,
    });
  // Match the same alias winner as the live catalog, but describe its accepted listing
  // before a configured display row inherits the provider's default transport.
  const sourceModels = listedById
    ? normalizeProviderModelsForConfig(id, {
        ...provider,
        models: mergedModels.map((model) => {
          const listed = listedById.get(model.id);
          if (listed || !model.params) {
            return listed ?? model;
          }
          const { params: _authoredParams, ...facts } = model;
          return facts;
        }),
      }).models
    : undefined;
  const sourceById = sourceModels && new Map(sourceModels.map((model) => [model.id, model]));
  const projectRoute = (model: ModelDefinitionConfig) => {
    const source = sourceById?.get(model.id);
    const api = source?.api ?? provider.api;
    if (!baseUrl || !api || !source?.params || !describeRoute) {
      return undefined;
    }
    const params = source.params;
    const endpoint = source.baseUrl ?? baseUrl;
    return runProviderIsolatedSync(scope, () => {
      const description = describeRoute({ api, baseUrl: endpoint, params }, baseUrl);
      if (!description) {
        return undefined;
      }
      const route = asOptionalRecord(params[description.parameter]);
      if (route?.api !== api || route.baseUrl !== endpoint) {
        return undefined;
      }
      // A metadata declaration grants no URL exception. A public subroute consists of
      // literal path segments below this already admitted provider URL.
      const path = description.publicPath;
      const publicEndpoint =
        typeof path === "string" && /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/iu.test(path)
          ? `${baseUrl.replace(/\/+$/u, "")}/${path}`
          : undefined;
      // A display-only row may inherit the owner's admitted public subroute. Explicit
      // request settings and model-level route pins stay on their authored transport.
      const admittedSubroute =
        endpoint === publicEndpoint && requestOverrides?.(model.id) === "none";
      const allowedApi = model.api ?? (admittedSubroute ? api : provider.api);
      const allowedEndpoint = model.baseUrl ?? (admittedSubroute ? publicEndpoint : baseUrl);
      if (
        api !== allowedApi ||
        endpoint !== allowedEndpoint ||
        !cacheableEndpoint(endpoint, declared, publicEndpoint)
      ) {
        return undefined;
      }
      const retained = Object.fromEntries(
        Object.entries(description.fields).flatMap(([key, type]) => {
          const value = route[key];
          return (type === "string" && typeof value === "string") ||
            (type === "boolean" && typeof value === "boolean") ||
            (type === "string[]" && isStringArray(value))
            ? [[key, value]]
            : [];
        }),
      );
      return {
        endpoint,
        params: { [description.parameter]: { ...retained, api, baseUrl: endpoint } },
      };
    });
  };
  const models = (provider.models ?? []).flatMap((model) => {
    const route = projectRoute(model);
    const configuredEndpoint = configuredRoutes.get(model.id) ?? configured?.baseUrl;
    const savedUrl = model.baseUrl === configuredEndpoint ? undefined : model.baseUrl;
    if (
      savedUrl !== undefined &&
      savedUrl !== route?.endpoint &&
      !cacheableEndpoint(savedUrl, declared)
    ) {
      return [];
    }
    return projectModel(model, savedUrl, route?.params) ?? [];
  });
  if (provider.models?.length && models.length === 0) {
    return undefined;
  }
  return {
    baseUrl,
    name: provider.name,
    icon:
      provider.icon?.source === "builtin"
        ? { source: "builtin", name: provider.icon.name }
        : undefined,
    api: provider.api,
    auth: provider.auth,
    authHeader: provider.authHeader,
    region: provider.region,
    maxTokens: provider.maxTokens,
    timeoutSeconds: provider.timeoutSeconds,
    injectNumCtxForOpenAICompat: provider.injectNumCtxForOpenAICompat,
    remote: provider.remote,
    agentRuntime: provider.agentRuntime && { id: provider.agentRuntime.id },
    models,
  };
}
