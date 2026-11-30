/**
 * Provider auth resolution entry points used during model config generation.
 * The resolvers return env/profile/config marker values so discovery can prove
 * auth availability without writing secret material into generated config.
 */
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderResolveSyntheticAuthContext } from "../plugins/provider-external-auth.types.js";
import { readPreparedSyntheticAuthFact } from "../plugins/provider-synthetic-auth.js";
import { resolveNonEnvSecretRefApiKeyMarker } from "../secrets/provider-credential-values.js";
import {
  listKnownProviderAuthEnvVarNamesCore,
  resolveProviderEnvCandidateMaps,
} from "../secrets/provider-env-vars.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import { SecretSurfaceUnavailableError } from "../secrets/runtime-degraded-state.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { isOAuthRefreshFence } from "./auth-profiles/oauth-refresh-marker.js";
import { resolveAuthProfileEligibility, resolveAuthProfileOrder } from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveProviderEnvAuthLookupMaps } from "./model-auth-env-vars.js";
import {
  isKnownEnvApiKeyMarker,
  isNonSecretApiKeyMarker,
  resolveOAuthApiKeyMarker,
  preparedApiKeyMarkers,
} from "./model-auth-markers.js";
import {
  resolveProviderConfigSecretInput,
  resolveProviderEntryApiKeyProfileReference,
  resolveUsableCustomProviderApiKey,
  shouldPreferExplicitConfigApiKeyAuth,
} from "./model-auth-provider-config.js";
import { resolveDirectProviderCredentialMode } from "./model-auth-runtime-shared.js";
import {
  resolveApiKeyFromCredential,
  resolveApiKeyFromProfiles,
  resolveEnvApiKeyVarName,
  toDiscoveryApiKey,
  type ProviderApiKeyResolver,
  type ProviderAuthResolver,
} from "./models-config.providers.secret-helpers.js";
import type { AuthStorageData } from "./sessions/auth-storage-types.js";

export type {
  ProviderApiKeyResolver,
  ProviderAuthResolver,
  ProviderConfig,
  SecretDefaults,
} from "./models-config.providers.secret-helpers.js";

export {
  normalizeApiKeyConfig,
  resolveMissingProviderApiKey,
} from "./models-config.providers.secret-helpers.js";

type ProviderAuthLookupCaches = ReturnType<typeof resolveProviderEnvAuthLookupMaps>;
type PreparedCatalogAuth = ReturnType<typeof prepareCatalogAuthLookup>;

// Saved listings can read captured facts, but only live discovery receives the plugin resolver.
type CatalogAuthSource =
  | { prepared: PreparedCatalogAuth; resolveSyntheticAuth?: never }
  | {
      prepared?: never;
      resolveSyntheticAuth: (params: {
        provider: string;
        config?: OpenClawConfig;
        env?: NodeJS.ProcessEnv;
        workspaceDir?: string;
        context: ProviderResolveSyntheticAuthContext;
      }) => { apiKey: string } | undefined;
    };

/** Capture only in-memory lookup facts. In this mode neither resolver can start plugin or file discovery. */
export function prepareCatalogAuthLookup(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  metadataSnapshot: Pick<PluginMetadataSnapshot, "plugins" | "owners">,
) {
  const lookup = { config, env, metadataSnapshot };
  const { aliasMap, envCandidateMap } = resolveProviderEnvCandidateMaps(
    { config, env },
    metadataSnapshot,
  );
  const markers = preparedApiKeyMarkers(
    listKnownProviderAuthEnvVarNamesCore(
      { config, env },
      { snapshot: metadataSnapshot, envCandidateMap },
    ),
    metadataSnapshot.plugins.flatMap((p) =>
      p.origin === "bundled" ? (p.nonSecretAuthMarkers ?? []) : [],
    ),
  );
  return {
    lookup,
    markers,
    caches: { aliasMap, envCandidateMap, authEvidenceMap: {}, setupProviderFallbackRefs: [] },
  };
}

type CatalogAuth = {
  apiKey: string;
  discoveryApiKey?: string;
  mode: "api_key" | "oauth" | "token";
  source?: "env" | "profile" | "none";
  profileId?: string;
};

