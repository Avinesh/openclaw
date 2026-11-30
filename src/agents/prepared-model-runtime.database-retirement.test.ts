// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import * as agentDatabase from "../state/openclaw-agent-execution.js";
import { configFor } from "./model-auth.fixtures.test-support.js";
import * as catalogExecution from "./plugin-model-catalog-execution.js";
import * as catalogReader from "./plugin-model-catalog-read.js";
import {
  getPreparedModelRuntimeSnapshot,
  prepareModelRuntimeSnapshot,
  refreshPreparedModelRuntimeSnapshots as refresh,
} from "./prepared-model-runtime.js";

const fixture = usePreparedModelRuntimeHarness({ label: "model-database-retirement" });

beforeEach(() => {
  fixture.mocks.configuredAgentIds = ["default"];
});
const agentInput = (config: OpenClawConfig) => ({
  config,
  agentId: "default",
  agentDir: fixture.state.agentDir("default"),
});
const startupOptions = { gatewayLifecycle: true, startup: true, catalogMode: "static" } as const;

async function duringDatabasePreparation(start: () => Promise<void>, inspect: () => void) {
  const entered = createDeferred();
  const release = createDeferred();
  const prepare = agentDatabase.prepareOpenClawAgentDatabaseExecution;
  using db = vi
    .spyOn(agentDatabase, "prepareOpenClawAgentDatabaseExecution")
    .mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      args[2]?.throwIfAborted();
      await prepare(...args);
    });
  const operation = start();
  try {
    await awaitGateBeforeSettlement(entered.promise, operation, "Skipped database preparation");
    expect(db).toHaveBeenCalled();
    inspect();
  } finally {
    release.resolve();
    await expect(operation).resolves.toBeUndefined();
  }
  return db.mock.calls.length;
}

it.each(["fixture", "manual"])(
  "starts only a known catalog endpoint during storage preparation for %s and reads once after auth",
  async (provider) => {
    using endpoint = vi
      .spyOn(catalogReader, "preparePluginModelCatalogReadWorker")
      .mockResolvedValue(undefined);
    using read = vi
      .spyOn(catalogExecution, "loadPersistedPluginModelCatalogs")
      .mockResolvedValue([]);
    const cfg = configFor(provider, "https://fixture.invalid", { apiKey: "fixture-key" });
    const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: ["fixture", "custom"].map((id) => ({ id, providers: [id] })),
    });
    const calls = await duringDatabasePreparation(
      () => refresh(cfg, { ...startupOptions, pluginMetadataSnapshot }),
      () => {
        expect(endpoint).toHaveBeenCalledTimes(provider === "fixture" ? 1 : 0);
        expect(fixture.mocks.discoverAuthStorage).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
      },
    );
    expect(calls).toBe(1);
    // The signed-in custom provider is only known after auth capture. No split or broad query.
    expect(read.mock.calls.map(([, pluginIds]) => pluginIds)).toEqual([
      provider === "fixture" ? ["custom", "fixture"] : ["custom"],
    ]);
  },
);

it.each(["retirement", "unrelated"] as const)(
  "handles %s database cancellation during startup replacement",
  async (failureSource) => {
    const cfg = {};
    const entered = createDeferred<AbortSignal>();
    const unrelated = new DOMException("unrelated database cancellation", "AbortError");
    using preparation = vi
      .spyOn(agentDatabase, "prepareOpenClawAgentDatabaseExecution")
      .mockImplementationOnce(async (_options, _assertCurrent, signal) => {
        assert(signal);
        entered.resolve(signal);
        await once(signal, "abort");
        const reason = failureSource === "retirement" ? signal.reason : unrelated;
        assert(reason instanceof Error);
        throw reason;
      });
    const startup = refresh(cfg, {
      ...startupOptions,
      joinSupersedingPublication: true,
    });
    const outcome = startup.catch((error: unknown) => error);
    let replacement: Promise<void> | undefined;
    try {
      const retired = await awaitGateBeforeSettlement(
        entered.promise,
        startup,
        "Startup settled before database preparation",
      );
      replacement = refresh(cfg, {
        agentIds: new Set(["default"]),
        catalogMode: "static",
      });
      expect(retired.aborted).toBe(true);
      await replacement;
      expect(await outcome).toBe(failureSource === "retirement" ? undefined : unrelated);
      expect(preparation).toHaveBeenCalledTimes(2);
      expect(getPreparedModelRuntimeSnapshot(agentInput(cfg))?.isCurrent()).toBe(true);
    } finally {
      await Promise.allSettled([startup, replacement]);
    }
  },
);

it("applies an auth removal that retires an owner during config database preparation", async () => {
  const cfg = {};
  const input = agentInput(cfg);
  await refresh(cfg, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
  const initial = await prepareModelRuntimeSnapshot(input);
  expect(initial.createStores().authStorage.getAll()).not.toEqual({});
  await duringDatabasePreparation(
    () => refresh(cfg, { catalogMode: "static" }),
    () => {
      fixture.mocks.authStorage.getAll.mockReturnValue({});
      fixture.mocks.mutationListener!({
        agentDir: input.agentDir,
        affectsInheritedStores: false,
        profileSetChanged: true,
      });
    },
  );
  const snapshot = await prepareModelRuntimeSnapshot(input);
  expect(snapshot.isCurrent()).toBe(true);
  expect(snapshot.createStores().authStorage.getAll()).toEqual({});
});
