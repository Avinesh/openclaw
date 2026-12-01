import fs from "node:fs/promises";
import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import type { ModelProviderConfig } from "../config/types.models.js";
import * as privateFileStoreRuntime from "../infra/private-file-store.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog.types.js";
import * as policyArtifacts from "../plugins/provider-public-artifacts.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  createOpenClawTestState,
  type OpenClawTestState as State,
} from "../test-utils/openclaw-test-state.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/runtime-snapshots.js";
import {
  configForProviders,
  modelDefinition,
  providerEntry,
} from "./model-auth.fixtures.test-support.js";
import { catalogWrites, generatedCatalog } from "./models-config-state.test-support.js";
import {
  prepareImplicitProviderStaticCatalog,
  resolveImplicitProviders,
} from "./models-config.providers.implicit.js";
import { projectPluginModelCatalogProvider } from "./plugin-model-catalog-inventory.js";
import { AuthStorage } from "./sessions/auth-storage.js";
import { ModelRegistry } from "./sessions/model-registry.js";

const { discoverProviders } = vi.hoisted(() => ({ discoverProviders: vi.fn() }));
vi.mock("../plugins/provider-discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-discovery.js")>()),
  resolveRuntimePluginDiscoveryProviders: discoverProviders,
}));

import { planOpenClawModelsJsonSourceWithInput as planSource } from "./models-config.core.js";
import { ensureOpenClawModelsJson as ensureModels } from "./models-config.js";
import {
  loadPersistedPluginModelCatalogsReadOnly,
  replacePersistedPluginModelCatalogs,
} from "./plugin-model-catalog.js";

const native: ModelProviderConfig = {
  baseUrl: "https://native.example/v1",
  api: "openai-completions",
  models: [modelDefinition("native-model", { contextWindow: 128000 })],
};
const manualProvider = {
  ...native,
  baseUrl: "https://manual.example/v1",
  headers: { "X-Manual": "preserve" },
};
const aliases = { latest: "middle", middle: "final" };
const catalogOwner = {
  id: "catalog-owner",
  providers: ["fixture", "cached-fixture"],
  modelIdNormalization: { providers: { fixture: { aliases }, "cached-fixture": { aliases } } },
};
const createMetadata = () => createPluginMetadataSnapshotFixture({ plugins: [catalogOwner] });
function discovery(provider = native, hookAliases?: string[]): ProviderPlugin {
  return {
    id: "fixture",
    pluginId: "catalog-owner",
    label: "Fixture",
    auth: [],
    hookAliases,
    staticCatalog: { order: "simple", run: async () => ({ provider }) },
  };
}
const ids = (provider: ModelProviderConfig) => provider.models.map(({ id }) => id);

let state: State;
let metadata: ReturnType<typeof createMetadata>;
let agentDir: string;
let rootPath: string;
const context = () => ({ env: state.env, pluginMetadataSnapshot: metadata });
const configured = configForProviders({ configured: native });
const ensureConfigured = () => ensureModels(configured, agentDir, context());
const seedCatalogs = (catalogs: Record<string, string>, env?: NodeJS.ProcessEnv) =>
  replacePersistedPluginModelCatalogs({
    agentDir,
    env,
    pluginCatalogWrites: catalogWrites(catalogs),
  });
function generatedOwner(plan: Awaited<ReturnType<typeof planSource>>) {
  const generated = plan.pluginCatalogs.find(({ pluginId }) => pluginId === catalogOwner.id);
  assert(generated, "The producing plugin must retain its generated catalog");
  return generated;
}
beforeEach(async () => {
  clearRuntimeAuthProfileStoreSnapshots();
  state = await createOpenClawTestState({ label: "manual-root-catalog" });
  metadata = createMetadata();
  agentDir = state.agentDir();
  rootPath = path.join(agentDir, "models.json");
  await fs.mkdir(agentDir, { recursive: true });
  discoverProviders.mockResolvedValue([]);
});
afterEach(async () => {
  clearRuntimeAuthProfileStoreSnapshots();
  await state.cleanup();
  vi.clearAllMocks();
});

it.each([undefined, "{broken"])("rebuilds a missing or malformed root (%s)", async (contents) => {
  if (contents !== undefined) {
    await fs.writeFile(rootPath, contents);
  }

  await ensureConfigured();
  expect(JSON.parse(await fs.readFile(rootPath, "utf8"))).toMatchObject({
    providers: { configured: { baseUrl: native.baseUrl, models: [{ id: "native-model" }] } },
  });
});

