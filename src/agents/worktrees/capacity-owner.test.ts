import fsSync from "node:fs";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { createWorktreeCapacityOwner } from "./capacity-owner.js";
import { resolveWorktreeDiskPressureTargetBytes } from "./capacity.js";
import { createWorktreeCapacityStatfs } from "./capacity.test-support.js";
import { evictManagedWorktree } from "./eviction.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import type { GitWorktreeOperation, WorktreeEvictionReason } from "./git-worktree-operations.js";
import { worktreeRunLeaseScope } from "./run-lease-owner.js";
import { makeWorktreeRecord } from "./service.test-support.js";
import { useWorktreeStateRoots } from "./state-fixture.test-support.js";
import type { ManagedWorktreeRecord } from "./types.js";

const inventory = vi.hoisted(() => ({
  records: new Array<ManagedWorktreeRecord>(),
  live: new Set<string>(),
  reasons: new Map<string, WorktreeEvictionReason>(),
  failures: new Set<string>(),
  evictions: new Array<string>(),
  unreadable: false,
  onEvict: undefined as ((id: string) => void) | undefined,
}));
vi.mock("./registry-read.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./registry-read.js")>()),
  readRegistryWorktrees: async () => inventory.records,
  readLiveRegistryWorktreeIds: async () => inventory.records.map((item) => item.id),
  readWorktreeCleanupState: async () => ({
    records: inventory.records,
    leases: {
      liveScopes: [...inventory.live].map(worktreeRunLeaseScope),
      staleScopes: [],
    },
  }),
}));
vi.mock("./pending-slots.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pending-slots.js")>()),
  readWorktreeSlotCount: async () => inventory.records.length,
  readPendingWorktrees: async () => [],
}));
vi.mock("../../infra/git-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/git-worker.js")>()),
  runGitWorkerOperation: vi.fn(async (operation: GitWorktreeOperation) => {
    if (operation.type === "worktree.eviction-repositories") {
      return operation.input.repoRoots.map((repoRoot) => ({
        repoRoot,
        commonDir: inventory.unreadable ? undefined : "/source/.git",
        heads: {},
      }));
    }
    if (operation.type === "worktree.eviction-classify") {
      return operation.input.records.map(({ id }) => ({
        id,
        reason: inventory.reasons.get(id) ?? "idle-age",
      }));
    }
    throw new Error(`Unexpected Git operation: ${operation.type}`);
  }),
}));
vi.mock("../../gateway/worktree-merged-heads.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/worktree-merged-heads.js")>()),
  readKnownWorktreeMergedHeads: async () => [],
}));
vi.mock("./eviction.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./eviction.js")>()),
  evictManagedWorktree: async ({
    record: victim,
    reason,
  }: Parameters<typeof evictManagedWorktree>[0]) => {
    inventory.evictions.push(`${victim.id}:${reason}`);
    if (inventory.failures.has(victim.id)) {
      throw new Error("synthetic removal failure");
    }
    inventory.records = inventory.records.filter((entry) => entry.id !== victim.id);
    inventory.onEvict?.(victim.id);
    return reason;
  },
}));

const tempDirs = useWorktreeStateRoots();
let env: NodeJS.ProcessEnv;

const record = (id: string, lastActiveAt: number) =>
  makeWorktreeRecord("/source", id, {
    path: `/worktrees/${id}`,
    ownerId: `owner-${id}`,
    lastActiveAt,
  });

