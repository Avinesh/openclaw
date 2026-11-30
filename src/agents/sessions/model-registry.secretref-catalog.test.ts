import { afterEach, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { configFor } from "../model-auth.fixtures.test-support.js";
import { AuthStorage } from "./auth-storage.js";
import { ModelRegistry } from "./model-registry.js";
import { pluginOwnerSnapshot, capturedCatalog } from "./model-registry.test-support.js";

const provider = "deferred-catalog-fixture";
const pluginId = "deferred-catalog-owner";
const baseUrl = "https://catalog.example.test/v1";
const metadata = pluginOwnerSnapshot(provider, pluginId, { activation: { onStartup: false } });
const configWithKey = (apiKey: ModelProviderConfig["apiKey"]) =>
  configFor(provider, baseUrl, { api: "openai-completions", apiKey });
const secretRef = (id: string) => ({ source: "store" as const, provider: "default", id });
const sourceConfig = configWithKey(secretRef("CATALOG_FIXTURE_KEY"));
const runtimeConfig = configWithKey("resolved-fixture-key");

function createRegistry(config: OpenClawConfig, live = false) {
  return ModelRegistry.create(AuthStorage.inMemory({}), "captured:models.json", {
    config,
    modelsJsonContents: null,
    pluginMetadataSnapshot: metadata,
    pluginCatalogs: [
      capturedCatalog(
        pluginId,
        {
          [provider]: {
            baseUrl,
            api: "openai-completions",
            apiKey: "stale-cached-key-must-not-admit-inventory",
            models: [{ id: "discovered-chat-model" }],
          },
        },
        live ? [provider] : undefined,
      ),
    ],
  });
}

afterEach(clearRuntimeConfigSnapshot);

it.each(["source", "runtime"] as const)(
  "shows a live listing for a materialized provider key with %s config without trusting legacy storage",
  (view) => {
    setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
    const config = view === "source" ? sourceConfig : runtimeConfig;
    const registry = createRegistry(config, true);
    expect(registry.getError()).toBeUndefined();
    expect(registry.getAll().map((model) => model.id)).toEqual(["discovered-chat-model"]);
    expect(createRegistry(config).getAll()).toEqual([]);
  },
);

it("does not admit cached inventory for an unresolved provider SecretRef", () => {
  setRuntimeConfigSnapshot(sourceConfig, sourceConfig);
  expect(createRegistry(sourceConfig).getAll()).toEqual([]);
});

it("does not borrow a resolved key from a different provider configuration", () => {
  setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
  const changed = configWithKey(secretRef("OTHER_FIXTURE_KEY"));
  expect(createRegistry(changed).getAll()).toEqual([]);
});
