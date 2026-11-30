import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import * as metadataReaders from "../plugins/plugin-metadata-snapshot-required.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "./auth-profiles/oauth-refresh-marker.js";
import { apiKey, authStore, oauth, providerConfig } from "./model-catalog-fixtures.test-support.js";
import { readGeneratedPluginModelCatalogProviders } from "./sessions/model-registry-sources.js";
import { boundCatalog, pluginOwnerSnapshot } from "./sessions/model-registry.test-support.js";

type BindingFacts = Parameters<typeof boundCatalog>[3];
function saveListing(provider: string, baseUrl: string, facts: BindingFacts) {
  const entry = { baseUrl, models: [{ id: "account-only" }] };
  const { contents } = boundCatalog(provider, provider, entry, facts);
  const providers = { [provider]: entry };
  const parsedCatalog: unknown = JSON.parse(contents);
  const restore = (current: Partial<BindingFacts> = {}) =>
    readGeneratedPluginModelCatalogProviders({
      ...facts,
      ...current,
      catalogPluginId: provider,
      pluginMetadataSnapshot: facts.metadata,
      providers,
      parsedCatalog,
      hasAuth: () => true,
    });
  return { contents, providers, restore };
}

it("replays only a matching source selection, including ended sign-ins, without loading manifests", () => {
  const provider = "github-copilot";
  const profileId = provider + ":b";
  const credential = oauth(provider, Date.now() + 3_600_000);
  const baseUrl = "https://models.example";
  const setup = { id: provider, envVars: ["COPILOT_GITHUB_TOKEN"] };
  const env = { COPILOT_GITHUB_DOMAIN: "lab.ghe.com" };
  const store = authStore({ [profileId]: credential });
  const facts = {
    config: {},
    env,
    metadata: pluginOwnerSnapshot(provider, provider, { setup: { providers: [setup] } }),
    authStore: store,
  };
  const save = (token: string, selectedId?: string, overrides?: Partial<BindingFacts>) =>
    saveListing(provider, baseUrl, {
      ...facts,
      ...overrides,
      observation: {
        method: "source",
        provider,
        auth: { tokenDigest: sha256Hex(token), profileId: selectedId },
      },
    });
  using scan = vi.spyOn(metadataReaders, "listOpenClawPluginManifestMetadataRuntime");
  const direct = save("direct-source", undefined, {
    config: providerConfig(provider, { baseUrl, apiKey: "direct-source", models: [] }),
  });
  expect(direct.contents).not.toContain("direct-source");
  expect(direct.restore()).toEqual(direct.providers);
  expect(direct.restore({ authStore: { ...store, order: { [provider]: [profileId] } } })).toEqual(
    {},
  );
  const saved = save(credential.refresh, profileId);
  for (const secret of [credential.access, credential.refresh]) {
    expect(saved.contents).not.toContain(secret);
  }
  const account = (change: { access?: string; refresh?: string }) =>
    authStore({ [profileId]: { ...credential, ...change } });
  expect(saved.restore({ authStore: account({ access: "rotated-request-token" }) })).toEqual(
    saved.providers,
  );
  expect(saved.restore({ authStore: account({ refresh: "source-B" }) })).toEqual({});
  expect(saved.restore({ env: { ...env, COPILOT_GITHUB_TOKEN: "account-B" } })).toEqual({});
  expect(saved.restore({ env: { COPILOT_GITHUB_DOMAIN: "other.ghe.com" } })).toEqual({});
  const fenced = createFailedOAuthRefreshFence(createOAuthRefreshFence({ profileId, credential }));
  const ended = { [profileId]: fenced };
  expect(saved.restore({ credentials: {}, authStore: authStore(ended) })).toEqual(saved.providers);
  const second = provider + ":second";
  const sibling = { [second]: { ...credential, refresh: "other-source" } };
  const fallback = { credentials: {}, authStore: authStore({ ...ended, ...sibling }) };
  expect(saved.restore(fallback)).toEqual({});
  // Without explicit order the plugin selects the first stored account, not the configured second.
  const both = save(credential.refresh, profileId, {
    config: { auth: { profiles: { [second]: { provider, mode: "oauth" } } } },
    authStore: authStore({ ...store.profiles, ...sibling }),
  });
  expect(both.restore()).toEqual(both.providers);
  expect(both.restore(fallback)).toEqual({});
  expect(scan).not.toHaveBeenCalled();
});

it("rejects old rows after changing only the ambient OpenAI base URL", () => {
  const provider = "openai";
  const env = { OPENAI_BASE_URL: "https://first.example/v1" };
  const profileId = "openai:account";
  const key = "synthetic-unchanged-key";
  const saved = saveListing(provider, env.OPENAI_BASE_URL, {
    config: {},
    env,
    metadata: pluginOwnerSnapshot(provider),
    authStore: authStore({ [profileId]: apiKey(provider, key) }),
    observation: {
      method: "auth",
      provider,
      auth: { mode: "api_key", discoveryApiKey: key, profileId },
    },
  });
  expect(saved.restore({ env: { ...env, SHLVL: "2" } })).toEqual(saved.providers);
  expect(saved.restore({ env: { OPENAI_BASE_URL: "https://second.example/v1" } })).toEqual({});
  expect(saved.restore({ env: {} })).toEqual({});
});
