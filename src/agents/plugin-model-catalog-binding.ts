import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSecretRef } from "../config/types.secrets.js";
import { canResolveEnvSecretRefInReadOnlyPath } from "../plugin-sdk/secret-ref-readonly.internal.js";
import type { InstalledPluginIndexRecord } from "../plugins/installed-plugin-index-types.js";
import { pluginCacheStatSync } from "../plugins/plugin-cache-files.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import {
  isOAuthRefreshFence,
  readOAuthRefreshGenerationDigest,
} from "./auth-profiles/oauth-refresh-marker.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isKnownEnvApiKeyMarker, isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import {
  resolvePluginModelCatalogOwnerPluginId,
  type PluginModelCatalogMetadataSnapshot,
} from "./plugin-model-catalog.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";
import type { AuthStorageData } from "./sessions/auth-storage.js";

/** A disk listing is display data, never an auth source. Only this opaque digest leaves the call. */
export function getPluginModelCatalogBinding(params: {
  provider: string;
  pluginId: string;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  metadata?: PluginModelCatalogMetadataSnapshot;
  authStore?: AuthProfileStore;
  credentials?: Readonly<AuthStorageData>;
}): string | undefined {
  const { config, env, metadata, authStore, credentials, pluginId } = params;
  const provider = normalizeProviderId(params.provider);
  const registry = metadata?.manifestRegistry;
  const plugin = registry?.plugins.find((p) => p.id === pluginId);
  const installed: Partial<InstalledPluginIndexRecord> | undefined = metadata?.index?.plugins.find(
    (p) => p.pluginId === pluginId && p.enabled,
  );
  if (
    !plugin ||
    !registry ||
    !installed?.manifestHash ||
    !authStore ||
    !credentials ||
    resolvePluginModelCatalogOwnerPluginId({
      providerId: provider,
      pluginMetadataSnapshot: metadata,
    }) !== pluginId
  ) {
    return undefined;
  }
  const lookup = {
    config,
    env,
    metadataSnapshot: { plugins: registry.plugins, owners: metadata.owners },
  };
  const target = normalizeProviderId(
    plugin.modelCatalog?.aliases?.[provider]?.provider ?? provider,
  );
  const realm = resolveProviderIdForAuth(target, lookup);
  const owns = (id: string) => {
    const key = normalizeProviderId(id);
    return (
      key === provider ||
      key === target ||
      resolveProviderIdForAuth(key, lookup) === realm ||
      normalizeProviderId(plugin.modelCatalog?.aliases?.[key]?.provider ?? "") === target
    );
  };
  if (
    plugin.modelCatalog?.providers?.[target]?.authScope === "plugin" ||
    metadata.owners.cliBackends.has(provider)
  ) {
    return undefined;
  }
  const routes = Object.entries(config.models?.providers ?? {}).filter(([id]) => owns(id));
  const profileRefs = new Set(
    routes.flatMap(([, route]) => (typeof route.apiKey === "string" ? [route.apiKey.trim()] : [])),
  );
  const profiles = Object.entries(authStore.profiles).filter(
    ([id, p]) => profileRefs.has(id) || owns(p.provider),
  );
  const order = resolveAuthProfileOrder({
    cfg: config,
    provider: target,
    store: authStore,
    authAliasLookupParams: lookup,
    cooldownScope: "all-models",
    readinessMode: "read-only",
  });
  // A hook can fail over during acquisition. Without the actual chosen profile there is
  // no unambiguous saved listing for competing accounts, even if today's order is identical.
  if (profiles.length > 1 || order.length > 1) {
    return undefined;
  }
  const selected = Object.entries(credentials).filter(([id]) => owns(id));
  const envKeys = new Set<string>();
  const otherKeys = new Set<string>();
  for (const { envProviders, evidenceProviders } of metadata.owners.providerAuthContributions) {
    for (const p of envProviders) {
      const keys = owns(p.id) ? envKeys : otherKeys;
      for (const name of p.envVars ?? []) {
        keys.add(name);
      }
    }
    if (evidenceProviders.some((p) => owns(p.id))) {
      return undefined; // A file path is not an account.
    }
  }
  const bearerKeys = new Set<string>();
  const addBearer = (value: string | undefined) => {
    const key = value?.trim();
    if (key && !isNonSecretApiKeyMarker(key)) {
      bearerKeys.add(key);
    }
  };
  for (const key of envKeys) {
    addBearer(env[key]);
  }
  let direct = false;
  const refFacts: Array<[string, string, string]> = [];
  const usableEnvRef = (ref: NonNullable<ReturnType<typeof parseSecretRef>>) =>
    ref.source === "env" &&
    Boolean(env[ref.id]?.trim()) &&
    canResolveEnvSecretRefInReadOnlyPath({ cfg: config, provider: ref.provider, id: ref.id });
  const bindRef = (path: string, value: unknown): boolean => {
    const ref = resolveConfigSecretRef({
      config,
      path,
      value,
      defaults: config.secrets?.defaults,
      includeResolved: true,
    });
    if (ref) {
      if (!usableEnvRef(ref)) {
        return false;
      }
      envKeys.add(ref.id);
      refFacts.push([path, ref.provider, ref.id]);
      return true;
    }
    if (typeof value !== "object" || value === null) {
      return true;
    }
    return Object.entries(value).every(([key, child]) =>
      bindRef(appendConfigPathSegment(path, Array.isArray(value) ? Number(key) : key), child),
    );
  };
  for (const [id, route] of Object.entries(config.models?.providers ?? {})) {
    const path = appendConfigPathSegment("models.providers", id);
    const ref = resolveConfigSecretRef({
      config,
      path: path + ".apiKey",
      value: route.apiKey,
      defaults: config.secrets?.defaults,
      includeResolved: true,
    });
    if (!owns(id)) {
      if (ref?.source === "env") {
        otherKeys.add(ref.id);
      }
      continue;
    }
    if (route.auth === "aws-sdk" || route.auth === "none" || !bindRef(path, route)) {
      return undefined;
    }
    if (ref) {
      addBearer(env[ref.id]);
      direct = true;
    } else if (
      typeof route.apiKey === "string" &&
      route.apiKey.trim() &&
      !authStore.profiles[route.apiKey.trim()]
    ) {
      const key = route.apiKey.trim();
      if (isKnownEnvApiKeyMarker(key)) {
        if (!env[key]?.trim()) {
          return undefined;
        }
        envKeys.add(key);
        addBearer(env[key]);
      } else if (isNonSecretApiKeyMarker(key)) {
        return undefined;
      } else {
        addBearer(key);
      }
      direct = true;
    }
  }
  const pluginEntry = config.plugins?.entries?.[pluginId];
  if (!bindRef(appendConfigPathSegment("plugins.entries", pluginId), pluginEntry)) {
    return undefined;
  }
  const profileEntry = profiles[0];
  let account: readonly unknown[] | undefined;
  let selectedCredentials: unknown = selected;
  if (profileEntry) {
    const [id, profile] = profileEntry;
    if (profile.setup?.replacement || authStore.runtimeExternalProfileIds?.includes(id)) {
      return undefined;
    }
    if (profile.type === "oauth") {
      if (!profile.refresh || profile.oauthRef || direct || bearerKeys.size > 0) {
        return undefined;
      }
      const fenced = isOAuthRefreshFence(profile);
      if (
        fenced
          ? selected.length !== 0
          : !order.includes(id) ||
            !selected.length ||
            !selected.every(
              ([, c]) =>
                c.type === "oauth" && c.access === profile.access && c.refresh === profile.refresh,
            )
      ) {
        return undefined;
      }
      const {
        access: _access,
        refresh: _refresh,
        expires: _expires,
        idToken: _idToken,
        copyToAgents: _copyToAgents,
        ...identity
      } = profile;
      // The auth owner preserves this proof inside its pending and failed markers. A newly
      // signed-in account cannot inherit rows just by reusing the same profile ID or email.
      account = [
        id,
        identity,
        readOAuthRefreshGenerationDigest({ profileId: id, credential: profile }),
      ];
      selectedCredentials = { profileId: id };
    } else {
      const ref = parseSecretRef(profile.type === "api_key" ? profile.keyRef : profile.tokenRef);
      if (ref && !usableEnvRef(ref)) {
        return undefined;
      }
      if (ref) {
        envKeys.add(ref.id);
      }
      const key = ref ? env[ref.id] : profile.type === "api_key" ? profile.key : profile.token;
      if (
        !key?.trim() ||
        (profile.type === "token" &&
          profile.expires !== undefined &&
          profile.expires <= Date.now()) ||
        isNonSecretApiKeyMarker(key) ||
        (!order.includes(id) && !profileRefs.has(id))
      ) {
        return undefined;
      }
      addBearer(key);
      account = [id, profile];
    }
  }
  if (profileEntry?.[1].type !== "oauth") {
    // Opaque synthetic, native, or file-owned auth cannot be identified by a presence marker.
    // If host-visible inputs identify different accounts, the hook may have used either.
    if (
      bearerKeys.size !== 1 ||
      selected.some(
        ([, c]) =>
          c.type === "oauth" ||
          (c.type === "api_key" && c.nativeAuth) ||
          !bearerKeys.has(c.type === "token" ? c.token : c.key),
      )
    ) {
      return undefined;
    }
  }
  // Hooks may use ambient endpoint overrides in addition to their declared auth variables.
  // Sibling-only credential variables do not identify this provider. Neither do systemd's
  // per-process bookkeeping values (unless explicitly referenced as a credential).
  const environment = Object.fromEntries(
    Object.entries(env).filter(
      ([key, value]) =>
        value !== undefined &&
        (envKeys.has(key) ||
          (!otherKeys.has(key) &&
            !["INVOCATION_ID", "SYSTEMD_EXEC_PID", "JOURNAL_STREAM"].includes(key))),
    ),
  );
  const scoped = <T>(entries: Record<string, T> | undefined) =>
    Object.entries(entries ?? {}).filter(([id]) => owns(id));
  // Unmanaged configured paths have no install record that changes on an in-place edit.
  // Bind the generation-owned facts for both selectable entrypoints, not just their names.
  const entries = [];
  if (plugin.origin !== "bundled" && !installed.sourceSnapshot) {
    for (const entry of new Set(
      [plugin.source, plugin.providerDiscoverySource].filter((path): path is string =>
        Boolean(path),
      ),
    )) {
      const stat = pluginCacheStatSync(entry);
      if (!stat?.isFile()) {
        return undefined;
      }
      entries.push([entry, stat.dev, stat.ino, stat.size, stat.mtimeMs]);
    }
  }
  return fingerprintPreparedRuntimeFacts({
    version: 1,
    provider,
    target,
    realm,
    pluginId,
    source: [
      entries,
      plugin.origin,
      plugin.source,
      plugin.providerDiscoverySource,
      plugin.rootDir,
      plugin.packageName,
      plugin.packageVersion,
      installed.manifestHash,
      installed.installRecordHash,
      installed.sourceSnapshot,
      installed.packageJson?.hash,
      installed.sourceAdmissions &&
        Object.fromEntries(
          Object.entries(installed.sourceAdmissions).map(([entry, receipt]) => [
            entry,
            receipt.sourceDigest,
          ]),
        ),
      installed.packageBuild,
    ],
    pluginEntry,
    mode: config.models?.mode,
    routes,
    refFacts,
    configEnv: config.env,
    environment,
    configProfiles: Object.entries(config.auth?.profiles ?? {}).filter(
      ([id, p]) => owns(p.provider) || profileRefs.has(id),
    ),
    configOrder: scoped(config.auth?.order),
    storeOrder: scoped(authStore.order),
    account,
    selectedCredentials,
  });
}