beforeEach(() => {
  const root = tempDirs.make("openclaw-worktree-capacity-");
  env = { ...process.env, OPENCLAW_STATE_DIR: root };
  inventory.records = [];
  inventory.live.clear();
  inventory.reasons.clear();
  inventory.failures.clear();
  inventory.evictions = [];
  inventory.unreadable = false;
  inventory.onEvict = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const owner = (maxCount: number) =>
  createWorktreeCapacityOwner({
    env,
    getConfig: () => ({ worktreeMaxCount: maxCount }),
  });

async function cleanup(maxCount: number, progress = new WorktreeGcProgress()) {
  await owner(maxCount).cleanup({
    records: inventory.records,
    hasLiveLease: (id) => inventory.live.has(id),
    progress,
    guard: {},
    checkpoint: async () => {},
  });
  return progress.result;
}

it("evicts merged, cumulative squash, then oldest protected manual work, retaining live owners", async () => {
  inventory.records = [
    record("live", 0),
    { ...record("dirty-manual", 1), ownerKind: "manual", gcProtection: "nested repository" },
    record("squashed", 2),
    record("merged", 3),
  ];
  inventory.live.add("live");
  inventory.reasons.set("squashed", "squashed");
  inventory.reasons.set("merged", "merged");
  expect(await cleanup(0)).toMatchObject({
    removed: ["merged", "squashed", "dirty-manual"],
    limitsSatisfied: false,
    protectionReasons: { "live-refused": 1 },
  });
  await expect(owner(1).withAllocation({ env }, (guard) => owner(1).admit(guard))).rejects.toThrow(
    /cap 1.*owner-live.*worktreeMaxCount/,
  );
});

it("does no Git classification below the cap and stops after freeing the requested slot", async () => {
  inventory.records = [record("old", 1), record("new", 2)];
  const progress = new WorktreeGcProgress();
  await cleanup(2, progress);
  expect(runGitWorkerOperation).not.toHaveBeenCalled();
  expect(inventory.evictions).toEqual([]);
  expect((await cleanup(1, progress)).removed).toEqual(["old"]);
  expect(inventory.records.map((item) => item.id)).toEqual(["new"]);
  expect(progress.result.limitsSatisfied).toBe(true);
});

it("does not repeat a failed victim while draining later allocation batches", async () => {
  const victims = Array.from({ length: 9 }, (_, index) => `victim-${index}`);
  inventory.records = [record("blocked", 0), ...victims.map((id, index) => record(id, index + 1))];
  inventory.failures.add("blocked");
  const result = await cleanup(0);
  expect(inventory.evictions).toEqual(["blocked", ...victims].map((id) => `${id}:idle-age`));
  expect(result).toMatchObject({
    removed: victims,
    failedCount: 1,
    limitsSatisfied: false,
    issues: [
      {
        id: "blocked",
        stage: "limits",
        outcome: "failed",
        reason: expect.stringContaining("synthetic removal failure"),
      },
    ],
  });
});

it("keeps unreadable idle repositories eligible instead of inventing mutual dependencies", async () => {
  inventory.records = [record("unreadable-first", 1), record("unreadable-second", 2)];
  inventory.unreadable = true;
  expect(await cleanup(0)).toMatchObject({
    removed: ["unreadable-first", "unreadable-second"],
    limitsSatisfied: true,
  });
});

it("computes deterministic disk-pressure targets across small, laptop, and Team-scale volumes", () => {
  const GiB = 1024 ** 3;
  const TiB = 1024 ** 4;
  expect(resolveWorktreeDiskPressureTargetBytes(null)).toBe(8 * GiB);
  expect(resolveWorktreeDiskPressureTargetBytes(16 * GiB)).toBe(4 * GiB);
  expect(resolveWorktreeDiskPressureTargetBytes(32 * GiB)).toBe(8 * GiB);
  expect(resolveWorktreeDiskPressureTargetBytes(256 * GiB)).toBe(Math.floor(256 * GiB * 0.05));
  expect(resolveWorktreeDiskPressureTargetBytes(TiB)).toBe(Math.floor(TiB * 0.05));
  expect(resolveWorktreeDiskPressureTargetBytes(15 * TiB)).toBe(64 * GiB);
});

it("reclaims disk space on shortfall oldest-first without Git ranking and bails on CoW zero-reclaim", async () => {
  const GiB = 1024 ** 3;
  const volumeDir = tempDirs.make("openclaw-disk-reclaim-");
  const realStat = fsSync.statSync(volumeDir);
  const realStatfs = fsSync.statfsSync(volumeDir);
  const device = String(realStat.dev);
  const otherDevice = String(realStat.dev + 1);
  const oldA = path.join(volumeDir, "old-a");
  const oldB = path.join(volumeDir, "old-b");
  const fresh = path.join(volumeDir, "fresh");
  const otherVol = path.join(volumeDir, "other-vol");
  for (const dir of [oldA, oldB, fresh, otherVol]) {
    fsSync.mkdirSync(dir);
  }
  const now = Date.now();
  inventory.records = [
    { ...record("other-vol", now - 300_000), path: otherVol },
    { ...record("old-a", now - 200_000), path: oldA },
    { ...record("old-b", now - 120_000), path: oldB },
    { ...record("fresh", now - 5_000), path: fresh },
  ];
  let available = 3 * GiB;
  const statSyncOrig = fsSync.statSync.bind(fsSync);
  vi.spyOn(fsSync, "statSync").mockImplementation((target: fsSync.PathLike, ...rest: unknown[]) => {
    const stat = (statSyncOrig as (...args: unknown[]) => fsSync.Stats)(target, ...rest);
    if (String(target) === otherVol) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        dev: Number(otherDevice),
      });
    }
    return stat;
  });
  vi.spyOn(fsSync, "statfsSync").mockImplementation(() =>
    createWorktreeCapacityStatfs(realStatfs, available),
  );
  inventory.onEvict = () => {
    available += 2 * GiB;
  };

  const capOwner = owner(4096);
  const reclaimed = await capOwner.reclaimDiskSpace(
    {
      device,
      path: volumeDir,
      availableBytes: available,
      requiredBytes: 4 * GiB + 128 * 1024 ** 2,
      totalBytes: 1024 ** 4,
    },
    {},
  );
  expect(reclaimed).toBe(true);
  expect(inventory.evictions).toEqual(["old-a:idle-age"]);
  expect(
    vi
      .mocked(runGitWorkerOperation)
      .mock.calls.filter(([op]) => op.type === "worktree.eviction-classify"),
  ).toEqual([]);

  // Zero-progress bailout on CoW/reflink volumes: stop after 3 evictions when free space does not rise.
  inventory.evictions = [];
  inventory.onEvict = undefined;
  const cowDirs = Array.from({ length: 6 }, (_, index) => {
    const dir = path.join(volumeDir, `cow-${index}`);
    fsSync.mkdirSync(dir);
    return { ...record(`cow-${index}`, now - 600_000 + index * 1000), path: dir };
  });
  inventory.records = cowDirs;
  available = 2 * GiB;
  const cowReclaimed = await capOwner.reclaimDiskSpace(
    {
      device,
      path: volumeDir,
      availableBytes: available,
      requiredBytes: 4 * GiB,
      totalBytes: 1024 ** 4,
    },
    {},
  );
  expect(cowReclaimed).toBe(false);
  expect(inventory.evictions).toHaveLength(3);
});

