import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { ModelProviderConfig } from "../config/types.models.js";
import { createVerifiedSqliteSnapshot } from "../infra/sqlite-snapshot.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { withEnv } from "../test-utils/env.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "./auth-profiles/oauth-refresh-marker.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import { saveAuthProfileStore } from "./auth-profiles/store-runtime.js";
import { apiKey, authStore, model, oauth } from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { getPluginModelCatalogBinding } from "./plugin-model-catalog-binding.js";
import { loadPersistedPluginModelCatalogs } from "./plugin-model-catalog-execution.js";
import {
  encodePluginModelCatalogRelativePath,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
} from "./plugin-model-catalog.js";
import { createPreparedModelCatalogWorker } from "./prepared-model-catalog-worker.js";
import {
  EXTERNAL_AUTH_PATH_ENV,
  PROVIDER_ID,
  PLUGIN_ID,
  catalogEntry,
  makeCatalogAgentFacts,
  catalogInput,
  createCatalogFixture,
  createCatalogWorkerLayout,
  startCatalogBuild,
  writeFixtureFiles,
} from "./prepared-model-catalog-worker.test-support.js";
import { retainPreparedPluginGeneration } from "./prepared-model-runtime.plugin-lifetime.js";
import type { PreparedModelRuntimeOwner } from "./prepared-model-runtime.types.js";
import {
  loadCompletedFullCatalog,
  usePreparedCatalogWorkerFixtures,
} from "./test-helpers/prepared-model-catalog-worker-fixture.js";

const { makeTempDir, readCatalogWorkers, retireAfterTest } = usePreparedCatalogWorkerFixtures();

const workerRoute = {
  api: "openai-completions" as const,
  baseUrl: "https://worker-catalog.invalid/v1",
};

function rows(catalog: ModelCatalogSnapshot, provider = PROVIDER_ID) {
  return catalog.entries
    .filter((row) => row.provider === provider)
    .map((row) => row.id)
    .toSorted();
}

async function startFreshCatalog(input: ReturnType<typeof catalogInput>) {
  const owner: Pick<PreparedModelRuntimeOwner, "provenance" | "catalogInventory"> = {
    provenance: "standalone",
  };
  const retirement = new AbortController();
  const retire = () => retirement.abort();
  retireAfterTest(retire);
  const build = (await startCatalogBuild(input, retirement, owner).pending)[0]!;
  retireAfterTest(retainPreparedPluginGeneration(build.pluginGeneration));
  const snapshot = build.snapshot;
  return {
    owner,
    snapshot,
    retire,
    refresh: (provider?: string) =>
      snapshot.loadFullModelCatalog!(
        provider ? { refresh: true, wait: true, providerIds: [provider] } : { refresh: true },
      ),
  };
}

it("discovers an inline-key sibling on cold full acquisition without claiming static-only rows", async () => {
  const fixture = await createCatalogFixture(makeTempDir, 0, { [EXTERNAL_AUTH_PATH_ENV]: "" });
  // No legacy catalog-only credential to recover: any saved rows would come from this listing.
  await replacePersistedPluginModelCatalogs({ ...fixture, pluginCatalogWrites: {} });
  const input = catalogInput(fixture, {
    config: {
      ...fixture.config,
      agents: { defaults: { model: "default-provider/selected" } },
      models: {
        providers: {
          [PROVIDER_ID]: {
            ...workerRoute,
            apiKey: "inline-key-not-real",
            models: [model("authored")],
          },
          "static-only": { ...workerRoute, models: [model("declared")] },
        },
      },
    },
  });
  const first = await startFreshCatalog(input);
  const catalog = await loadCompletedFullCatalog(first.snapshot);
  expect(rows(catalog, "static-only")).toContain("declared");
  expect.soft(rows(catalog)).toContain("plugin-generation-v1");
  const searched = first.owner.catalogInventory!.providers;
  expect(searched.has("default-provider")).toBe(true); // Searched, but returned no rows.
  expect(searched.has("static-only")).toBe(false);
  first.retire();
  // This hook looked up unrelated credentials, not the inline key for the rows it returned.
  const restarted = await startFreshCatalog(input);
  expect(rows(restarted.snapshot.modelCatalog)).not.toContain("plugin-generation-v1");
});

type Resolver = "resolveProviderApiKey" | "resolveProviderAuth";
const privateEndpoint = "https://catalog.invalid/team/api/v1?tenant=opaque-path-token";
const keys = ["fixture-account-a-not-real", "fixture-account-b-not-real"] as const;
const accounts = { [keys[0]]: "learned-a", [keys[1]]: "learned-b" };

