import { expect, it } from "vitest";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "./auth-profiles/credential-fixtures.test-support.js";
import { readGeneratedPluginModelCatalogProviders } from "./sessions/model-registry-sources.js";
import { pluginOwnerSnapshot, boundCatalog } from "./sessions/model-registry.test-support.js";

it("rejects old rows after changing only the ambient OpenAI base URL", () => {
  const env = { OPENAI_BASE_URL: "https://first.example/v1" };
  const metadata = pluginOwnerSnapshot("openai");
  const profileId = "openai:account";
  const key = "synthetic-unchanged-key";
  const authStore = createAuthProfileStoreFixture({
    [profileId]: createApiKeyCredential("openai", key),
  });
  const providers = { openai: { baseUrl: env.OPENAI_BASE_URL, models: [{ id: "first-only" }] } };
  const saved = boundCatalog("openai", "openai", providers.openai, {
    config: {},
    env,
    metadata,
    authStore,
    observation: {
      method: "auth",
      provider: "openai",
      auth: { mode: "api_key", discoveryApiKey: key, profileId },
    },
  });
  const parsedCatalog: unknown = JSON.parse(saved.contents);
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
