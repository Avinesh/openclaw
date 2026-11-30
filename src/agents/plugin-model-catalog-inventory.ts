import { MODEL_CATALOG_THINKING_LEVELS } from "@openclaw/model-catalog-core/model-catalog-types";
import { ModelInferenceCapabilitiesSchema } from "@openclaw/model-catalog-core/model-inference-capabilities";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import { ModelCompatSchema } from "../config/zod-schema.model-compat.js";

// Do not persist a signed URL, userinfo or an opaque path that may itself be a credential.
function cacheableEndpoint(value: string, declared?: string): boolean {
  const url = URL.parse(value);
  return Boolean(
    url &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (value === declared ||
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
  declared?: string,
  configuredEndpoint?: string,
): ModelDefinitionConfig | undefined {
  const baseUrl = model.baseUrl === configuredEndpoint ? undefined : model.baseUrl;
  if (baseUrl !== undefined && !cacheableEndpoint(baseUrl, declared)) {
    return undefined;
  }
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
export function projectPluginModelCatalogProvider(
  provider: ModelProviderConfig,
  declared?: string,
  configured?: ModelProviderConfig,
): (Omit<ModelProviderConfig, "baseUrl"> & { baseUrl?: string }) | undefined {
  const baseUrl = cacheableEndpoint(provider.baseUrl, declared) ? provider.baseUrl : undefined;
  if (!baseUrl && provider.baseUrl !== configured?.baseUrl) {
    return undefined;
  }
  const configuredRoutes = new Map(configured?.models?.map((model) => [model.id, model.baseUrl]));
  const models = (provider.models ?? []).flatMap(
    (model) =>
      projectModel(model, declared, configuredRoutes.get(model.id) ?? configured?.baseUrl) ?? [],
  );
  if (models.length !== (provider.models?.length ?? 0)) {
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
