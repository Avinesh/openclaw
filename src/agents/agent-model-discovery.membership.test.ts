import { expect, it } from "vitest";
import { discoverModelsFromCapturedSources } from "./agent-model-discovery.js";
import { configFor } from "./model-auth.fixtures.test-support.js";
import { createCapturedAuthStorage } from "./sessions/auth-storage-captured.js";
import { AuthStorage } from "./sessions/auth-storage.js";
import {
  boundCatalog,
  capturedCatalog,
  pluginOwnerSnapshot,
} from "./sessions/model-registry.test-support.js";

const generatedProvider = {
  api: "openai-completions" as const,
  baseUrl: "https://fixture.example/v1",
  apiKey: "cached-key-is-not-current-auth",
  models: [{ id: "retained-model", name: "Generated model", contextWindow: 65536 }],
};
const owner = "catalog-owner";
const providers = { fixture: generatedProvider };
const deferredMetadata = pluginOwnerSnapshot("fixture", owner, {
  activation: { onStartup: false },
});

type Sources = Parameters<typeof discoverModelsFromCapturedSources>[1];
function readCatalog(overrides: Partial<Sources> = {}, authStorage = AuthStorage.inMemory()) {
  return discoverModelsFromCapturedSources(authStorage, {
    config: {},
    modelsJsonContents: null,
    pluginCatalogs: [capturedCatalog(owner, providers)],
    pluginMetadataSnapshot: deferredMetadata,
    ...overrides,
  });
}
function authoredModel(id: string, name: string, contextWindow: number) {
  return { ...generatedProvider, models: [{ id, name, contextWindow }] };
}

it("admits only this account's saved listing or this discovery's live rows", () => {
  const configured = (apiKey: string) =>
    configFor("fixture", generatedProvider.baseUrl, { api: generatedProvider.api, apiKey });
  const facts = {
    config: configured("current-configured-key"),
    env: {},
    credentials: {},
    authStore: { version: 1, profiles: {} },
  };
  const pluginCatalogs = [
    boundCatalog("fixture", owner, generatedProvider, { ...facts, metadata: deferredMetadata }),
  ];
  const storage = createCapturedAuthStorage(facts);
  const registry = readCatalog({ config: facts.config, pluginCatalogs }, storage);
  expect(registry.find("fixture", "retained-model")).toMatchObject({
    name: "Generated model",
    contextWindow: 65536,
  });

  expect(
    readCatalog({ config: configured("other-configured-key"), pluginCatalogs }, storage).getAll(),
  ).toEqual([]);
  expect(readCatalog({ config: facts.config }, storage).getAll()).toEqual([]);
  const live = { pluginCatalogs: [capturedCatalog(owner, providers, ["fixture"])] };
  expect(readCatalog(live).getAll()).toEqual([]);
  const current = AuthStorage.inMemory({
    fixture: { type: "api_key", key: "current-runtime-key" },
  });
  expect(readCatalog(live, current).find("fixture", "retained-model")).toBeDefined();
});

it("preserves authored rows independently of deferred generated membership", () => {
  const registry = readCatalog({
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
  const unrelated = AuthStorage.inMemory({
    unrelated: { type: "api_key", key: "unrelated-current-key" },
  });
  const registry = readCatalog(
    {
      pluginCatalogs: [
        capturedCatalog(owner, { ...providers, unrelated: generatedProvider }, ["unrelated"]),
      ],
    },
    unrelated,
  );

  expect(registry.getAll()).toEqual([]);
});

it("excludes generated native inventory for a configured proxy endpoint", () => {
  const registry = readCatalog({
    config: configFor("fixture", "https://proxy.example/v1"),
    pluginCatalogs: [capturedCatalog(owner, providers, ["fixture"])],
    pluginMetadataSnapshot: pluginOwnerSnapshot("fixture", owner, {
      providerEndpoints: [{ endpointClass: "openai-public", hosts: ["fixture.example"] }],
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
    const registry = readCatalog({
      config: baseUrl ? configFor("fixture", baseUrl) : {},
      pluginCatalogs: [
        capturedCatalog(owner, { fixture: { ...generatedProvider, baseUrl: source } }, ["fixture"]),
      ],
      pluginMetadataSnapshot: pluginOwnerSnapshot("fixture", owner, {
        modelCatalog: {
          discovery: { fixture: "runtime" },
          configuredEndpointDiscovery: ["fixture"],
          providers: { fixture: { baseUrl: generatedProvider.baseUrl, models: [] } },
        },
      }),
    });
    expect(registry.getError()).toBeUndefined();
    expect(Boolean(registry.find("fixture", "retained-model"))).toBe(allowed);
    expect(Boolean(registry.fork(AuthStorage.inMemory()).find("fixture", "retained-model"))).toBe(
      allowed,
    );
  },
);
