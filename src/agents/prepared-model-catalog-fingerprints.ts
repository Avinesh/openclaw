import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.types.js";
import type { PluginCache } from "../plugins/plugin-cache.types.js";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import type { PreparedModelCatalogWorkerInput } from "./prepared-model-catalog-worker.types.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";

/** The metadata owner observed unmanaged entrypoints; its worker must not stat a second copy. */
export function capturedCatalogEntrypointIdentity(
  plugin: Pick<PluginManifestRecord, "source" | "providerDiscoverySource">,
  cache: PluginCache,
): string | undefined {
  const entries = [];
  for (const entry of new Set([plugin.source, plugin.providerDiscoverySource])) {
    if (!entry) {
      continue;
    }
    const dir = path.dirname(entry);
    const facts = cache.roots
      .get(cache.rootAliases.get(dir) ?? dir)
      ?.paths.get(path.basename(entry));
    const stat = facts?.stat ?? facts?.lstat;
    if (!stat?.isFile()) {
      return undefined;
    }
    entries.push([entry, stat.dev, stat.ino, stat.size, stat.mtimeMs]);
  }
  return entries.length > 0 ? fingerprintPreparedRuntimeFacts(entries) : undefined;
}

function fingerprintPreparedModelCatalogPlugins(
  snapshot: PreparedModelCatalogWorkerInput["pluginMetadataSnapshot"],
  installedIndexFingerprint: string,
): string {
  return fingerprintPreparedRuntimeFacts({
    config: snapshot.configFingerprint ?? null,
    index: installedIndexFingerprint,
    pluginIds: snapshot.pluginIds ?? null,
    policy: snapshot.policyHash,
    workspaceDir: snapshot.workspaceDir ?? null,
    catalogEntrypointIdentities: snapshot.catalogEntrypointIdentities,
  });
}

const immutableGenerationConfigFingerprints = new WeakMap<OpenClawConfig, string>();

function fingerprintPreparedModelCatalogConfig(config: OpenClawConfig): string {
  const immutable = isDeeplyFrozenPlainData(config);
  const cached = immutable ? immutableGenerationConfigFingerprints.get(config) : undefined;
  if (cached !== undefined) {
    return cached;
  }
  // Worker generation facts must retain the distinction between undefined and null.
  const fingerprint = fingerprintPreparedRuntimeFacts(config);
  if (immutable) {
    immutableGenerationConfigFingerprints.set(config, fingerprint);
  }
  return fingerprint;
}

/** Registrations follow their loader context; agent credentials remain request-local. */
export function fingerprintPreparedModelCatalogPluginContext(
  value: PreparedModelCatalogWorkerInput,
): string {
  return fingerprintPreparedRuntimeFacts({
    config: fingerprintPreparedModelCatalogConfig(value.input.config),
    sourceConfigForSecrets: fingerprintPreparedModelCatalogConfig(value.sourceConfigForSecrets),
    configResolutionFacts: value.configResolutionFacts,
    sourceConfigResolutionFacts: value.sourceConfigResolutionFacts,
    env: value.input.env,
    workspaceDir: value.pluginMetadataSnapshot.workspaceDir ?? value.input.workspaceDir,
    allowGatewaySubagentBinding: value.input.allowGatewaySubagentBinding === true,
    preferBuiltPluginArtifacts: value.preferBuiltPluginArtifacts,
    pluginFingerprint: fingerprintPreparedModelCatalogPlugins(
      value.pluginMetadataSnapshot,
      value.installedIndexFingerprint,
    ),
  });
}

/** Transport reuse includes catalog data; registrations follow only their loader inputs. */
export function prepareModelCatalogWorkerContext(value: PreparedModelCatalogWorkerInput) {
  const registrationFingerprint = fingerprintPreparedModelCatalogPluginContext(value);
  return {
    workspaceDir: value.pluginMetadataSnapshot.workspaceDir ?? value.input.workspaceDir,
    registrationFingerprint,
    fingerprint: fingerprintPreparedRuntimeFacts({
      registrationFingerprint,
      remoteCatalogSource: value.remoteCatalog?.sourceUrl,
      remoteCatalogRevision: value.remoteCatalog?.revision,
    }),
  };
}
