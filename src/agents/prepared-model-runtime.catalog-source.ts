import { buildModelCatalogMergeKey } from "@openclaw/model-catalog-core/model-catalog-refs";
import { planManifestModelCatalogRows } from "../model-catalog/manifest-planner.js";
import { resolveInstalledManifestRegistryIndexFingerprint } from "../plugins/manifest-registry-installed.js";
import { resolveEligibleManifestCatalogPlugins } from "./model-catalog-manifest.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import {
  getPreparedModelFullCatalogAuth,
  hasSamePreparedModelCatalogAuth,
  preparedModelCatalogAuthIdentity,
  type PreparedModelCatalogAuth,
} from "./prepared-model-runtime-auth.js";
import type {
  PreparedModelRuntimeAgentFacts,
  PreparedModelRuntimeCatalogAccessParams,
} from "./prepared-model-runtime.catalog-contract.js";
import {
  filterNativeModelCatalogScopes,
  selectPreparedModelCatalogInventory,
} from "./prepared-model-runtime.catalog-publication.js";
import { discoveryDeadline } from "./prepared-model-runtime.discovery-retry.js";
import { preparedModelInventoryKey } from "./prepared-model-runtime.facts.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import type {
  PreparedModelCatalogInventory,
  PreparedModelCatalogProviderFacts,
  PreparedModelRuntimeOwner,
  PreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime.types.js";

/** Keep acquired provider scopes after auth replacement removes their rows. */
export function createCatalogInventoryPublisher(
  owner: Pick<PreparedModelRuntimeOwner, "catalogInventory">,
) {
  const acquiredProviderIds = new Set([
    ...(owner.catalogInventory?.acquiredProviderIds ?? []),
    ...(owner.catalogInventory?.providers.keys() ?? []),
  ]);
  return (inventory: PreparedModelCatalogInventory | undefined) => {
    // A native no-op does not replace the retained provider acquisition history.
    if (!inventory) {
      return;
    }
    for (const provider of inventory.providers.keys()) {
      acquiredProviderIds.add(provider);
    }
    inventory.acquiredProviderIds = acquiredProviderIds;
    owner.catalogInventory = inventory;
  };
}

function preparedProviderCatalogSource(
  facts: PreparedModelRuntimeAgentFacts,
  generation: PreparedModelRuntimePluginGeneration,
  provider: string,
  normalize: (provider: string) => string,
): string {
  const { config } = facts.input;
  const { owners } = generation.pluginMetadataSnapshot;
  const pluginIds = new Set([
    ...(owners.providers.get(provider) ?? []),
    ...(owners.modelCatalogProviders.get(provider) ?? []),
  ]);
  const providerEntries = <T>(entries: Record<string, T> | undefined) =>
    Object.fromEntries(Object.entries(entries ?? {}).filter(([id]) => normalize(id) === provider));
  return fingerprintPreparedRuntimeFacts({
    // An upgraded owning plugin may list different models; its rows are not carried across.
    pluginPackages: generation.pluginMetadataSnapshot.index.plugins
      .filter(({ pluginId }) => pluginIds.has(pluginId))
      .map(({ pluginId, enabled, packageVersion, installRecordHash }) => [
        pluginId,
        enabled,
        packageVersion,
        installRecordHash,
      ]),
    remoteCatalogSource: generation.remoteCatalog?.sourceUrl,
    remoteCatalogRevision: generation.remoteCatalog?.revision,
    models: { ...config.models, providers: providerEntries(config.models?.providers) },
    auth: {
      profiles: Object.fromEntries(
        Object.entries(config.auth?.profiles ?? {}).filter(
          ([, profile]) => normalize(profile.provider) === provider,
        ),
      ),
      order: providerEntries(config.auth?.order),
    },
    plugins: {
      ...config.plugins,
      allow: config.plugins?.allow?.filter((id) => pluginIds.has(id)),
      deny: config.plugins?.deny?.filter((id) => pluginIds.has(id)),
      entries: Object.fromEntries([...pluginIds].map((id) => [id, config.plugins?.entries?.[id]])),
    },
    env: { config: config.env, runtime: facts.env },
  });
}

function preparedProviderCatalogCredentials(
  source: Pick<PreparedModelCatalogAuth, "authStore" | "credentials">,
  provider: string,
  normalize: (provider: string) => string,
): string {
  return fingerprintPreparedRuntimeFacts({
    ...preparedModelCatalogAuthIdentity(source, (id) => normalize(id) === provider),
    order: Object.fromEntries(
      Object.entries(source.authStore.order ?? {}).filter(([id]) => normalize(id) === provider),
    ),
  });
}