function resolveCatalogProviderEntryAuth(params: {
  provider: string;
  config?: OpenClawConfig;
  sourceConfigForSecrets?: OpenClawConfig;
  authStore: AuthProfileStore;
  env: NodeJS.ProcessEnv;
  prepared?: PreparedCatalogAuth;
}): CatalogAuth | undefined {
  const input = resolveProviderConfigSecretInput(
    params.config,
    params.provider,
    params.sourceConfigForSecrets,
  );
  if (input.ref || typeof input.providerConfig?.apiKey !== "string") {
    return undefined;
  }
  const store = params.authStore;
  const reference = resolveProviderEntryApiKeyProfileReference({
    cfg: params.config,
    sourceConfig: params.sourceConfigForSecrets,
    provider: params.provider,
    store,
    authAliasLookupParams: params.prepared?.lookup,
    markers: params.prepared?.markers,
  });
  if (reference.kind === "profile-incompatible") {
    throw new Error(
      `Per-entry apiKey "${reference.profileId}" for provider "${params.provider}" references an incompatible auth profile.`,
    );
  }
  if (reference.kind !== "profile") {
    return undefined;
  }
  // The entry classifier owns cross-provider/base-URL compatibility. Check the
  // profile's configured provider and mode against its own stored credential.
  if (
    !resolveAuthProfileEligibility({
      cfg: params.config,
      store,
      provider: reference.credential.provider,
      profileId: reference.profileId,
      authAliasLookupParams: params.prepared?.lookup ?? { config: params.config, env: params.env },
    }).eligible
  ) {
    throw new Error(
      `Per-entry apiKey "${reference.profileId}" for provider "${params.provider}" matched an unusable stored profile.`,
    );
  }
  const resolved = resolveApiKeyFromCredential(
    reference.credential,
    params.env,
    params.prepared?.markers,
  );
  if (!resolved) {
    throw new Error(
      `Per-entry apiKey "${reference.profileId}" for provider "${params.provider}" matched a stored profile but failed to resolve.`,
    );
  }
  return {
    apiKey: resolved.apiKey,
    discoveryApiKey: resolved.discoveryApiKey,
    mode: reference.credential.type === "token" ? "token" : "api_key",
    source: "profile",
    profileId: reference.profileId,
  };
}

function resolveCatalogAuthProfileOrder(params: {
  config?: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  provider: string;
  store: AuthProfileStore;
  prepared?: PreparedCatalogAuth;
}): string[] {
  return resolveAuthProfileOrder({
    cfg: params.config,
    provider: params.provider,
    store: params.store,
    authAliasLookupParams: params.prepared?.lookup ?? {
      config: params.config,
      env: params.env,
    },
    cooldownScope: "all-models",
    readinessMode: "read-only",
  });
}

function resolveCatalogDirectAuthMode(
  config: OpenClawConfig | undefined,
  provider: string,
): NonNullable<ReturnType<ProviderApiKeyResolver>["mode"]> {
  const mode = resolveDirectProviderCredentialMode({
    cfg: config,
    provider,
    inferredMode: "api-key",
  });
  return mode === "oauth" || mode === "token" ? mode : "api_key";
}

/** Create a resolver over the credential map already selected for one lifecycle generation. */
export function createProviderApiKeyResolverFromPreparedCredentials(
  source: CatalogAuthSource,
  env: NodeJS.ProcessEnv,
  credentials: Readonly<AuthStorageData>,
  config?: OpenClawConfig,
  workspaceDir?: string,
): ProviderApiKeyResolver {
  const resolveConfiguredOrEnvironment = createProviderApiKeyResolver(
    source,
    env,
    { version: 1, profiles: {} },
    config,
    undefined,
    workspaceDir,
  );
  const getLookupCaches = createProviderAuthLookupCaches(env, config);
  return (provider: string) => {
    const authProvider = resolveProviderIdForAuthFromCaches(provider, getLookupCaches());
    // Discovery already collapsed profile and environment precedence into this generation.
    // Rechecking ambient env first would make catalog augmentation describe a different account.
    const credential = credentials[authProvider];
    if (!credential) {
      return resolveConfiguredOrEnvironment(provider);
    }
    if (credential.type === "oauth") {
      if (isOAuthRefreshFence(credential)) {
        return resolveConfiguredOrEnvironment(provider);
      }
      return {
        apiKey: resolveOAuthApiKeyMarker(authProvider),
        discoveryApiKey: toDiscoveryApiKey(credential.access),
        mode: "oauth",
      };
    }
    const apiKey = credential.type === "token" ? credential.token : credential.key;
    if (
      !apiKey.trim() ||
      (credential.type === "token" &&
        credential.expires !== undefined &&
        Date.now() >= credential.expires)
    ) {
      return resolveConfiguredOrEnvironment(provider);
    }
    return {
      apiKey,
      discoveryApiKey: toDiscoveryApiKey(apiKey),
      mode: credential.type,
    };
  };
}

