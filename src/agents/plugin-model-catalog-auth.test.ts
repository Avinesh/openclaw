import { expect, it, vi } from "vitest";
import * as machineState from "../state/config-machine-state.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import * as persistedAuth from "./auth-profiles/persisted.js";
import { writeAuthProfileJsonCell } from "./auth-profiles/sqlite-json-write.js";
import { resolveAuthProfileDatabasePath } from "./auth-profiles/sqlite.js";
import { apiKey, authStore, oauth } from "./model-catalog-fixtures.test-support.js";
import {
  catalogWrites,
  generatedCatalog,
  providerCatalog,
  readCatalogCacheRow,
  updateCatalogCacheRow,
} from "./models-config-state.test-support.js";
import { capturePluginModelCatalogAuth } from "./plugin-model-catalog-auth.js";
import {
  loadPersistedPluginModelCatalogsReadOnly as readCatalogs,
  replacePersistedPluginModelCatalogs as replaceCatalogs,
} from "./plugin-model-catalog.js";

const sharedStore = authStore({ "fixture:shared": oauth("fixture", 0) });
const localStore = authStore({ "fixture:local": apiKey("fixture") });

function authOwner(
  databasePath: string,
  credentials: Record<string, string[]>,
  kind: "agent" | "shared-state" = "agent",
) {
  return { databasePath, kind, credentials };
}

async function seedAuthRows(state: OpenClawTestState, local: unknown = localStore) {
  const shared = openOpenClawStateDatabase({ env: state.env });
  // Model a preexisting installation without warming the process's shared-owner cache.
  const insert = shared.db.prepare(
    "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
  );
  insert.run("auth.sharedStore", JSON.stringify({ location: "state-db" }), 1);
  insert.run("authProfiles.store", JSON.stringify(sharedStore), 1);
  const agentDir = state.agentDir("helper");
  const localPath = resolveAuthProfileDatabasePath(agentDir);
  const agent = openOpenClawAgentDatabase({ agentId: "helper", path: localPath, env: state.env });
  writeAuthProfileJsonCell(agent.db, "store", "agent", local);
  await closeOpenClawAgentDatabasesAsync(state.root);
  await closeOpenClawStateDatabaseByPathAsync(shared.path);
  return { agentDir, localPath, sharedPath: shared.path };
}

it("captures cold shared and local credentials from the explicit root through workers", () =>
  withOpenClawTestState({ label: "catalog-auth-ambient" }, async () => {
    await withOpenClawTestState(
      { label: "catalog-auth-explicit", applyEnv: false },
      async (state) => {
        const { agentDir, localPath, sharedPath } = await seedAuthRows(state);
        const parentRead = () => {
          throw new Error("Catalog auth must read in workers");
        };
        // These spies belong to the parent; the real worker isolates read the seeded rows.
        using localRead = vi
          .spyOn(persistedAuth, "loadPersistedAuthProfileStoreAtDatabasePath")
          .mockImplementation(parentRead);
        using sharedRead = vi
          .spyOn(machineState, "readConfigMachineState")
          .mockImplementation(parentRead);
        await expect(capturePluginModelCatalogAuth(agentDir, state.env)).resolves.toEqual([
          authOwner(
            sharedPath,
            { "fixture:shared": ["synthetic-access", "synthetic-refresh"] },
            "shared-state",
          ),
          authOwner(localPath, { "fixture:local": ["synthetic-key"] }),
        ]);
        expect(localRead).not.toHaveBeenCalled();
        expect(sharedRead).not.toHaveBeenCalled();
      },
    );
  }));

it("refuses an unreadable local store instead of publishing a partial auth snapshot", () =>
  withOpenClawTestState({ label: "catalog-auth-unreadable" }, async (state) => {
    const { agentDir, localPath } = await seedAuthRows(state, {
      version: 1,
      profiles: "invalid-profile-map",
    });

    await expect(capturePluginModelCatalogAuth(agentDir, state.env)).rejects.toMatchObject({
      code: "AUTH_PROFILE_STORE_UNREADABLE",
      action: "openclaw doctor --fix",
      databasePath: localPath,
    });
  }));
it("returns committed rows when credential stripping skips invalid planned catalogs", () =>
  withOpenClawTestState({ label: "catalog-auth-receipt" }, async (state) => {
    const agentDir = state.agentDir("helper");
    const databasePath = resolveAuthProfileDatabasePath(agentDir);
    const keep = providerCatalog("keep");
    await replaceCatalogs({
      agentDir,
      pluginCatalogWrites: catalogWrites({
        keep,
        "null-row": providerCatalog("null-row"),
        stale: providerCatalog("stale"),
      }),
    });
    await closeOpenClawAgentDatabasesAsync(state.root);
    updateCatalogCacheRow(agentDir, "null-row", null);

    const publication = await replaceCatalogs({
      agentDir,
      authSnapshot: [authOwner(databasePath, { removed: ["synthetic-removed"] })],
      pluginCatalogWrites: catalogWrites({
        keep: "{",
        absent: "{",
        "null-row": "{",
        next: providerCatalog("next", "synthetic-removed"),
      }),
    });
    const expected = [
      { pluginId: "keep", contents: keep },
      { pluginId: "next", contents: providerCatalog("next") },
    ];
    expect(publication).toEqual({ changed: true, catalogs: expected });
    expect(readCatalogs(agentDir)).toEqual(expected);
    expect(readCatalogCacheRow(agentDir, "null-row").value_json).toBeNull();
  }));

it("does not replace an unqualified listing's last recoverable key with a fresh listing", () =>
  withOpenClawTestState({ label: "catalog-legacy-key" }, async (state) => {
    const agentDir = state.agentDir();
    const legacy = generatedCatalog({ fixture: { apiKey: "legacy-catalog-only-key", models: [] } });
    const current = generatedCatalog({ fixture: { models: [] } }, { fixture: "current-binding" });
    await replaceCatalogs({ agentDir, pluginCatalogWrites: catalogWrites({ fixture: legacy }) });
    const result = await replaceCatalogs({
      agentDir,
      mergeListings: true,
      authSnapshot: [],
      pluginCatalogWrites: catalogWrites({ fixture: current }),
    });
    expect(result).toEqual({
      changed: false,
      catalogs: [{ pluginId: "fixture", contents: legacy }],
    });
  }));
