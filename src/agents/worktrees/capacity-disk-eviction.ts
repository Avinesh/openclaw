import fsSync from "node:fs";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { tryReadDiskSpace } from "../../infra/disk-space.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { withWorktreeMutationLease } from "./allocation.js";
import {
  resolveWorktreeDiskPressureTargetBytes,
  WORKTREE_DISK_PRESSURE_MIN_IDLE_MS,
  WorktreeDiskSpaceShortfallError,
  type WorktreeDiskSpaceShortfall,
} from "./capacity.js";
import { evictManagedWorktree } from "./eviction.js";
import { indexWorktreeEvictionDependencies } from "./gc-dependencies.js";
import type { WorktreeGcProgress } from "./gc-progress.js";
import type { ManagedWorktreeGcParams } from "./gc-removal.js";
import type {
  GitWorktreeOperations,
  WorktreeEvictionCandidate,
} from "./git-worktree-operations.js";
import {
  readLiveRegistryWorktreeIds,
  readRegistryWorktrees,
  readWorktreeCleanupState,
} from "./registry-read.js";
import { worktreeGcRevision } from "./registry-read.kernel.js";
import { worktreeCleanupProtection } from "./registry-retirement.js";
import { worktreeRunLeaseScope } from "./run-lease-owner.js";
import type { ManagedWorktreeRecord } from "./types.js";

export type WorktreeDiskEvictionGuard = Pick<
  ManagedWorktreeGcParams,
  "signal" | "commitGuard" | "retryDeferred"
>;
export type WorktreeRepositoryInventory =
  GitWorktreeOperations["worktree.eviction-repositories"]["output"][number];
export type WorktreePressuredVolume = {
  device: string;
  path: string;
  availableBytes: number;
  targetBytes: number;
};

const MAX_CREATE_DISK_EVICTIONS = 8;
const MAX_CREATE_DISK_EVICTION_MS = 10_000;
const MAX_ZERO_RECLAIM_STREAK = 3;
const log = createSubsystemLogger("agents/worktrees");

function readExistingDevice(targetPath: string): string | undefined {
  try {
    return String(fsSync.statSync(targetPath).dev);
  } catch {
    return undefined;
  }
}

function measureVolume(targetPath: string): {
  device: string;
  checkedPath: string;
  availableBytes: number;
  totalBytes: number | null;
} | null {
  const space = tryReadDiskSpace(targetPath);
  if (!space || space.totalBytes === null) {
    return null;
  }
  const device = readExistingDevice(space.checkedPath);
  if (device === undefined) {
    return null;
  }
  return {
    device,
    checkedPath: space.checkedPath,
    availableBytes: space.availableBytes,
    totalBytes: space.totalBytes,
  };
}

export function findPressuredWorktreeVolumes(
  records: readonly ManagedWorktreeRecord[],
): Map<string, WorktreePressuredVolume> {
  const checkedDevices = new Set<string>();
  const pressured = new Map<string, WorktreePressuredVolume>();
  for (const record of records) {
    if (record.removedAt !== undefined) {
      continue;
    }
    const device = readExistingDevice(record.path);
    if (device === undefined || checkedDevices.has(device)) {
      continue;
    }
    checkedDevices.add(device);
    const space = tryReadDiskSpace(record.path);
    if (!space || space.totalBytes === null) {
      continue;
    }
    const targetBytes = resolveWorktreeDiskPressureTargetBytes(space.totalBytes);
    if (space.availableBytes < targetBytes) {
      pressured.set(device, {
        device,
        path: space.checkedPath,
        availableBytes: space.availableBytes,
        targetBytes,
      });
    }
  }
  return pressured;
}