it("preserves manual catalog bytes when the existing file cannot be read", async () => {
  const root = { providers: { manual: manualProvider } };
  const originalBytes = Buffer.from(`${JSON.stringify(root, null, 2)}\n`);
  await fs.writeFile(rootPath, originalBytes);

  const ioError = Object.assign(new Error("fixture models.json read failed"), { code: "EIO" });
  const readError = new FsSafeError("read-failed", "models.json could not be read", {
    cause: ioError,
  });
  const createStore = privateFileStoreRuntime.privateFileStore;
  let faultTriggered = false;
  using _ = vi.spyOn(privateFileStoreRuntime, "privateFileStore").mockImplementation((rootDir) => {
    const store = createStore(rootDir);
    if (rootDir !== agentDir) {
      return store;
    }
    return {
      ...store,
      readTextIfExists: async (relativePath, options) => {
        if (relativePath === "models.json" && !faultTriggered) {
          faultTriggered = true;
          throw readError;
        }
        return store.readTextIfExists(relativePath, options);
      },
    };
  });

  await expect(ensureConfigured()).rejects.toBe(readError);
  expect(faultTriggered).toBe(true);
  expect(await fs.readFile(rootPath)).toEqual(originalBytes);
});

it("withdraws only the successful empty listing from the saved catalog", async () => {
  const familyProviderIds = ["local", "offline", "skipped", "other-account", "outside"];
  const saved = { ...native, models: [modelDefinition("shared")] };
  const oldProviders = Object.fromEntries(familyProviderIds.map((id) => [id, saved]));
  const fingerprints = Object.fromEntries(familyProviderIds.map((id) => [id, id]));
  const otherOwner = generatedCatalog({ foreign: saved }, { foreign: "foreign" });
  await seedCatalogs(
    { family: generatedCatalog(oldProviders, fingerprints), foreign: otherOwner },
    state.env,
  );
  const outcomes: ProviderCatalogOutcome[] = [
    {
      provider: "local",
      status: "ready",
      modelIdCatalog: { baseUrl: saved.baseUrl, modelIds: [] },
    },
    { provider: "offline", status: "unavailable" },
    { provider: "other-account", profileId: "a", status: "ready", listedModelIds: [] },
    { provider: "other-account", profileId: "b", status: "ready", listedModelIds: ["shared"] },
    { provider: "outside", status: "ready", listedModelIds: [] },
    { provider: "foreign", status: "ready", listedModelIds: [] },
  ];
  discoverProviders.mockResolvedValue([
    {
      id: "local",
      label: "local",
      auth: [],
      pluginId: "family",
      catalog: { order: "simple", run: async () => ({ providers: {}, outcomes }) },
    } satisfies ProviderPlugin,
  ]);
  await ensureModels({}, agentDir, {
    env: state.env,
    pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [
        { id: "family", providers: familyProviderIds },
        { id: "foreign", providers: ["foreign"] },
      ],
    }),
    providerDiscoveryProviderIds: familyProviderIds.filter((id) => id !== "outside"),
  });
  const disk = loadPersistedPluginModelCatalogsReadOnly(agentDir);
  const family = JSON.parse(disk.find(({ pluginId }) => pluginId === "family")!.contents);
  expect(family.providers).toEqual({ ...oldProviders, local: { models: [] } });
  expect(family.listingFingerprints).toEqual(
    Object.fromEntries(familyProviderIds.slice(1).map((id) => [id, id])),
  );
  expect(disk.find(({ pluginId }) => pluginId === "foreign")?.contents).toBe(otherOwner);
});

