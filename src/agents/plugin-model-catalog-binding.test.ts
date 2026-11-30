import { expect, it } from "vitest";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "./auth-profiles/credential-fixtures.test-support.js";
import { getPluginModelCatalogBinding } from "./plugin-model-catalog-binding.js";
import { PLUGIN_MODEL_CATALOG_GENERATED_BY } from "./plugin-model-catalog.js";
import { readGeneratedPluginModelCatalogProviders } from "./sessions/model-registry-sources.js";

it("rejects old rows after changing only the ambient OpenAI base URL", () => {
  const env = { OPENAI_BASE_URL: "https://first.example/v1" };
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "openai", providers: ["openai"] }],
  });
  const profileId = "openai:account";
  const key = "synthetic-unchanged-key";
  const authStore = createAuthProfileStoreFixture({
    [profileId]: createApiKeyCredential("openai", key),
  });
  const binding = getPluginModelCatalogBinding({
    config: {},
    env,
    provider: "openai",
    pluginId: "openai",
    metadata,
    authStore,
    observation: {
      method: "auth",
      provider: "openai",
      auth: { mode: "api_key", discoveryApiKey: key, profileId },
    },
  });
  const providers = { openai: { baseUrl: env.OPENAI_BASE_URL, models: [{ id: "first-only" }] } };
  const parsedCatalog = {
    generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
    listingFingerprints: { openai: binding },
    providers,
  };
  const restore = (current: NodeJS.ProcessEnv) =>
    readGeneratedPluginModelCatalogProviders({
      catalogPluginId: "openai",
      pluginMetadataSnapshot: metadata,
      authStore,
      providers,
      parsedCatalog,
      env: current,
      hasAuth: () => true,
    });
  expect(restore({ ...env, SHLVL: "2" })).toEqual(providers);
  expect(restore({ OPENAI_BASE_URL: "https://second.example/v1" })).toEqual({});
  expect(restore({})).toEqual({});
});