export function createWorktreeDiskEvictor(params: {
  getEnv: () => NodeJS.ProcessEnv;
  getConfig: () => OpenClawConfig;
  prepareRepositories: (
    records: ManagedWorktreeRecord[],
    guard: WorktreeDiskEvictionGuard,
    checkpoint?: () => Promise<void>,
  ) => Promise<Map<string, WorktreeRepositoryInventory>>;
}) {
  const { getEnv, getConfig, prepareRepositories } = params;
  const pendingDiskReclaims = new Map<string, Promise<boolean>>();

  async function reclaimDiskSpace(
    shortfall: WorktreeDiskSpaceShortfall,
    guard: WorktreeDiskEvictionGuard,
  ): Promise<boolean> {
    guard.signal?.throwIfAborted();
    guard.commitGuard?.();
    const initial = measureVolume(shortfall.path);
    if (!initial) {
      return false;
    }
    if (initial.availableBytes >= shortfall.requiredBytes) {
      return true;
    }
    const existing = pendingDiskReclaims.get(shortfall.device);
    if (existing) {
      await racePromiseWithAbortSignal(
        existing.catch(() => false),
        guard.signal,
      );
      guard.commitGuard?.();
      const afterWait = measureVolume(shortfall.path);
      if (!afterWait) {
        return false;
      }
      if (afterWait.availableBytes >= shortfall.requiredBytes) {
        return true;
      }
      if (afterWait.availableBytes <= initial.availableBytes) {
        return false;
      }
    }
    const run = reclaimDiskSpaceOnce(shortfall, guard).finally(() => {
      if (pendingDiskReclaims.get(shortfall.device) === run) {
        pendingDiskReclaims.delete(shortfall.device);
      }
    });
    pendingDiskReclaims.set(shortfall.device, run);
    return await racePromiseWithAbortSignal(run, guard.signal);
  }

  async function reclaimDiskSpaceOnce(
    shortfall: WorktreeDiskSpaceShortfall,
    guard: WorktreeDiskEvictionGuard,
  ): Promise<boolean> {
    const env = getEnv();
    const started = performance.now();
    const now = Date.now();
    const { leases } = await readWorktreeCleanupState(env);
    const live = new Set(leases.liveScopes);
    const records = await readRegistryWorktrees(env, { liveOnly: true });
    const liveIds = new Set(records.map((record) => record.id));
    const idle: ManagedWorktreeRecord[] = [];
    const leased = new Set<string>();
    for (const record of records) {
      if (live.has(worktreeRunLeaseScope(record.id))) {
        leased.add(record.id);
        continue;
      }
      if (worktreeCleanupProtection(record, now, guard.retryDeferred)) {
        continue;
      }
      if (now - record.lastActiveAt < WORKTREE_DISK_PRESSURE_MIN_IDLE_MS) {
        continue;
      }
      if (readExistingDevice(record.path) !== shortfall.device) {
        continue;
      }
      idle.push(record);
    }
    if (idle.length === 0) {
      return false;
    }
    const repositories = await prepareRepositories(records, guard);
    const commonDirs = new Map(
      [...repositories.values()].map(({ repoRoot, commonDir }) => [repoRoot, commonDir]),
    );
    const { dependents, unresolved } = indexWorktreeEvictionDependencies(records, commonDirs);
    const unknownLive = [...unresolved.keys()].some((id) => leased.has(id));
    const blocked = (id: string) => {
      if (unknownLive) {
        return true;
      }
      for (const child of dependents.get(id) ?? []) {
        if (liveIds.has(child)) {
          return true;
        }
      }
      return false;
    };
    idle.sort((a, b) => a.lastActiveAt - b.lastActiveAt || a.id.localeCompare(b.id));
    let previousAvailable =
      measureVolume(shortfall.path)?.availableBytes ?? shortfall.availableBytes;
    if (previousAvailable >= shortfall.requiredBytes) {
      return true;
    }
    let attempted = 0;
    let zeroProgressStreak = 0;
    let freedAnySpace = false;
    for (const record of idle) {
      guard.signal?.throwIfAborted();
      guard.commitGuard?.();
      if (
        attempted >= MAX_CREATE_DISK_EVICTIONS ||
        performance.now() - started >= MAX_CREATE_DISK_EVICTION_MS ||
        zeroProgressStreak >= MAX_ZERO_RECLAIM_STREAK
      ) {
        break;
      }
      if (blocked(record.id) || !liveIds.has(record.id)) {
        continue;
      }
      attempted += 1;
      try {
        await withWorktreeMutationLease({ ...guard, env, id: record.id }, (checkout) =>
          evictManagedWorktree({
            env,
            record,
            reason: "idle-age",
            retryDeferred: guard.retryDeferred,
            guard: checkout,
            getConfig,
          }),
        );
        liveIds.delete(record.id);
        const current = measureVolume(shortfall.path);
        if (current) {
          if (current.availableBytes >= shortfall.requiredBytes) {
            return true;
          }
          if (current.availableBytes > previousAvailable) {
            freedAnySpace = true;
            zeroProgressStreak = 0;
            previousAvailable = current.availableBytes;
          } else {
            zeroProgressStreak += 1;
          }
        }
      } catch (error) {
        guard.commitGuard?.();
        log.warn(`disk-pressure worktree eviction failed for ${record.id}: ${String(error)}`);
      }
    }
    return (
      freedAnySpace ||
      (measureVolume(shortfall.path)?.availableBytes ?? 0) >= shortfall.requiredBytes
    );
  }

  async function enforceDiskPressure(
    pressuredVolumes: Map<string, WorktreePressuredVolume>,
    progress: WorktreeGcProgress,
    guard: WorktreeDiskEvictionGuard,
    ranked: Map<string, WorktreeEvictionCandidate>,
    repositories: Map<string, WorktreeRepositoryInventory>,
    zeroProgressByDevice: Map<string, number>,
  ): Promise<{ removed: string[]; attempted: number; more: boolean; unresolved: boolean }> {
    const env = getEnv();
    const started = performance.now();
    const now = Date.now();
    let attempted = 0;
    let yielded = false;
    const { leases } = await readWorktreeCleanupState(env);
    const live = new Set(leases.liveScopes);
    const records = await readRegistryWorktrees(env, { liveOnly: true });
    let liveIds = new Set(records.map((record) => record.id));
    const idle: Array<{ record: ManagedWorktreeRecord; device: string }> = [];
    const leased = new Set<string>();
    let liveBlockedPressured = false;
    for (const record of records) {
      const device = readExistingDevice(record.path);
      if (live.has(worktreeRunLeaseScope(record.id))) {
        leased.add(record.id);
        if (device !== undefined && pressuredVolumes.has(device)) {
          liveBlockedPressured = true;
          if (progress.start(record.id)) {
            const owner = `${record.ownerKind}:${record.ownerId ?? record.id}`;
            progress.protect(
              "limits",
              record.id,
              "live-refused",
              `${owner} has an active run lease`,
            );
            log.info(`Worktree eviction live-refused: ${record.id}; owner ${owner}`);
          }
        }
      } else if (device !== undefined && pressuredVolumes.has(device)) {
        const protection = worktreeCleanupProtection(record, now, guard.retryDeferred);
        if (protection) {
          progress.protect("limits", record.id, protection);
        } else if (now - record.lastActiveAt >= WORKTREE_DISK_PRESSURE_MIN_IDLE_MS) {
          idle.push({ record, device });
        }
      }
    }
    if (idle.length === 0) {
      return {
        removed: [],
        attempted: 0,
        more: false,
        unresolved: liveBlockedPressured,
      };
    }
    const missingRepoRecords = records.filter(
      (record) => !repositories.has(record.id + worktreeGcRevision(record)),
    );
    if (missingRepoRecords.length > 0) {
      for (const [key, value] of await prepareRepositories(missingRepoRecords, guard)) {
        repositories.set(key, value);
      }
    }
    const commonDirs = new Map(
      [...repositories.values()].map(({ repoRoot, commonDir }) => [repoRoot, commonDir]),
    );
    const { dependents, sourceContainers, unresolved } = indexWorktreeEvictionDependencies(
      records,
      commonDirs,
    );
    const unknownLive = [...unresolved.keys()].some((id) => leased.has(id));
    const blocked = (id: string) => {
      if (unknownLive) {
        return true;
      }
      for (const child of dependents.get(id) ?? []) {
        if (liveIds.has(child)) {
          return true;
        }
      }
      return false;
    };
    const rank = (record: ManagedWorktreeRecord) => {
      const reason = ranked.get(record.id + worktreeGcRevision(record))?.reason;
      return reason === "merged" ? 0 : reason === "squashed" ? 1 : 2;
    };
    idle.sort(
      (a, b) =>
        rank(a.record) - rank(b.record) ||
        a.record.lastActiveAt - b.record.lastActiveAt ||
        a.record.id.localeCompare(b.record.id),
    );
    const removed: string[] = [];
    let failedOnPressured = false;
    for (const { record, device } of idle) {
      const volume = pressuredVolumes.get(device);
      if (!volume) {
        continue;
      }
      if ((zeroProgressByDevice.get(device) ?? 0) >= MAX_ZERO_RECLAIM_STREAK) {
        pressuredVolumes.delete(device);
        continue;
      }
      if (
        pressuredVolumes.size === 0 ||
        (yielded = attempted > 0 && (attempted >= 8 || performance.now() - started >= 5_000))
      ) {
        break;
      }
      if (blocked(record.id)) {
        continue;
      }
      if (liveIds.has(record.id) && progress.start(record.id)) {
        try {
          progress.result.eligibleCount += 1;
          attempted += 1;
          const reason = ranked.get(record.id + worktreeGcRevision(record))?.reason ?? "idle-age";
          const disposition = await withWorktreeMutationLease(
            { ...guard, env, id: record.id },
            (checkout) =>
              evictManagedWorktree({
                env,
                record,
                reason,
                retryDeferred: guard.retryDeferred,
                guard: checkout,
                getConfig,
              }),
          );
          const counts = (progress.result.evictions ??= {});
          counts[disposition] = (counts[disposition] ?? 0) + 1;
          removed.push(record.id);
          const containers = [...(sourceContainers.get(record.id) ?? [])].filter((id) =>
            liveIds.has(id),
          );
          if (containers.length > 0) {
            log.warn(
              `Worktree ${record.id} recovery remains inside managed checkout(s) ${containers.join(", ")}; evicting them can also remove its recovery snapshot`,
            );
          }
          const updated = measureVolume(volume.path);
          if (!updated || updated.availableBytes >= volume.targetBytes) {
            pressuredVolumes.delete(device);
          } else if (updated.availableBytes > volume.availableBytes) {
            volume.availableBytes = updated.availableBytes;
            zeroProgressByDevice.set(device, 0);
          } else {
            zeroProgressByDevice.set(device, (zeroProgressByDevice.get(device) ?? 0) + 1);
            if ((zeroProgressByDevice.get(device) ?? 0) >= MAX_ZERO_RECLAIM_STREAK) {
              pressuredVolumes.delete(device);
            }
          }
        } catch (error) {
          guard.commitGuard?.();
          failedOnPressured = true;
          progress.error("limits", error, record.id);
        }
      }
      liveIds = new Set(await readLiveRegistryWorktreeIds(env));
    }
    const stillPressured = pressuredVolumes.size > 0;
    return {
      removed,
      attempted,
      more: stillPressured && (yielded || removed.length > 0),
      unresolved: stillPressured && (liveBlockedPressured || failedOnPressured),
    };
  }

  async function withDiskSpaceRetry<T>(
    guard: WorktreeDiskEvictionGuard,
    run: () => Promise<T>,
    maxAttempts = 2,
  ): Promise<T> {
    let attempts = 0;
    for (;;) {
      try {
        return await run();
      } catch (error) {
        if (
          error instanceof WorktreeDiskSpaceShortfallError &&
          attempts < maxAttempts &&
          (await reclaimDiskSpace(error.shortfall, guard))
        ) {
          attempts += 1;
          continue;
        }
        throw error;
      }
    }
  }

  return { reclaimDiskSpace, withDiskSpaceRetry, enforceDiskPressure };
}
