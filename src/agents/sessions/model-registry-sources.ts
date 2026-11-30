import { dirname } from "node:path";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { ModelCompatConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { canAccess } from "../../infra/path-existence.js";
import type { ModelRequestHeaders } from "../../llm/types.js";
import { planEffectiveModelCatalogRows } from "../../model-catalog/index.js";
import { buildEffectiveManifestProviderConfig } from "../../plugins/provider-catalog.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { hasUsableCustomProviderApiKey } from "../model-auth-provider-config.js";
import { resolveManagedSecretRefRuntimeProviderAuth } from "../model-auth-runtime-config.js";
import { mergeProviderModels, type ProviderModelCatalog } from "../models-config.merge.js";
import { getPluginModelCatalogBinding } from "../plugin-model-catalog-binding.js";
import { loadPersistedPluginModelCatalogs } from "../plugin-model-catalog-execution.js";
import type { PersistedPluginModelCatalog } from "../plugin-model-catalog-read.types.js";
import { filterGeneratedPluginModelCatalogProviders } from "../plugin-model-catalog.js";
import { authStorageCatalogReaders } from "./auth-storage-projection.js";
import type { AuthStorageData } from "./auth-storage-types.js";
import type { AuthStorage } from "./auth-storage.core.js";
import type { ModelsConfig, ProviderAuthMode } from "./model-registry-schema.js";

export type ModelRegistryCatalogAuth = {
  authStore?: AuthProfileStore;
  credentials?: Readonly<AuthStorageData>;
  env?: NodeJS.ProcessEnv;
};

export type RegistryProviderSources = Record<
  string,
  ProviderModelCatalog &
    Pick<ModelsConfig["providers"][string], "apiKey" | "auth" | "authHeader"> & {
      headers?: Record<string, string>;
    }
>;

export function captureProviderSource(
  ...[provider, source]:
    | [provider: RegistryProviderSources[string], source: "authored"]
    | [provider: ProviderModelCatalog, source: "static" | "composed"]
): RegistryProviderSources[string] {
  return {
    ...(source === "authored"
      ? provider
      : { api: provider.api, baseUrl: provider.baseUrl, compat: provider.compat }),
    models: provider.models?.map((model) => {
      const { headers: _headers, ...inventory } = model;
      const maxTokensSource: typeof model.maxTokensSource =
        source === "composed"
          ? model.maxTokensSource
          : source === "static"
            ? "discovered"
            : "configured";
      return Object.assign(source === "authored" ? model : inventory, {
        api: model.api ?? provider.api,
        baseUrl: model.baseUrl ?? provider.baseUrl,
        maxTokensSource,
        compat: source === "composed" ? model.compat : mergeCompat(provider.compat, model.compat),
      });
    }),
  };
}

export function cloneMapValues<T extends object>(source: ReadonlyMap<string, T>): Map<string, T> {
  return new Map([...source].map(([key, value]) => [key, { ...value }]));
}

export function storeModelHeaders(
  target: Map<string, Record<string, string>>,
  providerName: string,
  modelId: string,
  headers?: Record<string, string>,
): void {
  const key = JSON.stringify([providerName, modelId]);
  if (!headers || Object.keys(headers).length === 0) {
    target.delete(key);
    return;
  }
  target.set(key, headers);
}

function mergeCompat(
  baseCompat: ProviderModelCatalog["compat"],
  overrideCompat: ProviderModelCatalog["compat"],
): ProviderModelCatalog["compat"] {
  if (!overrideCompat) {
    return baseCompat;
  }

  const merged = { ...baseCompat, ...overrideCompat };
  for (const routing of ["openRouterRouting", "vercelGatewayRouting"] as const) {
    if (baseCompat?.[routing] || overrideCompat[routing]) {
      merged[routing] = { ...baseCompat?.[routing], ...overrideCompat[routing] };
    }
  }
  return merged;
}

export async function readDiskCatalogs(
  authStorage: AuthStorage,
  modelsJsonPath: string,
  options: Parameters<typeof readModelRegistryPluginCatalogs>[1] & ModelRegistryCatalogAuth,
) {
  const result = await readModelRegistryPluginCatalogs(modelsJsonPath, options);
  if (result.catalogs.length && !options.authStore && authStorageCatalogReaders.has(authStorage)) {
    // The disk catalog can outlive an account change through another SDK instance.
    await authStorage.reloadAsync();
  }
  return result;
}

export function resolveRegistryCatalogAuth(
  captured: ModelRegistryCatalogAuth,
  authStorage: AuthStorage,
  pluginCatalogs: readonly PersistedPluginModelCatalog[],
): ModelRegistryCatalogAuth {
  // Prepared runtimes supply their generation directly; SDK callers supply the canonical AuthStorage.
  return !captured.authStore && pluginCatalogs.length
    ? { ...captured, ...authStorageCatalogReaders.get(authStorage)?.() }
    : captured;
}

export async function readModelRegistryPluginCatalogs(
  modelsJsonPath: string,
  options: { config?: OpenClawConfig; modelsJsonContents?: string | null; env?: NodeJS.ProcessEnv },
): Promise<{ catalogs: readonly PersistedPluginModelCatalog[]; error?: string }> {
  if (
    options.config?.models?.mode === "replace" ||
    options.modelsJsonContents === null ||
    (options.modelsJsonContents === undefined && !(await canAccess(modelsJsonPath)))
  ) {
    return { catalogs: [] };
  }
  try {
    return {
      catalogs: await loadPersistedPluginModelCatalogs(
        dirname(modelsJsonPath),
        undefined,
        options.env,
      ),
    };
  } catch (error) {
    return {
      catalogs: [],
      error: `Failed to load generated plugin model catalogs: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export interface ProviderRequestConfig {
  baseUrls?: readonly string[];
  apiKey?: string;
  auth?: ProviderAuthMode;
  headers?: Record<string, string>;
  authHeader?: boolean;
}

export type ResolvedRequestAuth =
  | {
      ok: true;
      apiKey?: string;
      headers?: ModelRequestHeaders;
    }
  | {
      ok: false;
      error: string;
    };

export interface CustomModelsResult {
  providers: RegistryProviderSources;
  error: string | undefined;
}

export function emptyCustomModelsResult(error?: string): CustomModelsResult {
  return { providers: {}, error };
}

export function mergeProviderSources(
  ...sources: readonly RegistryProviderSources[]
): RegistryProviderSources {
  const providers: RegistryProviderSources = {};
  for (const source of sources) {
    for (const [providerId, provider] of Object.entries(source)) {
      const existing = providers[providerId];
      providers[providerId] = existing
        ? mergeProviderModels(existing, provider, {
            providerId,
            modelIdMatching: "exact",
          })
        : provider;
    }
  }
  return providers;
}

export function projectProviderRequestConfig(config: {
  baseUrl?: string;
  models?: readonly { baseUrl?: string }[];
  apiKey?: string;
  auth?: ProviderAuthMode;
  headers?: Record<string, string>;
  authHeader?: boolean;
}): ProviderRequestConfig | undefined {
  if (!config.apiKey && !config.auth && !config.headers && !config.authHeader) {
    return undefined;
  }

  return {
    // File-authored endpoints authorize these settings; generated destinations do not.
    // Route-less runtime registrations retain their explicit caller-owned scope.
    baseUrls: config.baseUrl
      ? [config.baseUrl, ...(config.models ?? []).flatMap((model) => model.baseUrl ?? [])]
      : undefined,
    apiKey: config.apiKey,
    auth: config.auth,
    headers: config.headers,
    authHeader: config.authHeader,
  };
}

/**
 * Admits generated providers the catalog plugin still owns, then describes their listed models
 * with the effective catalog rows (bundled plus hosted). Only this discovery's live rows or
 * a saved listing with the same provider, source and account can supply inventory.
 *
 * The account listing alone decides which models exist: an unlisted catalog row is never added,
 * and a listed ID without a catalog row keeps its discovered values. For a listed ID with a catalog
 * row, the catalog owns the metadata field by field. Generated rows carry no marker separating a
 * provider-reported value from a discovery default (128k context, a $0 cost placeholder), so this
 * applies the rule live discovery already applies to a plugin's own static rows: the catalog value
 * wins and a discovered value fills only what the catalog omits. The row keeps its ID, route and a
 * declared non-chat kind. Explicitly reported reasoning effort lists also remain authoritative,
 * including an empty list: catalog defaults must not widen account capabilities.
 */
export function readGeneratedPluginModelCatalogProviders<
  T extends {
    baseUrl?: string;
    models?: readonly {
      id: string;
      cost?: unknown;
      inference?: { chat?: boolean };
      compat?: ModelCompatConfig;
    }[];
  },
>(
  params: Parameters<typeof filterGeneratedPluginModelCatalogProviders<T>>[0] &
    ModelRegistryCatalogAuth & {
      liveProviderIds?: readonly string[];
      hasAuth: (provider: string) => boolean;
    },
): Record<string, T> {
  const { catalogPluginId: pluginId, pluginMetadataSnapshot } = params;
  if (!pluginId) {
    return {};
  }
  const fingerprints = asOptionalRecord(
    asOptionalRecord(params.parsedCatalog)?.listingFingerprints,
  );
  const admitted: Record<string, T> = {};
  const savedRows = new Map(Object.entries(params.providers));
  // The planner names the exact keys it observed. A saved alias is not a fresh listing.
  for (const key of params.liveProviderIds ?? []) {
    const row = savedRows.get(key);
    if (row) {
      admitted[key] = row;
      savedRows.delete(key);
    }
  }
  for (const [key, row] of savedRows) {
    const provider = normalizeProviderId(key);
    const saved = fingerprints?.[provider];
    const method = typeof saved === "string" && saved.split(":", 1)[0];
    if (
      (method !== "apiKey" && method !== "auth" && method !== "source") ||
      saved !==
        getPluginModelCatalogBinding({
          method,
          provider,
          pluginId,
          metadata: pluginMetadataSnapshot,
          config: params.config ?? {},
          env: params.env ?? process.env,
          authStore: params.authStore,
          credentials: params.credentials,
        })
    ) {
      continue;
    }
    // A bound listing may omit its configured URL rather than save a private path or token.
    const baseUrl =
      row.baseUrl ??
      findNormalizedProviderValue(params.config?.models?.providers, provider)?.baseUrl;
    if (baseUrl) {
      admitted[key] = row.baseUrl ? row : { ...row, baseUrl };
    }
  }
  const providers = filterGeneratedPluginModelCatalogProviders({ ...params, providers: admitted });
  const plugin = params.pluginMetadataSnapshot?.manifestRegistry?.plugins.find(
    (candidate) => candidate.id === params.catalogPluginId,
  );
  if (
    params.liveProviderIds?.length &&
    plugin?.activation?.onStartup === false &&
    !Object.keys(providers).some(
      (provider) =>
        params.hasAuth(provider) ||
        hasUsableCustomProviderApiKey(params.config, provider) ||
        resolveManagedSecretRefRuntimeProviderAuth({ cfg: params.config, provider }) !== undefined,
    )
  ) {
    // Lack of an executable credential suppresses live/static activation, not a saved
    // listing whose exact account generation already matched (including its OAuth fence).
    for (const key of params.liveProviderIds ?? []) {
      delete providers[key];
    }
  }
  if (!plugin?.modelCatalog?.providers) {
    return providers;
  }
  return Object.fromEntries(
    Object.entries(providers).map(([providerKey, provider]) => {
      if (!provider.models?.length) {
        return [providerKey, provider];
      }
      const providerId = normalizeProviderId(providerKey);
      const rows = planEffectiveModelCatalogRows({
        registry: { plugins: [plugin] },
        config: params.config ?? {},
        providerFilter: providerId,
      }).rows.filter((row) => row.provider === providerId);
      const catalogRows = new Map(rows.map((row) => [row.id, row]));
      const catalogModels = new Map(
        buildEffectiveManifestProviderConfig(rows)?.models.map((model) => [model.id, model]),
      );
      const models = provider.models.map((model) => {
        const row = catalogRows.get(model.id);
        const catalogModel = catalogModels.get(model.id);
        if (!row || !catalogModel) {
          return model;
        }
        const { api: _api, baseUrl: _baseUrl, headers: _headers, ...metadata } = catalogModel;
        const { inference: discoveredInference, ...discovered } = model;
        // A declared non-chat kind is listing evidence; weak "unlikely" evidence yields to the row.
        const inference = discoveredInference?.chat === false ? discoveredInference : row.inference;
        return {
          ...discovered,
          ...metadata,
          ...(model.compat?.supportedReasoningEfforts !== undefined
            ? {
                compat: {
                  ...(metadata.compat ?? model.compat),
                  supportedReasoningEfforts: model.compat.supportedReasoningEfforts,
                },
              }
            : {}),
          ...(row.cost ? {} : { cost: model.cost }),
          ...(inference ? { inference } : {}),
        };
      });
      return [providerKey, { ...provider, models }];
    }),
  );
}
