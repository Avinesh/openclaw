/** Fixtures for authored models.json, live discovery and account-bound SQLite catalogs. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.types.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../auth-profiles/credential-fixtures.test-support.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { getPluginModelCatalogBinding } from "../plugin-model-catalog-binding.js";
import { LivePluginModelCatalog } from "../plugin-model-catalog-listings.js";
import {
  encodePluginModelCatalogRelativePath,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
  type PersistedPluginModelCatalog,
} from "../plugin-model-catalog.js";
import type { ApiKeyCredential } from "./auth-storage.js";

type Providers = Record<string, unknown>;
export const providerConfig = (
  models: readonly unknown[],
  config: Record<string, unknown> = {},
) => ({
  baseUrl: "https://models.example/v1",
  api: "openai-completions",
  models,
  ...config,
});

export function writeModelsFile(agentDir: string, providers: Providers = {}) {
  const file = join(agentDir, "models.json");
  writeFileSync(file, JSON.stringify({ providers }), "utf8");
  return file;
}

export function useModelsFileFixture() {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(async () => {
      for (const dir of tempDirs.dirs) {
        await closeOpenClawAgentDatabasesAsync(dir);
      }
      cleanup();
    }),
  );
  return (providers?: Providers) =>
    writeModelsFile(tempDirs.make("openclaw-model-registry-"), providers);
}

export function pluginOwnerSnapshot(
  provider: string,
  pluginId = provider,
  manifest: Pick<
    PluginManifestRecord,
    "activation" | "providerEndpoints" | "modelCatalog" | "setup" | "nonSecretAuthMarkers"
  > = {},
) {
  return createPluginMetadataSnapshotFixture({
    plugins: [{ id: pluginId, providers: [provider], ...manifest }],
  });
}

export function catalogAuth(key: string, ...providers: string[]) {
  const credentials: Record<string, ApiKeyCredential> = {};
  const profiles: AuthProfileStore["profiles"] = {};
  for (const provider of providers) {
    credentials[provider] = { type: "api_key", key };
    profiles[provider + ":default"] = createApiKeyCredential(provider, key);
  }
  return { credentials, authStore: createAuthProfileStoreFixture(profiles) };
}

export const generatedCatalog = (
  providers: Providers,
  listingFingerprints?: Record<string, string>,
) => ({
  generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
  providers,
  listingFingerprints,
});

export function capturedCatalog(pluginId: string, providers: Providers, liveIds?: string[]) {
  const contents = JSON.stringify(generatedCatalog(providers));
  return liveIds ? new LivePluginModelCatalog(pluginId, contents, liveIds) : { pluginId, contents };
}

export function boundCatalog(
  provider: string,
  pluginId: string,
  entry: unknown,
  facts: Omit<Parameters<typeof getPluginModelCatalogBinding>[0], "provider" | "pluginId">,
) {
  const binding = expectDefined(
    getPluginModelCatalogBinding({ provider, pluginId, ...facts }),
    "bound fixture listing",
  );
  return {
    pluginId,
    contents: JSON.stringify(generatedCatalog({ [provider]: entry }, { [provider]: binding })),
  };
}

export function persistCatalogs(agentDir: string, ...catalogs: PersistedPluginModelCatalog[]) {
  return replacePersistedPluginModelCatalogs({
    agentDir,
    pluginCatalogWrites: Object.fromEntries(
      catalogs.map(({ pluginId, contents }) => [
        encodePluginModelCatalogRelativePath(pluginId),
        contents,
      ]),
    ),
  });
}