async function createListingFixture(
  resolver: Resolver,
  modelsByBearer: Record<string, string>,
  routes?: Record<string, ModelProviderConfig>,
) {
  const { root, stateDir, agentDir, workspaceDir } = createCatalogWorkerLayout(makeTempDir);
  const pluginDir = path.join(root, "plugin");
  fs.mkdirSync(pluginDir);
  const calls = path.join(root, "requests");
  const pluginId = routes ? "catalog-siblings" : PLUGIN_ID;
  const providers = routes ? Object.keys(routes) : [PROVIDER_ID];
  const baseUrl = routes ? privateEndpoint : workerRoute.baseUrl;
  writeFixtureFiles(pluginDir, {
    "openclaw.plugin.json": {
      id: pluginId,
      providers,
      configSchema: { type: "object", properties: {} },
      modelCatalog: routes ? undefined : { discovery: { [PROVIDER_ID]: "refreshable" } },
    },
    "index.cjs": `module.exports = { id: ${JSON.stringify(pluginId)}, register(api) {
      for (const id of ${JSON.stringify(providers)}) api.registerProvider({ id, label: id, auth: [],
        catalog: { run(ctx) {
          const key = ctx.${resolver}(id).discoveryApiKey;
          const model = ${JSON.stringify(modelsByBearer)}[key];
          require("node:fs").appendFileSync(${JSON.stringify(calls)}, id + ":" + (model || "rejected") + "\\n");
          if (!model) return { providers: {}, outcomes: [{ provider: id, status: "auth-rejected" }] };
          return { provider: { api: "openai-completions", baseUrl: ${JSON.stringify(baseUrl)}, models: [{ id: model, name: model }] } };
        } },
      });
    } };`,
  });
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  };
  await prepareSharedAuthStoreOwnership(env);
  const config = {
    models: routes && { providers: routes },
    agents: { defaults: { model: routes ? "left/authored" : `${PROVIDER_ID}/default` } },
    plugins: { allow: [pluginId], load: { paths: [path.join(pluginDir, "index.cjs")] } },
  };
  return {
    start: (overrides?: NodeJS.ProcessEnv) =>
      startFreshCatalog(
        catalogInput({ agentDir, workspaceDir, config, env: { ...env, ...overrides } }),
      ),
    save: (store: ReturnType<typeof authStore>) =>
      withEnv(env, () => saveAuthProfileStore(store, agentDir)),
    requests: () => fs.readFileSync(calls, "utf8"),
    saved: async () =>
      (await loadPersistedPluginModelCatalogs(agentDir, [pluginId], env))[0]!.contents,
  };
}

it.each([
  ["left", "right"],
  ["right", "left"],
])(
  "restores both listings after scoped refreshes in %s, %s order only for matching credentials",
  async (first, second) => {
    const route = (id: string) => ({
      api: "openai-completions" as const,
      baseUrl: privateEndpoint,
      apiKey: { source: "env" as const, provider: "default", id },
      models: [model("authored")],
    });
    const order = [first, second];
    const fixture = await createListingFixture("resolveProviderApiKey", accounts, {
      left: route("CATALOG_LEFT_KEY"),
      right: route("CATALOG_RIGHT_KEY"),
    });
    const start = (leftKey: string) =>
      fixture.start({ CATALOG_LEFT_KEY: leftKey, CATALOG_RIGHT_KEY: keys[0] });
    const original = await start(keys[0]);
    const listed = ["authored", "learned-a"];
    for (const provider of order) {
      expect(rows(await original.refresh(provider), provider)).toEqual(listed);
    }
    original.retire();
    const requests = fixture.requests();
    const same = await start(keys[0]);
    for (const provider of order) {
      expect.soft(rows(same.snapshot.modelCatalog, provider)).toEqual(listed);
      expect(same.snapshot.modelCatalog.entries).toContainEqual(
        catalogEntry("learned-a", { provider, baseUrl: privateEndpoint }),
      );
    }
    same.retire();
    const rotated = await start(keys[1]);
    expect.soft(rows(rotated.snapshot.modelCatalog, "left")).toEqual(["authored"]);
    expect.soft(rows(rotated.snapshot.modelCatalog, "right")).toEqual(listed);
    expect(fixture.requests()).toBe(requests);
    expect(rows(await rotated.refresh("left"), "left")).toEqual(["authored", "learned-b"]);
    const saved = await fixture.saved();
    expect(saved).toContain("learned-b");
    for (const secret of [...keys, "opaque-path-token"]) {
      expect(saved).not.toContain(secret);
    }
  },
);

it.each(["resolveProviderAuth", "resolveProviderApiKey"] as const)(
  "restores only the selected account's listing with two profiles (%s)",
  async (resolver) => {
    const fixture = await createListingFixture(resolver, accounts);
    const a = `${PROVIDER_ID}:a`;
    const b = `${PROVIDER_ID}:b`;
    const profiles = { [a]: apiKey(PROVIDER_ID, keys[0]), [b]: apiKey(PROVIDER_ID, keys[1]) };
    const select = (...ids: string[]) =>
      fixture.save(authStore(profiles, { order: { [PROVIDER_ID]: ids } }));
    select(a, b);
    const first = await fixture.start();
    expect(rows(await first.refresh())).toContain("learned-a");
    first.retire();
    const requests = fixture.requests();
    const same = await fixture.start();
    expect.soft(rows(same.snapshot.modelCatalog)).toContain("learned-a");
    same.retire();
    select(b, a);
    const changed = await fixture.start();
    expect(rows(changed.snapshot.modelCatalog)).not.toContain("learned-a");
    expect(fixture.requests()).toBe(requests); // Neither restart listed models again.
    expect(rows(await changed.refresh())).toContain("learned-b");
  },
);