/** Reuse only catalog rows whose provider identity and credentials survived publication. */
export function prepareRetainedProviderCatalog(
  params: Omit<PreparedModelRuntimeCatalogAccessParams, "seedInventory">,
  normalizeProvider: (provider: string) => string,
  eligibleProviders: readonly string[],
  // Read once here so persistent catalog callbacks never retain another owner's inventory.
  seed?: PreparedModelCatalogInventory,
) {
  const facts = params.agentFacts;
  const inventoryKey = preparedModelInventoryKey(facts.input);
  const nativeSource = fingerprintPreparedRuntimeFacts({
    runtimePluginSelections: facts.input.runtimePluginSelections,
    config: params.nativeConfigFingerprint,
    configuredModelRefs: facts.configuredModelRefs,
  });
  const pluginFingerprint = resolveInstalledManifestRegistryIndexFingerprint(
    params.pluginGeneration.pluginMetadataSnapshot.index,
  );
  // A seed proves rows only for the same plugin set; another workspace's plugins could provide
  // the same provider id with different code, so a different set starts cold.
  const inventory =
    params.inventoryOwner.catalogInventory ??
    (seed?.pluginFingerprint === pluginFingerprint ? seed : undefined);
  // A full acquisition can publish rows outside the selected or credentialed providers.
  const providerSources = new Map(
    [
      ...new Set([
        ...eligibleProviders,
        ...(inventory?.providers.keys() ?? []),
        ...(inventory?.passiveProviderSources?.keys() ?? []),
      ]),
    ].map((provider) => [
      provider,
      preparedProviderCatalogSource(facts, params.pluginGeneration, provider, normalizeProvider),
    ]),
  );
  const previousAuth = inventory && getPreparedModelFullCatalogAuth(inventory.catalog);
  // A provider whose own config and credentials are unchanged keeps its rows visible; a changed
  // or removed provider loses them at once. Rows from another plugin generation stay
  // provisional until this generation rediscovers them.
  const keptProviders = new Set(
    [...providerSources.keys()].filter(
      (provider) =>
        (inventory?.providers.get(provider)?.source ??
          inventory?.passiveProviderSources?.get(provider)) === providerSources.get(provider) &&
        hasSamePreparedModelCatalogAuth(
          previousAuth,
          facts,
          (id) => normalizeProvider(id) === provider,
        ),
    ),
  );
  const provenProviders =
    inventory?.pluginFingerprint === pluginFingerprint ? keptProviders : new Set<string>();
  const retainedInventory: PreparedModelCatalogInventory | undefined =
    inventory && keptProviders.size
      ? {
          ...selectPreparedModelCatalogInventory(inventory, (provider) =>
            keptProviders.has(normalizeProvider(provider)),
          ),
          nativeSource,
        }
      : undefined;
  if (retainedInventory) {
    retainedInventory.providers = new Map(
      [...retainedInventory.providers].map(([provider, providerFacts]) => [
        provider,
        provenProviders.has(provider) ? providerFacts : { ...providerFacts, provisional: true },
      ]),
    );
    // A harness may list models from any agent or plugin setting, so native rows survive only an
    // unchanged native source. Native presence markers and empty credentials do not identify
    // an account.
    const identifiedNativeProviders = new Set(
      inventory?.nativeSource === nativeSource
        ? Object.entries(facts.credentials).flatMap(([provider, credential]) =>
            credential.type === "api_key" && credential.nativeAuth
              ? []
              : [normalizeProvider(provider)],
          )
        : [],
    );
    const includesNativeProvider = (provider: string) =>
      identifiedNativeProviders.has(normalizeProvider(provider));
    const retain = (entry: ModelCatalogSnapshot["entries"][number]) =>
      !entry.nativeRuntime || includesNativeProvider(entry.provider);
    retainedInventory.catalog.entries = retainedInventory.catalog.entries.filter(retain);
    retainedInventory.catalog.routeVariants =
      retainedInventory.catalog.routeVariants.filter(retain);
    retainedInventory.catalog.nativeProviderOutcomes = filterNativeModelCatalogScopes(
      retainedInventory.catalog.nativeProviderOutcomes,
      includesNativeProvider,
    );
    // Untagged harness rows describe the current host projection, not identified native
    // account inventory. Reacquire them with this generation before enriching API routes.
    retainedInventory.catalog.nativeHostRows = undefined;
  }
  // Changed providers and provisional rows are reacquired by this generation.
  const unretainedProviders = new Set(
    [...(inventory?.providers.keys() ?? [])].filter((provider) => !provenProviders.has(provider)),
  );
  if (
    retainedInventory?.passiveProviderSources?.size &&
    inventory?.pluginFingerprint !== pluginFingerprint
  ) {
    // Recheck full-only rows without turning a bundled, configured or static-hook declaration
    // into a request to an unrelated provider. A provider can publish both kinds of row.
    const bundled = planManifestModelCatalogRows({
      registry: {
        plugins: resolveEligibleManifestCatalogPlugins(
          params.pluginGeneration.pluginMetadataSnapshot,
          facts.input.config,
        ),
      },
      providerFilters: [...retainedInventory.passiveProviderSources.keys()],
    });
    const staticRows = new Set(bundled.rows.map((row) => row.mergeKey));
    const keyOf = (row: { provider: string; id: string }) =>
      buildModelCatalogMergeKey(normalizeProvider(row.provider), row.id);
    for (const row of [
      ...params.catalogFacts.modelCatalog.entries,
      ...(retainedInventory.catalog.staticEntries ?? []),
    ]) {
      staticRows.add(keyOf(row));
    }
    // Every retained row has a searched or passive source. Searched providers are already
    // queued for this plugin change; a full-only row adds its passive provider just once.
    for (const row of retainedInventory.catalog.entries) {
      if (!row.nativeRuntime && !staticRows.has(keyOf(row))) {
        unretainedProviders.add(normalizeProvider(row.provider));
      }
    }
  }
  // Only prepared facts escape; callbacks here would retain the previous inventory.
  return {
    retainedInventory,
    providerSources,
    unretainedProviders: [...unretainedProviders],
    inventoryKey,
    nativeSource,
    pluginFingerprint,
  };
}