function createProviderAuthLookupCaches(
  env: NodeJS.ProcessEnv,
  config?: OpenClawConfig,
): () => ProviderAuthLookupCaches {
  let caches: ProviderAuthLookupCaches | undefined;
  return () => (caches ??= resolveProviderEnvAuthLookupMaps({ config, env }));
}

function resolveProviderIdForAuthFromCaches(
  provider: string,
  caches: ProviderAuthLookupCaches,
): string {
  const normalized = normalizeProviderId(provider);
  if (!normalized) {
    return normalized;
  }
  return caches.aliasMap[normalized] ?? normalized;
}

/** Create a resolver that returns redacted API-key markers for provider discovery. */
export function createProviderApiKeyResolver(
  source: CatalogAuthSource,
  env: NodeJS.ProcessEnv,
  authStore: AuthProfileStore,
  config?: OpenClawConfig,
  sourceConfigForSecrets?: OpenClawConfig,
  workspaceDir?: string,
  syntheticAuthEnv = env,
): ProviderApiKeyResolver {
  const { prepared } = source;
  const getLookupCaches = createProviderAuthLookupCaches(env, config);
  return (provider: string) => {
    const lookupCaches = prepared?.caches ?? getLookupCaches();
    const authProvider = resolveProviderIdForAuthFromCaches(provider, lookupCaches);
    const direct = resolveDirectCatalogAuth({
      provider: authProvider,
      config,
      env,
      lookupCaches,
      sourceConfigForSecrets,
      workspaceDir,
      syntheticAuthEnv,
      ...source,
      authStore,
    });
    const selected =
      direct ??
      resolveApiKeyFromProfiles({
        provider: authProvider,
        store: authStore,
        markers: prepared?.markers,
        env,
        profileIds: resolveCatalogAuthProfileOrder({
          config,
          env,
          provider,
          store: authStore,
          prepared,
        }),
      });
    if (!selected) {
      return { apiKey: undefined, discoveryApiKey: undefined };
    }
    const { source: _source, ...auth } = selected;
    return auth;
  };
}