it("keeps manual, implicit, and generated ids literal across replanning", async () => {
  const modelIds = ["latest", "middle"];
  const models = modelIds.map((id) => ({ ...native.models[0]!, id, name: id }));
  discoverProviders.mockResolvedValue([
    discovery({ ...native, models: [...native.models, ...models] }),
  ]);
  const manual: ModelProviderConfig = {
    ...manualProvider,
    apiKey: "manual-root-key",
    models: [modelDefinition("manual-model", { contextWindow: 24576 }), ...models],
  };
  const root = {
    providers: { fixture: manual, "auth-only": { apiKey: "auth-only-key", models: [] } },
  };
  let rootContents = JSON.stringify(root);
  let pluginContents = generatedCatalog({
    fixture: { ...native, baseUrl: "https://persisted.example/v1", apiKey: "persisted-plugin-key" },
    "cached-fixture": { ...native, models },
  });

  for (let pass = 0; pass < 3; pass++) {
    // Each pass starts from the prior planned generation, installed only by this fixture.
    await fs.writeFile(rootPath, rootContents);
    await seedCatalogs({ [catalogOwner.id]: pluginContents });
    const persistedCatalogs = loadPersistedPluginModelCatalogsReadOnly(agentDir);
    const planned = await planSource({}, agentDir, {
      ...context(),
      providerDiscoveryProviderIds: ["fixture"],
      providerDiscoveryEntriesOnly: true,
    });

    assert(planned.modelsJsonContents, "The plan must retain the manual root catalog");
    const plannedRoot = JSON.parse(planned.modelsJsonContents);
    expect(plannedRoot).toEqual(root);
    expect(ids(plannedRoot.providers.fixture)).toEqual(["manual-model", ...modelIds]);
    expect(planned.pluginCatalogs).toHaveLength(1);
    const generated = generatedOwner(planned);
    const generatedProviders = JSON.parse(generated.contents).providers;
    expect(generatedProviders.fixture.baseUrl).toBe(native.baseUrl);
    expect(generated.contents).not.toContain("persisted-plugin-key");
    expect(ids(generatedProviders.fixture)).toEqual(["native-model", ...modelIds]);
    expect(generatedProviders["cached-fixture"]).toBeUndefined();
    expect(await fs.readFile(rootPath, "utf8")).toBe(rootContents);
    expect(loadPersistedPluginModelCatalogsReadOnly(agentDir)).toEqual(persistedCatalogs);
    rootContents = planned.modelsJsonContents;
    pluginContents = generated.contents;
  }
});

it("keeps discovery output under an unowned hook alias out of the root catalog", async () => {
  // Unowned hook aliases must stay with their producing plugin, never the root catalog.
  discoverProviders.mockResolvedValue([discovery(native, ["fixture-alias"])]);

  const planned = await planSource({}, agentDir, context());

  assert(planned.modelsJsonContents, "The plan must write a root catalog");
  expect(JSON.parse(planned.modelsJsonContents)).toEqual({ providers: {} });
  const generated = generatedOwner(planned);
  expect(Object.keys(JSON.parse(generated.contents).providers).toSorted()).toEqual([
    "fixture",
    "fixture-alias",
  ]);
});