it("keeps a discovered model after a restart whose sign-in has ended", async () => {
  const profileId = `${PROVIDER_ID}:me@example.test`;
  const credential = oauth(PROVIDER_ID, Date.now() + 3_600_000);
  const fixture = await createListingFixture("resolveProviderAuth", {
    [credential.access]: "Learned",
  });
  fixture.save(authStore({ [profileId]: credential }));
  const first = await fixture.start();
  expect(rows(await first.refresh())).toContain("Learned");
  expect(await fixture.saved()).toContain("Learned");
  first.retire();
  // Fence the generation that actually listed the model, not another sign-in.
  const fence = createFailedOAuthRefreshFence(createOAuthRefreshFence({ profileId, credential }));
  fixture.save(authStore({ [profileId]: fence }));
  const restarted = await fixture.start();
  const failed = await restarted.refresh();
  expect(failed.providerOutcomes).toContainEqual({
    provider: PROVIDER_ID,
    status: "auth-rejected",
  });
  expect(rows(failed)).toContain("Learned");
});

it("loads restored generated JSONC on the first writable catalog request", async () => {
  const fixture = await createCatalogFixture(
    makeTempDir,
    0,
    { [EXTERNAL_AUTH_PATH_ENV]: "" },
    { catalogControl: true },
  );
  const { stateDir, agentDir } = createCatalogWorkerLayout(makeTempDir);
  const env = { ...fixture.env, OPENCLAW_STATE_DIR: stateDir };
  const emptyProvider = `${PROVIDER_ID}-alias`;
  const route = { ...workerRoute, models: [] };
  const providers = {
    [PROVIDER_ID]: { ...route, apiKey: "restored-fixture-key" },
    [emptyProvider]: { ...route, apiKey: "restored-alias-fixture-key" },
  };
  const config = { ...fixture.config, models: { providers } };
  const input = catalogInput({ ...fixture, agentDir, env, config });
  const agentFacts = makeCatalogAgentFacts(input);
  const pluginMetadataSnapshot = loadPluginMetadataSnapshot(input);
  const binding = (provider: string) =>
    getPluginModelCatalogBinding({
      ...agentFacts,
      provider,
      pluginId: PLUGIN_ID,
      metadata: pluginMetadataSnapshot,
      config,
    });
  fs.writeFileSync(path.join(fixture.root, "catalog-control.txt"), "configured");
  const listingFingerprints = {
    [PROVIDER_ID]: binding(PROVIDER_ID),
    [emptyProvider]: binding(emptyProvider),
  };
  expect(Object.values(listingFingerprints)).not.toContain(undefined);
  const restored = { ...route, models: [{ id: "restored-only", name: "Restored model" }] };
  const contents = `{
    // Imported generated catalogs may use comments and trailing commas.
    "generatedBy": "${PLUGIN_MODEL_CATALOG_GENERATED_BY}",
    "listingFingerprints": ${JSON.stringify(listingFingerprints)},
    "providers": {
      "${PROVIDER_ID}": ${JSON.stringify(restored)},
      "${emptyProvider}": ${JSON.stringify(route)},
    },
  }`;
  await replacePersistedPluginModelCatalogs({
    ...fixture,
    pluginCatalogWrites: { [encodePluginModelCatalogRelativePath(PLUGIN_ID)]: contents },
  });
  const database = "openclaw-agent.sqlite";
  await createVerifiedSqliteSnapshot({
    sourcePath: path.join(fixture.agentDir, database),
    targetPath: path.join(agentDir, database),
  });
  const retirement = new AbortController();
  retireAfterTest(() => retirement.abort());
  const worker = createPreparedModelCatalogWorker({
    agentFacts,
    pluginMetadataSnapshot,
    isCurrent: () => !retirement.signal.aborted,
    retirementSignal: retirement.signal,
  });
  const { modelCatalog, runtimeModels } = await worker.loadCatalog();
  expect(readCatalogWorkers()).toHaveLength(1);
  expect(modelCatalog.entries).toContainEqual(catalogEntry("restored-only"));
  expect(runtimeModels.has(emptyProvider)).toBe(false); // No new listing was published.
  // Empty discovery keeps the imported bytes through the writable host's save.
  await expect(loadPersistedPluginModelCatalogs(agentDir, [PLUGIN_ID], env)).resolves.toEqual([
    { pluginId: PLUGIN_ID, contents },
  ]);
});