/** Create a resolver that reports provider auth mode and provenance. */
export function createProviderAuthResolver(
  source: CatalogAuthSource,
  env: NodeJS.ProcessEnv,
  authStore: AuthProfileStore,
  config?: OpenClawConfig,
  sourceConfigForSecrets?: OpenClawConfig,
  workspaceDir?: string,
  syntheticAuthEnv = env,
): ProviderAuthResolver {
  const { prepared } = source;
  const getLookupCaches = createProviderAuthLookupCaches(env, config);
  return (provider, options) => {
    const lookupCaches = prepared?.caches ?? getLookupCaches();
    const authProvider = resolveProviderIdForAuthFromCaches(provider, lookupCaches);
    const binding = resolveCatalogProviderEntryAuth({
      provider: authProvider,
      config,
      sourceConfigForSecrets,
      authStore,
      env,
      prepared,
    });
    if (binding) {
      return options?.excludeProfileIds?.includes(binding.profileId ?? "")
        ? { apiKey: undefined, mode: "none", source: "none" }
        : { ...binding, source: "profile" };
    }
    const configured = resolveProviderConfigSecretInput(
      config,
      authProvider,
      sourceConfigForSecrets,
    );
    if (
      configured.ref ||
      (typeof configured.providerConfig?.apiKey === "string" &&
        isKnownEnvApiKeyMarker(configured.providerConfig.apiKey, prepared?.markers)) ||
      shouldPreferExplicitConfigApiKeyAuth(config, authProvider)
    ) {
      // Discovery must describe the configured credential that execution selects,
      // not an unrelated saved profile or ambient environment key.
      const direct = resolveConfigBackedProviderAuth({
        provider: authProvider,
        config,
        sourceConfigForSecrets,
        authStore,
        env,
        workspaceDir,
        syntheticAuthEnv,
        ...source,
      });
      return direct
        ? { ...direct, source: direct.source ?? "none" }
        : { apiKey: undefined, mode: "none", source: "none" };
    }
    const excludedProfileIds = new Set(options?.excludeProfileIds);
    const ids = resolveCatalogAuthProfileOrder({
      config,
      env,
      provider,
      store: authStore,
      prepared,
    });
    for (const id of ids) {
      if (excludedProfileIds.has(id)) {
        continue;
      }
      const cred = authStore.profiles[id];
      if (!cred) {
        continue;
      }
      if (cred.type === "oauth") {
        if (isOAuthRefreshFence(cred)) {
          continue;
        }
        return {
          apiKey: options?.oauthMarker,
          discoveryApiKey: toDiscoveryApiKey(cred.access, prepared?.markers),
          mode: "oauth",
          ...(cred.authFlow ? { authFlow: cred.authFlow } : {}),
          source: "profile",
          profileId: id,
        };
      }
      const resolved = resolveApiKeyFromCredential(cred, env, prepared?.markers);
      if (!resolved) {
        continue;
      }
      return {
        apiKey: resolved.apiKey,
        discoveryApiKey: resolved.discoveryApiKey,
        mode: cred.type,
        source: "profile" as const,
        profileId: id,
      };
    }

    return (
      resolveDirectCatalogAuth({
        provider: authProvider,
        config,
        env,
        lookupCaches,
        sourceConfigForSecrets,
        workspaceDir,
        syntheticAuthEnv,
        ...source,
        authStore,
      }) ?? { apiKey: undefined, discoveryApiKey: undefined, mode: "none", source: "none" }
    );
  };
}

function resolveDirectCatalogAuth(
  params: Parameters<typeof resolveConfigBackedProviderAuth>[0] & {
    env: NodeJS.ProcessEnv;
    lookupCaches: ProviderAuthLookupCaches;
  },
) {
  const envVar = resolveEnvApiKeyVarName(params.provider, params.env, {
    aliasMap: params.lookupCaches.aliasMap,
    candidateMap: params.lookupCaches.envCandidateMap,
    authEvidenceMap: params.lookupCaches.authEvidenceMap,
    skipSetupProviderFallback: Boolean(params.prepared),
  });
  // Public auth retains the env name; only discovery consumes its resolved value.
  const auth: CatalogAuth | undefined = envVar
    ? {
        apiKey: envVar,
        discoveryApiKey: toDiscoveryApiKey(params.env[envVar], params.prepared?.markers),
        mode: resolveCatalogDirectAuthMode(params.config, params.provider),
      }
    : resolveConfigBackedProviderAuth(params);
  return auth
    ? {
        apiKey: auth.apiKey,
        discoveryApiKey: auth.discoveryApiKey,
        mode: auth.mode,
        source: envVar ? ("env" as const) : (auth.source ?? "none"),
        ...(auth.profileId ? { profileId: auth.profileId } : {}),
      }
    : undefined;
}

