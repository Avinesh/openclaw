import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { createConfigRuntimeEnv } from "../config/config-env-vars.js";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { canResolveEnvSecretRefInReadOnlyPath } from "../plugin-sdk/secret-ref-readonly.internal.js";
import type { InstalledPluginIndexRecord } from "../plugins/installed-plugin-index-types.js";
import { getPluginMetadataSnapshotCache } from "../plugins/plugin-cache.js";
import type { CatalogSourceCredential } from "../plugins/provider-catalog-expiry.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import {
  isOAuthRefreshFence,
  readOAuthRefreshGenerationDigest,
} from "./auth-profiles/oauth-refresh-marker.js";
import { resolveFencedInventoryProfileOrder } from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { OLLAMA_LOCAL_AUTH_MARKER } from "./model-auth-markers.js";
import {
  createCatalogApiKeyResolver,
  createCatalogAuthResolver,
  prepareCatalogAuthLookup,
} from "./models-config.providers.secrets.js";
import { capturedCatalogEntrypointIdentity } from "./plugin-model-catalog-entrypoint.js";
import { fingerprintProviderSourceTokenSelection } from "./plugin-model-catalog-source-token.js";
import {
  resolvePluginModelCatalogOwnerPluginId,
  type PluginModelCatalogMetadataSnapshot,
} from "./plugin-model-catalog.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";
import type { AuthStorageData } from "./sessions/auth-storage-types.js";

export type PluginModelCatalogCredentialObservation =
  | { method: "source"; provider: string; auth: CatalogSourceCredential }
  | {
      method: "apiKey" | "auth";
      provider: string;
      auth: { apiKey?: string; discoveryApiKey?: string; profileId?: string; mode?: string };
      /** Generation of the bearer actually handed to the hook after a catalog-owned refresh. */
      oauthGeneration?: string;
    };