/** Keep identity for unchanged display rows without treating them as a completed search. */
export function recordProviderCoverage(params: {
  catalog: ModelCatalogSnapshot;
  searched: ReadonlySet<string>;
  retainPassive: boolean;
  providerExpiries: ReadonlyMap<string, number>;
  legacyProviders: ReadonlySet<string>;
  previous?: PreparedModelCatalogInventory;
  providerSources: Map<string, string>;
  facts: PreparedModelRuntimeAgentFacts;
  generation: PreparedModelRuntimePluginGeneration;
  normalizeProvider: (id: string) => string;
}) {
  const { catalog, searched, facts, providerSources, normalizeProvider } = params;
  const sourceFor = (provider: string) => {
    const source =
      providerSources.get(provider) ??
      preparedProviderCatalogSource(facts, params.generation, provider, normalizeProvider);
    providerSources.set(provider, source);
    return source;
  };
  const completedProviders = new Map<string, PreparedModelCatalogProviderFacts>(
    [...searched].map((provider) => {
      const failed = catalog.providerOutcomes?.some(
        (outcome) => normalizeProvider(outcome.provider) === provider && outcome.status !== "ready",
      );
      return [
        provider,
        {
          source: sourceFor(provider),
          credentials: preparedProviderCatalogCredentials(facts, provider, normalizeProvider),
          ...discoveryDeadline(
            failed,
            params.providerExpiries.get(provider),
            params.previous?.providers.get(provider),
          ),
        },
      ] as const;
    }),
  );
  for (const provider of params.legacyProviders) {
    const completed = completedProviders.get(provider);
    if (completed) {
      completed.legacyAcquired = true;
    }
  }
  const passiveProviderSources = new Map<string, string>();
  if (params.retainPassive) {
    for (const entry of catalog.entries) {
      const id = normalizeProvider(entry.provider);
      if (!searched.has(id) && !passiveProviderSources.has(id)) {
        passiveProviderSources.set(id, sourceFor(id));
      }
    }
  }
  return { completedProviders, passiveProviderSources };
}

/** Providers whose source or credentials changed, including dropped and provisional rows. */
export function listChangedPreparedCatalogProviders(
  facts: PreparedModelRuntimeAgentFacts,
  normalizeProvider: (provider: string) => string,
  providerSources: ReadonlyMap<string, string>,
  credentialProviders: readonly string[],
  unretainedProviders: readonly string[],
  inventory: PreparedModelCatalogInventory | undefined,
  candidates: readonly string[] = [
    ...credentialProviders,
    ...unretainedProviders.filter(
      (provider) =>
        !inventory?.providers.has(provider) || inventory.providers.get(provider)?.provisional,
    ),
  ],
): string[] {
  return [...new Set(candidates.map(normalizeProvider))].filter(
    (provider) =>
      inventory?.providers.get(provider)?.provisional === true ||
      inventory?.providers.get(provider)?.source !== providerSources.get(provider) ||
      inventory?.providers.get(provider)?.credentials !==
        preparedProviderCatalogCredentials(facts, provider, normalizeProvider),
  );
}