function resolveConfigBackedProviderAuth(
  params: CatalogAuthSource & {
    provider: string;
    config?: OpenClawConfig;
    env?: NodeJS.ProcessEnv;
    sourceConfigForSecrets?: OpenClawConfig;
    workspaceDir?: string;
    syntheticAuthEnv?: NodeJS.ProcessEnv;
    authStore: AuthProfileStore;
  },
): CatalogAuth | undefined {
  const authProvider = params.provider;
  const mode = resolveCatalogDirectAuthMode(params.config, authProvider);
  const apiKeyPath = `${appendConfigPathSegment("models.providers", authProvider)}.apiKey`;
  const { ref: sourceRef } = resolveProviderConfigSecretInput(
    params.config,
    authProvider,
    params.sourceConfigForSecrets,
  );
  if (sourceRef?.source === "env") {
    // An authored SecretRef selects the credential; synthetic readiness is only a fallback.
    const configured = resolveUsableCustomProviderApiKey({
      cfg: params.config,
      sourceConfig: params.sourceConfigForSecrets,
      provider: authProvider,
      env: params.env,
    });
    return {
      apiKey: sourceRef.id,
      discoveryApiKey: toDiscoveryApiKey(configured?.apiKey, params.prepared?.markers),
      mode,
    };
  }
  if (sourceRef && params.sourceConfigForSecrets) {
    // Runtime preparation leaves unavailable refs as objects. A paired string
    // is opaque credential data, even when its bytes spell a marker or env name.
    const discoveryApiKey = params.config?.models?.providers?.[authProvider]?.apiKey;
    if (typeof discoveryApiKey !== "string" || !discoveryApiKey.trim()) {
      throw new SecretSurfaceUnavailableError({
        ownerKind: "provider",
        ownerId: authProvider,
        state: "unavailable",
        paths: [apiKeyPath],
        refKeys: [secretRefKey(sourceRef)],
        reason: "secret reference was not materialized by the active runtime",
      });
    }
    return {
      apiKey: resolveNonEnvSecretRefApiKeyMarker(sourceRef.source),
      discoveryApiKey,
      mode,
    };
  }
  const binding = resolveCatalogProviderEntryAuth({
    ...params,
    env: params.env ?? process.env,
  });
  if (binding) {
    return binding;
  }
  const context = {
    config: params.config,
    provider: authProvider,
    providerConfig: params.config?.models?.providers?.[authProvider],
  };
  const scope = { env: params.syntheticAuthEnv ?? params.env, workspaceDir: params.workspaceDir };
  const captured = params.prepared ? readPreparedSyntheticAuthFact(context, scope) : undefined;
  if (
    params.prepared &&
    !captured &&
    params.prepared.lookup.metadataSnapshot.plugins.some((plugin) =>
      plugin.syntheticAuthRefs?.some(
        (ref) => normalizeProviderId(ref) === authProvider || ref === context.providerConfig?.api,
      ),
    )
  ) {
    // A missing capture is not a negative result. An opaque marker stops the resolver
    // falling through to a different inline key or profile, without running the hook.
    return { apiKey: resolveNonEnvSecretRefApiKeyMarker("file"), mode };
  }
  const synthetic = params.prepared
    ? captured?.result
    : params.resolveSyntheticAuth({
        provider: authProvider,
        config: params.config,
        ...scope,
        context,
      });
  const apiKey = synthetic?.apiKey?.trim();
  if (apiKey) {
    // Synthetic plugin auth can prove configured availability, but non-marker
    // values must not be written back as raw generated config secrets.
    return {
      apiKey: isNonSecretApiKeyMarker(apiKey, { prepared: params.prepared?.markers })
        ? apiKey
        : resolveNonEnvSecretRefApiKeyMarker("file"),
      discoveryApiKey: toDiscoveryApiKey(apiKey, params.prepared?.markers),
      mode,
    };
  }

  const configuredProvider = params.config?.models?.providers?.[authProvider];
  const configuredProviderApiKey = configuredProvider?.apiKey;
  const configuredApiKeyRef = resolveConfigSecretRef({
    config: params.config,
    path: apiKeyPath,
    value: configuredProviderApiKey,
    defaults: params.config?.secrets?.defaults,
  });
  if (configuredApiKeyRef && configuredApiKeyRef.source !== "env") {
    // Non-env refs stay sterile until the runtime materializes them.
    return {
      apiKey: resolveNonEnvSecretRefApiKeyMarker(configuredApiKeyRef.source),
      mode,
    };
  }
  const configuredApiKey =
    configuredApiKeyRef?.id.trim() ??
    (typeof configuredProviderApiKey === "string" ? configuredProviderApiKey.trim() : undefined);
  if (configuredApiKey === undefined || (!configuredApiKeyRef && !configuredApiKey)) {
    return undefined;
  }
  const discoveryValue =
    configuredApiKeyRef || isKnownEnvApiKeyMarker(configuredApiKey, params.prepared?.markers)
      ? params.env?.[configuredApiKey]?.trim()
      : configuredApiKey;
  if (!discoveryValue) {
    return undefined;
  }
  return {
    apiKey: configuredApiKey,
    discoveryApiKey: toDiscoveryApiKey(discoveryValue, params.prepared?.markers),
    mode,
  };
}
