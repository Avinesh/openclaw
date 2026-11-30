import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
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
  makeCatalogAgentFacts,
  catalogInput,
  createCatalogFixture,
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

async function startFreshCatalog(input: ReturnType<typeof catalogInput>) {
  const retirement = new AbortController();
  retireAfterTest(() => retirement.abort());
  const build = (
    await startCatalogBuild(input, retirement, { provenance: "standalone" }).pending
  )[0]!;
  retireAfterTest(retainPreparedPluginGeneration(build.pluginGeneration));
  return { snapshot: build.snapshot, retire: () => retirement.abort() };
}

it("discovers an inline-key sibling on cold full acquisition without claiming static-only rows", async () => {
  const fixture = await createCatalogFixture(makeTempDir, 0, { [EXTERNAL_AUTH_PATH_ENV]: "" });
  // No legacy catalog-only credential to recover: any saved rows would come from this listing.
  await replacePersistedPluginModelCatalogs({
    agentDir: fixture.agentDir,
    env: fixture.env,
    pluginCatalogWrites: {},
  });
  const staticProvider = "static-only";
  const route = {
    api: "openai-completions" as const,
    baseUrl: "https://worker-catalog.invalid/v1",
  };
  const input = catalogInput(fixture, {
    config: {
      ...fixture.config,
      agents: { defaults: { model: "default-provider/selected" } },
      models: {
        providers: {
          [PROVIDER_ID]: { ...route, apiKey: "inline-key-not-real", models: [model("authored")] },
          [staticProvider]: { ...route, models: [model("declared")] },
        },
      },
    },
  });
  const owner: Pick<PreparedModelRuntimeOwner, "provenance" | "catalogInventory"> = {
    provenance: "standalone",
  };
  const retirement = new AbortController();
  retireAfterTest(() => retirement.abort());
  const build = (await startCatalogBuild(input, retirement, owner).pending)[0]!;
  retireAfterTest(retainPreparedPluginGeneration(build.pluginGeneration));
  const catalog = await loadCompletedFullCatalog(build.snapshot);
  const ids = (provider: string) =>
    catalog.entries.filter((row) => row.provider === provider).map((row) => row.id);
  expect(ids(staticProvider)).toContain("declared");
  expect.soft(ids(PROVIDER_ID)).toContain("plugin-generation-v1");
  const searched = owner.catalogInventory!.providers;
  expect(searched.has("default-provider")).toBe(true); // Searched, but returned no rows.
  expect(searched.has(staticProvider)).toBe(false);
  retirement.abort();
  // This hook looked up unrelated credentials, not the inline key for the rows it returned.
  const restarted = await startFreshCatalog(input);
  expect(restarted.snapshot.modelCatalog.entries).not.toContainEqual(
    expect.objectContaining({ provider: PROVIDER_ID, id: "plugin-generation-v1" }),
  );
});