it("triggers ranked background GC eviction under disk pressure even below worktreeMaxCount", async () => {
  const GiB = 1024 ** 3;
  const volumeDir = tempDirs.make("openclaw-disk-gc-");
  const realStatfs = fsSync.statfsSync(volumeDir);
  const mergedDir = path.join(volumeDir, "merged");
  const oldestDir = path.join(volumeDir, "oldest");
  const keptDir = path.join(volumeDir, "kept");
  for (const dir of [mergedDir, oldestDir, keptDir]) {
    fsSync.mkdirSync(dir);
  }
  const now = Date.now();
  inventory.records = [
    { ...record("oldest", now - 500_000), path: oldestDir },
    { ...record("merged", now - 200_000), path: mergedDir },
    { ...record("kept", now - 100_000), path: keptDir },
  ];
  inventory.reasons.set("merged", "merged");
  // Volume is 1 TiB -> target free floor is 5% = 51.2 GiB. Start at 40 GiB free.
  let available = 40 * GiB;
  vi.spyOn(fsSync, "statfsSync").mockImplementation(() =>
    createWorktreeCapacityStatfs(realStatfs, available),
  );
  inventory.onEvict = () => {
    available += 15 * GiB;
  };

  const result = await cleanup(4096);
  // Merged branch evicted first, pushing free space from 40 GiB -> 55 GiB (>= 51.2 GiB target).
  expect(result.removed).toEqual(["merged"]);
  expect(result.limitsSatisfied).toBe(true);
  expect(inventory.records.map((item) => item.id)).toEqual(["oldest", "kept"]);
});

it("handles Team-scale 4096 live worktrees during concurrent disk-shortfall reclamation without stampeding", async () => {
  const GiB = 1024 ** 3;
  const volumeDir = tempDirs.make("openclaw-disk-team-scale-");
  const realStat = fsSync.statSync(volumeDir);
  const realStatfs = fsSync.statfsSync(volumeDir);
  const device = String(realStat.dev);
  const now = Date.now();
  // Create 4,096 distinct checkout paths sharing one repo root and volume (matching team-metal scale).
  inventory.records = Array.from({ length: 4096 }, (_, index) => ({
    ...record(`wt-${String(index).padStart(4, "0")}`, now - 1_000_000 + index),
    path: path.join(volumeDir, `wt-${String(index).padStart(4, "0")}`),
  }));
  let available = 3 * GiB;
  const statSyncOrig = fsSync.statSync.bind(fsSync);
  vi.spyOn(fsSync, "statSync").mockImplementation((target: fsSync.PathLike, ...rest: unknown[]) => {
    if (String(target).startsWith(`${volumeDir}${path.sep}`)) {
      return realStat;
    }
    return (statSyncOrig as (...args: unknown[]) => fsSync.Stats)(target, ...rest);
  });
  vi.spyOn(fsSync, "statfsSync").mockImplementation(() =>
    createWorktreeCapacityStatfs(realStatfs, available),
  );
  inventory.onEvict = () => {
    available += 2 * GiB;
  };

  const capOwner = owner(4096);
  const started = performance.now();
  // 25 concurrent sessions hitting disk shortfall simultaneously coalesce onto one reclaim pass.
  const results = await Promise.all(
    Array.from({ length: 25 }, () =>
      capOwner.reclaimDiskSpace(
        {
          device,
          path: volumeDir,
          availableBytes: 3 * GiB,
          requiredBytes: 4 * GiB + 512 * 1024 ** 2,
          totalBytes: 15 * 1024 ** 4,
        },
        {},
      ),
    ),
  );
  const elapsedMs = performance.now() - started;
  expect(results.every(Boolean)).toBe(true);
  expect(inventory.evictions).toEqual(["wt-0000:idle-age"]);
  expect(elapsedMs).toBeLessThan(2_000);
});