it("saves ClawRouter's native routes and account tiers alongside an uncacheable model", async () => {
  const baseUrl = "https://router.example/v1";
  const nativeUrl = baseUrl + "/native/vertex";
  const privateUrl = nativeUrl + "/private/fixture-secret";
  const route = {
    api: "openai-responses" as const,
    baseUrl,
    serviceTiers: ["priority", "default"],
    permittedServiceTiers: ["default"],
  };
  const bedrockUrl = baseUrl + "/proxy/aws-bedrock/nova_stream";
  const routed = (
    id: string,
    api: NonNullable<ModelProviderConfig["api"]>,
    endpoint: string,
    facts: Record<string, unknown>,
  ) =>
    modelDefinition(id, {
      api,
      baseUrl: endpoint,
      params: { clawrouterRoute: { api, baseUrl: endpoint, ...facts }, other: "fixture-secret" },
    });
  const provider = providerEntry(baseUrl, {
    api: "openai-responses",
    models: [
      routed("openai/chat", route.api, baseUrl, { ...route, extra: "fixture-secret" }),
      ...[
        "vertex/opaque-catalog-id",
        "vertex/pinned-api",
        "vertex/pinned-url",
        "vertex/pinned-headers",
      ].map((id) =>
        routed(id, "anthropic-messages", nativeUrl, {
          catalogProviderId: "vertex",
          upstreamModel: "chat",
        }),
      ),
      ...["gemini-4", "gemini-4-argon"].map((upstreamModel) =>
        routed(
          "google/" + upstreamModel,
          "google-generative-ai",
          baseUrl + "/native/google-gemini/v1beta",
          { catalogProviderId: "google-gemini", upstreamModel },
        ),
      ),
      routed("aws-bedrock/amazon.nova-lite-v1:0", "bedrock-converse-stream", bedrockUrl, {
        catalogProviderId: "aws-bedrock",
        manifestEndpoint: "nova_stream",
        upstreamModel: "amazon.nova-lite-v1:0",
      }),
      // The owner still describes the route's metadata. This opaque endpoint cannot go to disk.
      routed("private", "anthropic-messages", privateUrl, { catalogProviderId: "vertex" }),
    ],
  });
  discoverProviders.mockResolvedValue([
    {
      id: "clawrouter",
      pluginId: "clawrouter",
      label: "ClawRouter",
      auth: [],
      catalog: { order: "simple", run: async () => ({ provider }) },
    } satisfies ProviderPlugin,
  ]);
  const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "clawrouter",
        providers: ["clawrouter"],
        rootDir: path.resolve("extensions/clawrouter"),
      },
    ],
  });
  const configuredProvider = providerEntry("https://router.example", {
    api: "openai-responses",
    models: [
      modelDefinition("openai/chat", {
        // The row inherits its API and carries request params authored for this installation.
        baseUrl,
        params: {
          clawrouterRoute: {
            ...route,
            upstreamModel: "fixture-secret",
            permittedServiceTiers: ["priority"],
          },
        },
      }),
      modelDefinition("vertex/opaque-catalog-id", { name: "My Vertex model" }),
      modelDefinition("vertex/pinned-api", { api: "openai-responses" }),
      modelDefinition("vertex/pinned-url", { baseUrl: "https://authored.example/v1" }),
      modelDefinition("vertex/pinned-headers", { headers: { "X-Authored": "fixture-secret" } }),
    ],
  });
  await ensureModels(configForProviders({ clawrouter: configuredProvider }), agentDir, {
    env: state.env,
    pluginMetadataSnapshot,
    providerDiscoveryProviderIds: ["clawrouter"],
  });
  const contents = loadPersistedPluginModelCatalogsReadOnly(agentDir)[0]?.contents;
  assert(contents);
  expect(contents).not.toContain("fixture-secret");
  const saved: ModelProviderConfig = JSON.parse(contents).providers.clawrouter;
  expect(saved.models).toMatchObject([
    { id: "openai/chat", params: { clawrouterRoute: route } },
    {
      id: "vertex/opaque-catalog-id",
      name: "My Vertex model",
      params: {
        clawrouterRoute: { api: "anthropic-messages", baseUrl: nativeUrl, upstreamModel: "chat" },
      },
    },
    { id: "vertex/pinned-api", api: "openai-responses" },
    { id: "vertex/pinned-url" },
    { id: "vertex/pinned-headers" },
    { id: "google/gemini-4-argon", params: { clawrouterRoute: { upstreamModel: "gemini-4" } } },
    { id: "aws-bedrock/amazon.nova-lite-v1:0", baseUrl: bedrockUrl },
  ]);
  const vertex = saved.models.find((model) => model.id === "vertex/opaque-catalog-id");
  expect([vertex?.api, vertex?.baseUrl]).toEqual([undefined, undefined]);
  expect(
    saved.models
      .filter((model) => model.id.startsWith("vertex/pinned-"))
      .map((model) => model.params),
  ).toEqual([undefined, undefined, undefined]);
});

it("keeps ordinary inventory when an optional route policy fails to load", () => {
  const model = modelDefinition("ordinary", { params: { private: "fixture-secret" } });
  const provider = { ...native, models: [model] };
  const policy = vi
    .spyOn(policyArtifacts, "resolveProviderPolicySurfaceForOwner")
    .mockImplementation(() => {
      throw new Error("broken fixture policy");
    });
  try {
    const inventory = projectPluginModelCatalogProvider({
      provider,
      id: "fixture",
      manifest: metadata.manifestRegistry.plugins[0],
      listedModels: provider.models,
      mergedModels: provider.models,
    });
    expect(inventory?.models.map(({ id, params }) => ({ id, params }))).toEqual([
      { id: "ordinary", params: undefined },
    ]);
  } finally {
    policy.mockRestore();
  }
});

const customProvider = providerEntry("https://proxy.example/v1");
function discoveryParams(providers = ["fixture"], selected = providers) {
  return {
    ...context(),
    agentDir,
    pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [
        {
          ...catalogOwner,
          providers,
          providerEndpoints: [{ endpointClass: "openai-public", hosts: ["native.example"] }],
        },
      ],
    }),
    providerDiscoveryProviderIds: selected,
    providerDiscoveryEntriesOnly: true,
  };
}

