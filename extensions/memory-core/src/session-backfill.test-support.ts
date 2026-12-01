import path from "node:path";
import {
  captureRuntimeConfigAsyncReader,
  clearConfigCache,
  clearRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, vi } from "vitest";
import { runSessionBackfill } from "./session-backfill.js";
import { createMemoryCoreTestHarness } from "./test-helpers.js";

export function runBackfill(
  workspaceDir: string,
  options: Omit<Parameters<typeof runSessionBackfill>[0], "agentId" | "workspaceDir"> = {},
) {
  return runSessionBackfill({ agentId: "main", workspaceDir, timezone: "UTC", ...options });
}

export function ownerMessage(content: string, timestamp = "2026-02-01T10:00:00.000Z") {
  return { role: "user" as const, content, timestamp, owner: true };
}

export function useBackfillWorkspace() {
  const harness = createMemoryCoreTestHarness();
  afterEach(() => {
    vi.unstubAllEnvs();
    clearRuntimeConfigSnapshot();
    clearConfigCache();
  });

  return async function createIsolatedWorkspace(prefix: string): Promise<string> {
    const workspaceDir = await harness.createTempWorkspace(prefix);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(workspaceDir, "openclaw.json"));
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    await captureRuntimeConfigAsyncReader()();
    return workspaceDir;
  };
}
