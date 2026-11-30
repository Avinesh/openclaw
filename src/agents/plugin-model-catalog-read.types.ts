import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";

export type PersistedPluginModelCatalog = {
  pluginId: string;
  contents: string;
  /** Present only on a discovery plan, never reconstructed from saved bytes. */
  liveProviderIds?: readonly string[];
};

export type PluginModelCatalogReadResult = { error: string } | undefined;

/** Loading the endpoint requires no database, path, or credentials. */
export type PluginModelCatalogReadTask = "prepare" | PluginModelCatalogReadInput;

export type PluginModelCatalogReadInput = {
  agentId: string;
  path: string;
  env: NodeJS.ProcessEnv;
  pluginIds?: readonly string[];
  expectedIdentity?: DatabasePathIdentity;
};