it("does not recover a generated native endpoint over an authored custom provider", async () => {
  await seedCatalogs({ [catalogOwner.id]: generatedCatalog({ fixture: native }) });
  const authored = { id: "manual-model", name: "Authored model", contextWindow: 16384 };
  const explicit = {
    ...native,
    ...customProvider,
    models: [{ ...native.models[0]!, ...authored }],
  };
  discoverProviders.mockResolvedValue([discovery()]);
  const config = configForProviders({ fixture: explicit });
  const params = discoveryParams();
  const planned = await planSource(config, agentDir, params);
  const registry = ModelRegistry.fromCapturedSources(AuthStorage.inMemory(), rootPath, {
    ...planned,
    config,
    pluginMetadataSnapshot: params.pluginMetadataSnapshot,
  });
  expect(registry.find("fixture", "manual-model")).toMatchObject({
    ...authored,
    baseUrl: customProvider.baseUrl,
  });
  expect(registry.find("fixture", "native-model")).toBeUndefined();
});

it("preserves a selected native alias when its sibling has a custom endpoint", async () => {
  const provider = { ...discovery(), aliases: ["alternate"] };
  discoverProviders.mockResolvedValue([provider]);
  const params = {
    config: configForProviders({
      fixture: customProvider,
      alternate: providerEntry(native.baseUrl!),
    }),
    ...discoveryParams(["fixture", "alternate"], ["alternate"]),
  };
  const preparedStaticProviderCatalog = await prepareImplicitProviderStaticCatalog(params);
  expect(preparedStaticProviderCatalog.entries).toEqual([
    { provider, providerConfigs: { alternate: native } },
  ]);
  const discovered = await resolveImplicitProviders({
    ...params,
    preparedStaticProviderCatalog,
    explicitProviders: {
      alternate: { ...native, models: [{ ...native.models[0]!, name: "Authored model" }] },
    },
  });
  expect(discovered?.alternate?.models.map(({ id }) => id)).toEqual(["native-model"]);
  expect(discovered?.alternate?.models[0]?.name).toBe("Authored model");
  expect(discovered?.fixture).toBeUndefined();
  const next = await resolveImplicitProviders({ ...params, preparedStaticProviderCatalog });
  expect(next?.alternate).toMatchObject({
    baseUrl: native.baseUrl,
    models: [{ name: "native-model" }],
  });
  expect(preparedStaticProviderCatalog.entries[0]?.providerConfigs.alternate?.models[0]?.name).toBe(
    "native-model",
  );
  expect(native.models[0]?.name).toBe("native-model");
});

it("keeps auth handles but records excluded prepared catalogs as empty", async () => {
  const run = vi.fn(async () => ({ provider: native }));
  const provider = { ...discovery(), staticCatalog: { run } };
  discoverProviders.mockResolvedValue([provider]);
  const prepared = await prepareImplicitProviderStaticCatalog({
    ...discoveryParams(),
    config: configForProviders({ fixture: customProvider }),
  });
  expect(prepared.providers).toEqual([provider]);
  expect(prepared.entries).toEqual([{ provider, providerConfigs: {} }]);
  expect(run).not.toHaveBeenCalled();
});

it("preserves an eligible shared-hook output without aliases", async () => {
  const provider = {
    ...discovery(),
    staticCatalog: {
      order: "simple" as const,
      run: async () => ({ providers: { fixture: native, alternate: native } }),
    },
  };
  discoverProviders.mockResolvedValue([provider]);
  const params = {
    ...discoveryParams(["fixture", "alternate"]),
    providerDiscoveryProviderIds: undefined,
    config: configForProviders({ fixture: customProvider }),
  };
  const preparedStaticProviderCatalog = await prepareImplicitProviderStaticCatalog(params);
  const discovered = await resolveImplicitProviders({ ...params, preparedStaticProviderCatalog });
  expect(discovered?.alternate?.models.map(({ id }) => id)).toEqual(["native-model"]);
  expect(discovered?.fixture).toBeUndefined();
});

it("keeps a recovered CLI backend catalog with its plugin when discovery skips it", async () => {
  // claude-cli/<model> rows are published by the plugin that registers the CLI backend.
  metadata = createPluginMetadataSnapshotFixture({
    plugins: [{ ...catalogOwner, cliBackends: ["fixture-cli"] }],
  });
  await seedCatalogs({ [catalogOwner.id]: generatedCatalog({ "fixture-cli": native }) });

  // An authored provider keeps the plan from skipping, so the recovered entry must be placed.
  const planned = await planSource(configured, agentDir, context());

  assert(planned.modelsJsonContents, "The plan must write a root catalog");
  expect(Object.keys(JSON.parse(planned.modelsJsonContents).providers)).toEqual(["configured"]);
  const generated = generatedOwner(planned);
  expect(Object.keys(JSON.parse(generated.contents).providers)).toContain("fixture-cli");
});
