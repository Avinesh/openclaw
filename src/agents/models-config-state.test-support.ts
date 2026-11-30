import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { MODELS_JSON_STATE } from "./models-config-state.js";
import { encodePluginModelCatalogRelativePath } from "./plugin-model-catalog-legacy-source.js";
import { PLUGIN_MODEL_CATALOG_GENERATED_BY } from "./plugin-model-catalog-repair.js";

export function resetModelsJsonReadyCacheForTest(): void {
  MODELS_JSON_STATE.writeQueue = new KeyedAsyncQueue();
  MODELS_JSON_STATE.readyCache.clear();
  MODELS_JSON_STATE.costCache.clear();
}

export function generatedCatalog(
  providers: Record<string, unknown>,
  listingFingerprints?: Record<string, string>,
) {
  return JSON.stringify({
    generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
    listingFingerprints,
    providers,
  });
}

export function providerCatalog(provider: string, apiKey?: string, malformed = false) {
  return generatedCatalog({
    [provider]: {
      baseUrl: `https://${provider}.example/v1`,
      api: malformed ? undefined : "openai-completions",
      apiKey,
      models: malformed
        ? [{ id: "missing-api" }]
        : [{ id: `${provider}-model`, name: `${provider} model` }],
    },
  });
}

export function catalogWrites(catalogs: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(catalogs).map(([id, contents]) => [
      encodePluginModelCatalogRelativePath(id),
      contents,
    ]),
  );
}

// Inspect the actual row, including NULL and its timestamp, independently of the catalog reader.
export function readCatalogCacheRow(agentDir: string, pluginId: string) {
  using db = new DatabaseSync(join(agentDir, "openclaw-agent.sqlite"), { readOnly: true });
  const row = db
    .prepare("SELECT value_json, updated_at FROM cache_entries WHERE scope = ? AND key = ?")
    .get("plugin-model-catalog-v1", pluginId);
  return expectDefined(row, `generated catalog cache row for ${pluginId}`);
}

export function updateCatalogCacheRow(
  agentDir: string,
  pluginId: string,
  contents: string | null,
  at?: number,
) {
  using db = new DatabaseSync(join(agentDir, "openclaw-agent.sqlite"));
  db.prepare(
    "UPDATE cache_entries SET value_json = ?, updated_at = coalesce(?, updated_at) WHERE scope = ? AND key = ?",
  ).run(contents, at ?? null, "plugin-model-catalog-v1", pluginId);
}