/** Only the resolver name and opaque comparison digest leave this boundary. */
export function getPluginModelCatalogBinding(params: {
  provider: string;
  pluginId: string;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  metadata?: PluginModelCatalogMetadataSnapshot & {
    workspaceDir?: string;
    catalogEntrypointIdentities?: Readonly<Record<string, string>>;
  };
  authStore?: AuthProfileStore;
  credentials?: Readonly<AuthStorageData>;
  observation?: PluginModelCatalogCredentialObservation;
  method?: PluginModelCatalogCredentialObservation["method"];
  listedApiKey?: unknown;
  readRequestKey?: (provider: string, exchangedSourceToken: boolean) => string | null | undefined;
}): string | undefined {
  const { config, metadata, authStore, pluginId, observation } = params;
  const provider = normalizeProviderId(params.provider);
  const registry = metadata?.manifestRegistry;
  const plugin = registry?.plugins.find((p) => p.id === pluginId);
  const installed: Partial<InstalledPluginIndexRecord> | undefined = metadata?.index?.plugins.find(
    (p) => p.pluginId === pluginId && p.enabled,
  );
  if (
    !registry ||
    !plugin ||
    !installed?.manifestHash ||
    !authStore ||
    (observation && normalizeProviderId(observation.provider) !== provider) ||
    resolvePluginModelCatalogOwnerPluginId({
      providerId: provider,
      pluginMetadataSnapshot: metadata,
      catalogKind: "account",
    }) !== pluginId
  ) {
    return undefined;
  }

  // This marker denotes a listing made without a credential. Other non-secret markers
  // can stand for OAuth or ambient credentials and cannot identify a local listing.
  const localMarker =
    plugin.origin === "bundled" &&
    pluginId === provider &&
    plugin.nonSecretAuthMarkers?.length === 1 &&
    plugin.nonSecretAuthMarkers[0] === OLLAMA_LOCAL_AUTH_MARKER
      ? OLLAMA_LOCAL_AUTH_MARKER
      : undefined;
  const localListing =
    localMarker &&
    (observation
      ? observation.method === "apiKey" && params.listedApiKey === localMarker
      : params.method === "source");
  const method = localListing ? "source" : (observation?.method ?? params.method ?? "apiKey");

  const env = config.env ? createConfigRuntimeEnv(config, params.env) : params.env;
  const lookup = {
    config,
    env,
    metadataSnapshot: { plugins: registry.plugins, owners: metadata.owners },
  };
  const realm = resolveProviderIdForAuth(provider, lookup);
  const target = normalizeProviderId(
    plugin.modelCatalog?.aliases?.[provider]?.provider ?? provider,
  );
  if (plugin.modelCatalog?.providers?.[target]?.authScope === "plugin") {
    return undefined;
  }

  let auth = observation?.method === "source" ? undefined : observation?.auth;
  const exchangedSourceToken = method === "source" && !localListing;
  const sdkRequestKey = params.readRequestKey?.(provider, exchangedSourceToken);
  if (sdkRequestKey === null || (exchangedSourceToken && sdkRequestKey)) {
    // An SDK request-key override cannot attest the credential used in a source-token exchange.
    return undefined;
  }
  if (exchangedSourceToken) {
    const setup = plugin.setup?.providers?.find((entry) => entry.id === target);
    // Only the bundled Copilot catalog runs the observed GitHub token exchange.
    if (
      !setup ||
      plugin.origin !== "bundled" ||
      pluginId !== "github-copilot" ||
      target !== pluginId
    ) {
      return undefined;
    }
    const ambient = params.credentials?.[realm];
    const fingerprint = fingerprintProviderSourceTokenSelection({
      provider,
      realm,
      config,
      env,
      setup,
      store: authStore,
      lookup,
      observation: observation?.method === "source" ? observation.auth : undefined,
      markers: prepareCatalogAuthLookup(config, env, lookup.metadataSnapshot).markers,
      hasCurrentAccount: Boolean(ambient),
      nativeKey: ambient?.type === "api_key" && ambient.nativeAuth ? ambient.key : undefined,
    });
    if (!fingerprint) {
      return undefined;
    }
    auth = { discoveryApiKey: fingerprint };
  } else if (!auth) {
    const prepared = prepareCatalogAuthLookup(config, env, lookup.metadataSnapshot);
    try {
      const resolve = method === "auth" ? createCatalogAuthResolver : createCatalogApiKeyResolver;
      auth = resolve(
        { prepared },
        env,
        authStore,
        config,
        undefined,
        metadata.workspaceDir,
        params.env,
      )(provider);
    } catch {
      // Missing materialization, closed synthetic scope or incompatible profile: no comparison.
      return undefined;
    }
    if (
      method === "auth" &&
      auth.mode === "none" &&
      params.credentials &&
      !params.credentials[realm]
    ) {
      // Live selection always wins. With no current account, only its durable fence can
      // match a former observation; the fence never becomes an executable credential.
      const [id] = resolveFencedInventoryProfileOrder({
        cfg: config,
        store: authStore,
        provider,
        authAliasLookupParams: lookup,
        cooldownScope: "all-models",
      });
      const fenced = id ? authStore.profiles[id] : undefined;
      if (fenced?.type === "oauth" && isOAuthRefreshFence(fenced)) {
        auth = { profileId: id, mode: "oauth" };
      }
    }
  }
  if (localListing) {
    // A newly selected stored bearer can authenticate local discovery. The endpoint and
    // authored credentials (including resolved env references) are already fingerprinted below.
    if (!observation && auth.profileId && auth.discoveryApiKey) {
      return undefined;
    }
    auth = { discoveryApiKey: localMarker };
  }
  if (sdkRequestKey && auth.discoveryApiKey !== sdkRequestKey) {
    return undefined;
  }
  const profileId = auth.profileId;
  const profile = profileId ? authStore.profiles[profileId] : undefined;
  let key = auth.discoveryApiKey;
  if (profileId && profile?.type === "oauth") {
    const refreshed = observation?.method !== "source" ? observation?.oauthGeneration : undefined;
    if (
      profile.oauthRef ||
      !profile.refresh ||
      (!refreshed && (observation || !isOAuthRefreshFence(profile)) && key !== profile.access)
    ) {
      return undefined;
    }
    key = refreshed ?? readOAuthRefreshGenerationDigest({ profileId, credential: profile });
  }
  const ambient = params.credentials?.[realm];
  if (
    !key ||
    (profileId && !profile) ||
    (!profileId && ambient?.type === "api_key" && ambient.nativeAuth && ambient.key === key)
  ) {
    return undefined;
  }

  const routes = Object.entries(config.models?.providers ?? {}).filter(([id]) =>
    [provider, realm, target].includes(normalizeProviderId(id)),
  );
  const pluginEntry = config.plugins?.entries?.[pluginId];
  // Secret-bearing headers and plugin settings can change a listing's tenant just like its URL.
  const envRefs: Record<string, string> = {};
  const bindRefs = (at: string, value: unknown): boolean => {
    const ref = resolveConfigSecretRef({
      config,
      path: at,
      value,
      defaults: config.secrets?.defaults,
      includeResolved: true,
    });
    if (ref) {
      if (ref.source !== "env") {
        return false;
      }
      const refValue = env[ref.id];
      if (
        !refValue ||
        !canResolveEnvSecretRefInReadOnlyPath({ cfg: config, provider: ref.provider, id: ref.id })
      ) {
        return false;
      }
      envRefs[ref.id] = refValue;
      return true;
    }
    return (
      value === null ||
      typeof value !== "object" ||
      Object.entries(value).every(([k, v]) =>
        bindRefs(appendConfigPathSegment(at, Array.isArray(value) ? Number(k) : k), v),
      )
    );
  };
  if (
    !routes.every(
      ([id, route]) =>
        route.auth !== "none" &&
        route.auth !== "aws-sdk" &&
        bindRefs(appendConfigPathSegment("models.providers", id), route),
    ) ||
    !bindRefs(appendConfigPathSegment("plugins.entries", pluginId), pluginEntry)
  ) {
    return undefined;
  }

  // Unmanaged entrypoints have no install generation. Use discovery's existing file
  // observations, never stat or load a plugin to admit a saved listing.
  let entries: string | undefined;
  if (plugin.origin !== "bundled" && !installed.sourceSnapshot) {
    entries = metadata.catalogEntrypointIdentities
      ? metadata.catalogEntrypointIdentities[pluginId]
      : capturedCatalogEntrypointIdentity(plugin, getPluginMetadataSnapshotCache(metadata));
    if (!entries) {
      return undefined;
    }
  }
  const { manifestHash, sourceSnapshot, sourceAdmissions, installRecordHash, packageBuild } =
    installed;
  // Provider-scoped base URL overrides can select a different catalog with the very same
  // credential. Bind those source slots, not unrelated (and often volatile) process variables.
  const ambientBaseUrls = Object.fromEntries(
    [provider, realm, target, pluginId].map((id) => {
      const name = id.toUpperCase().replaceAll("-", "_") + "_BASE_URL";
      return [name, env[name]?.trim()];
    }),
  );
  const digest = fingerprintPreparedRuntimeFacts({
    provider,
    realm,
    pluginId,
    target,
    method,
    profileId,
    mode: auth.mode,
    key,
    manifestHash,
    sourceSnapshot,
    installRecordHash,
    packageBuild,
    packageHash: installed.packageJson?.hash,
    entrypoints: [
      plugin.origin,
      plugin.packageVersion,
      plugin.source,
      plugin.providerDiscoverySource,
      entries,
    ],
    admissions: Object.fromEntries(
      Object.entries(sourceAdmissions ?? {}).map(([entry, receipt]) => [
        entry,
        receipt.sourceDigest,
      ]),
    ),
    routes,
    ambientBaseUrls,
    pluginEntry,
    configEnv: config.env,
    envRefs,
  });
  return method + ":" + digest;
}
