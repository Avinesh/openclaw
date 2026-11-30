import { expect, it } from "vitest";
import type { ModelProviderConfig } from "../config/types.models.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { discoverModelsFromCapturedSources } from "./agent-model-discovery.js";
import { getPluginModelCatalogBinding } from "./plugin-model-catalog-binding.js";
import { PLUGIN_MODEL_CATALOG_GENERATED_BY } from "./plugin-model-catalog.js";
import { AuthStorage } from "./sessions/auth-storage.js";

const generatedProvider = {
  api: "openai-completions" as const,
  baseUrl: "https://fixture.example/v1",
  apiKey: "cached-key-is-not-current-auth",
  models: [{ id: "retained-model", name: "Generated model", contextWindow: 65536 }],
};
const catalogOwner = { id: "catalog-owner", providers: ["fixture"] };
function catalogs(
  providers: Record<string, typeof generatedProvider> = { fixture: generatedProvider },
  options: { binding?: string; liveProviderIds?: string[] } = {},
) {
  const contents = JSON.stringify({
    generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
    providers,
    ...(options.binding ? { listingFingerprints: { fixture: options.binding } } : {}),
  });
  return [{ pluginId: "catalog-owner", contents, liveProviderIds: options.liveProviderIds }];
}
const deferredMetadata = createPluginMetadataSnapshotFixture({
  plugins: [{ ...catalogOwner, activation: { onStartup: false } }],
});

type Sources = Parameters<typeof discoverModelsFromCapturedSources>[1];
function readCatalog(authStorage: AuthStorage, overrides: Partial<Sources> = {}) {
  return discoverModelsFromCapturedSources(authStorage, {
    config: {},
    modelsJsonContents: null,
    pluginCatalogs: catalogs(),
    pluginMetadataSnapshot: deferredMetadata,
    ...overrides,
  });
}
function configured(fixture: ModelProviderConfig) {
  return { models: { providers: { fixture } } };
}
function authoredModel(id: string, name: string, contextWindow: number) {
  return { ...generatedProvider, models: [{ id, name, contextWindow }] };
}

it("admits only this account's saved listing or this discovery's live rows", () => {
  const config = configured({ ...generatedProvider, apiKey: "current-configured-key", models: [] });
  const facts = { config, env: {}, credentials: {}, authStore: { version: 1, profiles: {} } };
  const binding = getPluginModelCatalogBinding({
    provider: "fixture",
    pluginId: catalogOwner.id,
    metadata: deferredMetadata,
    ...facts,
  });
  const pluginCatalogs = catalogs(undefined, { binding });
  const registry = readCatalog(AuthStorage.inMemory(), { ...facts, pluginCatalogs });
  expect(registry.find("fixture", "retained-model")).toMatchObject({
    name: "Generated model",
    contextWindow: 65536,
  });

  const rotated = configured({ ...generatedProvider, apiKey: "other-configured-key", models: [] });
  expect(
    readCatalog(AuthStorage.inMemory(), {
      ...facts,
      config: rotated,
      pluginCatalogs,
    }).getAll(),
  ).toEqual([]);
  expect(readCatalog(AuthStorage.inMemory(), facts).getAll()).toEqual([]);
  const live = { pluginCatalogs: catalogs(undefined, { liveProviderIds: ["fixture"] }) };
  expect(readCatalog(AuthStorage.inMemory(), live).getAll()).toEqual([]);
  expect(
    readCatalog(
      AuthStorage.inMemory({ fixture: { type: "api_key", key: "current-runtime-key" } }),
      live,
    ).find("fixture", "retained-model"),
  ).toBeDefined();
});

it("preserves authored rows independently of deferred generated membership", () => {
  const registry = readCatalog(AuthStorage.inMemory(), {
    modelsJsonContents: JSON.stringify({
      providers: {
        fixture: authoredModel("retained-model", "Authored model", 32768),
        manual: authoredModel("manual-model", "Manual root model", 16384),
        "auth-only": { apiKey: "auth-only-key", models: [] },
      },
    }),
  });

  expect(registry.getAll()).toMatchObject([
    { provider: "fixture", id: "retained-model", name: "Authored model", contextWindow: 32768 },
    { provider: "manual", id: "manual-model", name: "Manual root model", contextWindow: 16384 },
  ]);
});

it("does not use an unowned provider's authentication to revive a deferred owner", () => {
  const registry = readCatalog(
    AuthStorage.inMemory({ unrelated: { type: "api_key", key: "unrelated-current-key" } }),
    {
      pluginCatalogs: catalogs(
        { fixture: generatedProvider, unrelated: generatedProvider },
        { liveProviderIds: ["unrelated"] },
      ),
    },
  );

  expect(registry.getAll()).toEqual([]);
});

it("excludes generated native inventory for a configured proxy endpoint", () => {
  const registry = readCatalog(AuthStorage.inMemory(), {
    config: configured({ baseUrl: "https://proxy.example/v1", models: [] }),
    pluginCatalogs: catalogs(undefined, { liveProviderIds: ["fixture"] }),
    pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [
        {
          ...catalogOwner,
          providerEndpoints: [{ endpointClass: "openai-public", hosts: ["fixture.example"] }],
        },
      ],
    }),
  });
  expect(registry.getError()).toBeUndefined();
  expect(registry.getAll()).toEqual([]);
  expect(registry.fork(AuthStorage.inMemory()).getAll()).toEqual([]);
});

it.each([
  { source: "https://proxy.example/v1", baseUrl: "https://proxy.example", allowed: true },
  { source: "https://foreign.example/v1", baseUrl: "https://proxy.example", allowed: false },
  { source: "https://fixture.example/v1", baseUrl: undefined, allowed: true },
  { source: "https://proxy.example/v1", baseUrl: undefined, allowed: false },
])(
  "admits runtime inventory from $source for configured origin $baseUrl",
  ({ source, baseUrl, allowed }) => {
    const registry = readCatalog(AuthStorage.inMemory(), {
      config: baseUrl ? configured({ baseUrl, models: [] }) : {},
      pluginCatalogs: catalogs(
        { fixture: { ...generatedProvider, baseUrl: source } },
        { liveProviderIds: ["fixture"] },
      ),
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [
          {
            ...catalogOwner,
            modelCatalog: {
              discovery: { fixture: "runtime" },
              configuredEndpointDiscovery: ["fixture"],
              providers: { fixture: { baseUrl: "https://fixture.example/v1", models: [] } },
            },
          },
        ],
      }),
    });
    expect(registry.getError()).toBeUndefined();
    expect(Boolean(registry.find("fixture", "retained-model"))).toBe(allowed);
    expect(Boolean(registry.fork(AuthStorage.inMemory()).find("fixture", "retained-model"))).toBe(
      allowed,
    );
  },
);