it.each([
  ["left", "right"],
  ["right", "left"],
])(
  "restores both listings after scoped refreshes in %s, %s order only for matching credentials",
  async (first, second) => {
    const root = makeTempDir("openclaw-sibling-catalog-");
    const pluginDir = path.join(root, "plugin");
    const agentDir = path.join(root, "state", "agents", "main", "agent");
    const workspaceDir = path.join(root, "workspace");
    for (const dir of [pluginDir, agentDir, workspaceDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const providerIds = ["left", "right"];
    const calls = path.join(root, "listings.txt");
    const keys = ["fixture-account-a-not-real", "fixture-account-b-not-real"] as const;
    const pluginId = "catalog-siblings";
    const configuredEndpoint = "https://catalog.invalid/team/api/v1?tenant=opaque-path-token";
    writeFixtureFiles(pluginDir, {
      "openclaw.plugin.json": {
        id: pluginId,
        providers: providerIds,
        configSchema: { type: "object", properties: {} },
      },
      "index.cjs": `module.exports = { id: ${JSON.stringify(pluginId)}, register(api) {
      for (const id of ${JSON.stringify(providerIds)}) api.registerProvider({
        id, label: id, auth: [], catalog: { run(ctx) {
          const key = ctx.resolveProviderApiKey(id).discoveryApiKey;
          const account = ${JSON.stringify(keys)}.indexOf(key);
          if (account < 0) throw Error("Unknown fixture credential");
          require("node:fs").appendFileSync(${JSON.stringify(calls)}, id + "\\n");
          return { provider: { baseUrl: ${JSON.stringify(configuredEndpoint)}, api: "openai-completions",
            models: [{ id: "learned-" + account, name: "Account model" }] } };
        } },
      });
    } };`,
    });
    const config = {
      agents: { defaults: { model: "left/authored" } },
      models: {
        providers: Object.fromEntries(
          providerIds.map((id) => [
            id,
            {
              baseUrl: configuredEndpoint,
              api: "openai-completions" as const,
              apiKey: {
                source: "env" as const,
                provider: "default",
                id: `CATALOG_${id.toUpperCase()}_KEY`,
              },
              models: [model("authored")],
            },
          ]),
        ),
      },
      plugins: { allow: [pluginId], load: { paths: [path.join(pluginDir, "index.cjs")] } },
    };
    const start = async (leftKey: string) => {
      const env = {
        ...process.env,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        CATALOG_LEFT_KEY: leftKey,
        CATALOG_RIGHT_KEY: keys[0],
      };
      return {
        ...(await startFreshCatalog(catalogInput({ agentDir, workspaceDir, config, env }))),
        env,
      };
    };
    const rows = (catalog: ModelCatalogSnapshot, provider: string) =>
      catalog.entries
        .filter((row) => row.provider === provider)
        .map(({ id }) => id)
        .toSorted();
    const original = await start(keys[0]);
    for (const id of [first, second]) {
      const refresh = await original.snapshot.loadFullModelCatalog!({
        providerIds: [id],
        refresh: true,
        wait: true,
      });
      expect(rows(refresh, id)).toEqual(["authored", "learned-0"]);
    }
    original.retire();
    const requestsBeforeRestart = fs.readFileSync(calls, "utf8");
    const same = await start(keys[0]);
    for (const provider of providerIds) {
      expect.soft(rows(same.snapshot.modelCatalog, provider)).toEqual(["authored", "learned-0"]);
      expect(
        same.snapshot.modelCatalog.entries.find(
          (row) => row.provider === provider && row.id === "learned-0",
        )?.baseUrl,
      ).toBe(configuredEndpoint);
    }
    same.retire();
    const rotated = await start(keys[1]);
    expect.soft(rows(rotated.snapshot.modelCatalog, "left")).toEqual(["authored"]);
    expect.soft(rows(rotated.snapshot.modelCatalog, "right")).toEqual(["authored", "learned-0"]);
    expect(fs.readFileSync(calls, "utf8")).toBe(requestsBeforeRestart);
    const refreshed = await rotated.snapshot.loadFullModelCatalog!({
      providerIds: ["left"],
      refresh: true,
      wait: true,
    });
    expect(rows(refreshed, "left")).toEqual(["authored", "learned-1"]);
    const [saved] = await loadPersistedPluginModelCatalogs(agentDir, [pluginId], rotated.env);
    expect(saved!.contents).toContain("learned-1");
    expect(saved!.contents).not.toContain("opaque-path-token");
    for (const key of keys) {
      expect(saved!.contents).not.toContain(key);
    }
  },
);

async function createAccountListingFixture(
  resolver: "resolveProviderApiKey" | "resolveProviderAuth",
  modelsByBearer: Record<string, string>,
) {
  const root = makeTempDir("openclaw-catalog-account-");
  const stateDir = path.join(root, "state");
  const agentDir = path.join(stateDir, "agents", "main", "agent");
  const workspaceDir = path.join(root, "workspace");
  const pluginDir = path.join(root, "plugin");
  const calls = path.join(root, "requests");
  for (const dir of [pluginDir, agentDir, workspaceDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  writeFixtureFiles(pluginDir, {
    "openclaw.plugin.json": {
      id: PROVIDER_ID,
      providers: [PROVIDER_ID],
      modelCatalog: { discovery: { [PROVIDER_ID]: "refreshable" } },
      configSchema: { type: "object", properties: {} },
    },
    "index.cjs": `const id = ${JSON.stringify(PROVIDER_ID)};
    module.exports = { id, register(api) { api.registerProvider({ id, label: id, auth: [],
      catalog: { run(ctx) {
        const { discoveryApiKey } = ctx.${resolver}(id);
        const model = ${JSON.stringify(modelsByBearer)}[discoveryApiKey];
        require("node:fs").appendFileSync(${JSON.stringify(calls)}, (model || "rejected") + "\\n");
        if (!model) return { providers: {}, outcomes: [{ provider: id, status: "auth-rejected" }] };
        return { provider: { api: "openai-completions", baseUrl: "https://fixture.invalid/v1",
          models: [{ id: model, name: model }] } };
      } },
    }); } };`,
  });
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  };
  await prepareSharedAuthStoreOwnership(env);
  const input = catalogInput({
    agentDir,
    env,
    workspaceDir,
    config: {
      agents: { defaults: { model: `${PROVIDER_ID}/default` } },
      plugins: { allow: [PROVIDER_ID], load: { paths: [path.join(pluginDir, "index.cjs")] } },
    },
  });
  return {
    agentDir,
    env,
    start: () => startFreshCatalog(input),
    save: (store: ReturnType<typeof authStore>) =>
      withEnv(env, () => saveAuthProfileStore(store, agentDir)),
    requests: () => fs.readFileSync(calls, "utf8").trim().split("\n"),
  };
}

it.each(["resolveProviderAuth", "resolveProviderApiKey"] as const)(
  "restores only the selected account's listing with two profiles (%s)",
  async (resolver) => {
    const a = `${PROVIDER_ID}:a`;
    const b = `${PROVIDER_ID}:b`;
    const keyA = apiKey(PROVIDER_ID, "fixture-key-a-not-real");
    const keyB = apiKey(PROVIDER_ID, "fixture-key-b-not-real");
    const fixture = await createAccountListingFixture(resolver, {
      [keyA.key]: "account-a",
      [keyB.key]: "account-b",
    });
    const saveOrder = (...ids: string[]) =>
      fixture.save(authStore({ [a]: keyA, [b]: keyB }, { order: { [PROVIDER_ID]: ids } }));
    const ids = (catalog: ModelCatalogSnapshot) =>
      catalog.entries.filter((row) => row.provider === PROVIDER_ID).map((row) => row.id);
    saveOrder(a, b);
    const first = await fixture.start();
    expect(ids(await first.snapshot.loadFullModelCatalog!({ refresh: true }))).toContain(
      "account-a",
    );
    first.retire();
    const requests = fixture.requests();
    const same = await fixture.start();
    expect.soft(ids(same.snapshot.modelCatalog)).toContain("account-a");
    same.retire();
    saveOrder(b, a);
    const changed = await fixture.start();
    expect(ids(changed.snapshot.modelCatalog)).not.toContain("account-a");
    expect(fixture.requests()).toEqual(requests); // Neither restart listed models again.
    expect(ids(await changed.snapshot.loadFullModelCatalog!({ refresh: true }))).toContain(
      "account-b",
    );
  },
);

it("keeps a discovered model after a restart whose sign-in has ended", async () => {
  const profileId = `${PROVIDER_ID}:me@example.test`;
  const credential = oauth(PROVIDER_ID, Date.now() + 3_600_000);
  const fixture = await createAccountListingFixture("resolveProviderAuth", {
    [credential.access]: "Learned",
  });
  fixture.save(authStore({ [profileId]: credential }));
  const learned = (catalog: ModelCatalogSnapshot) =>
    catalog.entries.some(({ provider, id }) => provider === PROVIDER_ID && id === "Learned");
  const first = await fixture.start();
  expect(learned(await first.snapshot.loadFullModelCatalog!({ refresh: true }))).toBe(true);
  const [saved] = await loadPersistedPluginModelCatalogs(
    fixture.agentDir,
    [PROVIDER_ID],
    fixture.env,
  );
  expect(saved!.contents).toContain("Learned");
  first.retire();

  // The same generation that actually listed the model was fenced, not another sign-in.
  fixture.save(
    authStore({
      [profileId]: createFailedOAuthRefreshFence(
        createOAuthRefreshFence({ profileId, credential }),
      ),
    }),
  );
  const restarted = await fixture.start();
  const failed = await restarted.snapshot.loadFullModelCatalog!({ refresh: true });
  expect(failed.providerOutcomes).toContainEqual({
    provider: PROVIDER_ID,
    status: "auth-rejected",
  });
  expect(learned(failed)).toBe(true);
});

it("loads restored generated JSONC on the first writable catalog request", async () => {
  const fixture = await createCatalogFixture(
    makeTempDir,
    0,
    { [EXTERNAL_AUTH_PATH_ENV]: "" },
    { catalogControl: true },
  );
  const stateDir = makeTempDir("openclaw-restored-catalog-");
  const agentDir = path.join(stateDir, "agents", "main", "agent");
  const env = { ...fixture.env, OPENCLAW_STATE_DIR: stateDir };
  const emptyProvider = `${PROVIDER_ID}-alias`;
  const route = {
    baseUrl: "https://worker-catalog.invalid/v1",
    api: "openai-completions" as const,
    models: [],
  };
  const config = {
    ...fixture.config,
    models: {
      providers: {
        [PROVIDER_ID]: { ...route, apiKey: "restored-fixture-key" },
        [emptyProvider]: { ...route, apiKey: "restored-alias-fixture-key" },
      },
    },
  };
  const input = catalogInput({ ...fixture, agentDir, env, config });
  const agentFacts = makeCatalogAgentFacts(input);
  const pluginMetadataSnapshot = loadPluginMetadataSnapshot({
    config,
    workspaceDir: input.workspaceDir,
    env,
  });
  const binding = (provider: string) =>
    getPluginModelCatalogBinding({
      provider,
      pluginId: PLUGIN_ID,
      metadata: pluginMetadataSnapshot,
      config,
      env,
      authStore: agentFacts.authStore,
      credentials: agentFacts.credentials,
    });
  fs.writeFileSync(path.join(fixture.root, "catalog-control.txt"), "configured");
  const listingFingerprints = {
    [PROVIDER_ID]: binding(PROVIDER_ID),
    [emptyProvider]: binding(emptyProvider),
  };
  expect(Object.values(listingFingerprints)).not.toContain(undefined);
  const contents = `{
    // Imported generated catalogs may use comments and trailing commas.
    "generatedBy": "${PLUGIN_MODEL_CATALOG_GENERATED_BY}",
    "listingFingerprints": ${JSON.stringify(listingFingerprints)},
    "providers": {
      "${PROVIDER_ID}": {
        "baseUrl": "https://worker-catalog.invalid/v1", "api": "openai-completions",
        "models": [{ "id": "restored-only", "name": "Restored model" }],
      },
      "${emptyProvider}": {
        "baseUrl": "https://worker-catalog.invalid/v1", "api": "openai-completions", "models": []
      },
    },
  }`;
  await replacePersistedPluginModelCatalogs({
    agentDir: fixture.agentDir,
    env: fixture.env,
    pluginCatalogWrites: { [encodePluginModelCatalogRelativePath(PLUGIN_ID)]: contents },
  });
  fs.mkdirSync(agentDir, { recursive: true });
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
  expect(modelCatalog.entries).toContainEqual(
    expect.objectContaining({ provider: PROVIDER_ID, id: "restored-only" }),
  );
  expect(runtimeModels.has(emptyProvider)).toBe(false); // No new listing was published.
  // Empty discovery keeps the imported bytes through the writable host's save.
  await expect(loadPersistedPluginModelCatalogs(agentDir, [PLUGIN_ID], env)).resolves.toEqual([
    { pluginId: PLUGIN_ID, contents },
  ]);
});
