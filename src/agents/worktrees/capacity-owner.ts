import path from "node:path";
import { getRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  withWorktreeAllocationLease,
  withWorktreeMutationLease,
  type WorktreeAllocationGuard,
} from "./allocation.js";
import {
  createWorktreeDiskEvictor,
  findPressuredWorktreeVolumes,
  type WorktreeDiskEvictionGuard,
  type WorktreeRepositoryInventory,
} from "./capacity-disk-eviction.js";
import { WorktreePendingContentionError } from "./errors.js";
import { evictManagedWorktree } from "./eviction.js";
import { indexWorktreeEvictionDependencies } from "./gc-dependencies.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import type { WorktreeEvictionCandidate } from "./git-worktree-operations.js";
import { readPendingWorktrees, readWorktreeSlotCount } from "./pending-slots.js";
import {
  readLiveRegistryWorktreeIds,
  readRegistryWorktrees,
  readWorktreeCleanupState,
} from "./registry-read.js";
import { worktreeGcRevision } from "./registry-read.kernel.js";
import { worktreeCleanupProtection } from "./registry-retirement.js";
import { worktreeRunLeaseScope } from "./run-lease-owner.js";
import { createWithWorktreeAllocation } from "./service-preparation.js";
import type { ManagedWorktreeRecord } from "./types.js";

const DEFAULT_WORKTREE_MAX_COUNT = 4096;
const log = createSubsystemLogger("agents/worktrees");
class WorktreeCountContention extends Error {}

/** Admission serializes count changes; eviction retains only the selected checkout. */
export function createWorktreeCapacityOwner({
  env,
  getConfig = getRuntimeConfig,
}: {
  env?: NodeJS.ProcessEnv;
  getConfig?: () => OpenClawConfig;
}) {
  const configuredMaxCount = () => getConfig().worktreeMaxCount ?? DEFAULT_WORKTREE_MAX_COUNT;
  const currentEnv = () => env ?? process.env;
  const diskEvictor = createWorktreeDiskEvictor({
    getEnv: currentEnv,
    getConfig,
    prepareRepositories,
  });

  // The creation/restore owner retains source custody through native settlement.
  async function admit(guard: WorktreeAllocationGuard): Promise<void> {
    const occupied = await readWorktreeSlotCount(currentEnv());
    guard.commitGuard();
    const maxCount = configuredMaxCount();
    if (occupied < maxCount) {
      return;
    }
    throw new WorktreeCountContention();
  }

  async function withAllocation<T>(
    params: Parameters<typeof withWorktreeAllocationLease>[0],
    commit: (guard: WorktreeAllocationGuard) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      try {
        return await withWorktreeAllocationLease(params, commit);
      } catch (error) {
        if (!(error instanceof WorktreeCountContention)) {
          throw error;
        }
      }
      await makeRoom(params);
      // Re-enter the complete decision, including authoritative count and identity checks.
    }
  }

  async function makeRoom(guard: WorktreeDiskEvictionGuard): Promise<void> {
    const maxCount = configuredMaxCount();
    // A pending creator can publish during planning; retain its wait/retry target.
    const pending = (await readPendingWorktrees(currentEnv())).find(
      ({ state }) => state === "pending",
    );
    const progress = new WorktreeGcProgress();
    // Create-time eviction runs inside the creator's source custody and session
    // lifecycle: oldest idle first, no Git ranking (gc keeps it), and another
    // pass only after one freed a slot, so refused candidates cannot hold it.
    let removed: string[];
    do {
      ({ removed } = await enforce(maxCount - 1, progress, guard, new Map(), new Map()));
    } while (progress.result.limitsSatisfied !== true && removed.length > 0);
    if (progress.result.limitsSatisfied !== true) {
      // A concurrent creator that evicted our candidate now holds that slot pending:
      // wait for it and retry instead of reporting the cap as exhausted.
      const contended =
        pending ??
        (await readPendingWorktrees(currentEnv())).find(({ state }) => state === "pending");
      if (contended) {
        throw new WorktreePendingContentionError(contended.record.id);
      }
      const { records: remainingRecords, leases } = await readWorktreeCleanupState(currentEnv());
      const live = new Set(leases.liveScopes);
      const owners = remainingRecords
        .filter(
          (record) => record.removedAt === undefined && live.has(worktreeRunLeaseScope(record.id)),
        )
        .map((record) => `${record.ownerKind}:${record.ownerId ?? record.id}`)
        .join(", ");
      const nextStep = owners
        ? "Wait for active runs to finish or raise worktreeMaxCount in the Gateway configuration."
        : "Run openclaw worktrees gc to continue cleanup or raise worktreeMaxCount in the Gateway configuration.";
      throw new Error(
        `Managed worktree cap ${maxCount} reached${owners ? `; live owners: ${owners}` : ""}. ${nextStep}`,
      );
    }
  }

  async function enforce(
    maxCount: number,
    progress: WorktreeGcProgress,
    guard: WorktreeDiskEvictionGuard,
    ranked: Map<string, WorktreeEvictionCandidate>,
    repositories: Map<string, WorktreeRepositoryInventory>,
  ): Promise<{ removed: string[]; attempted: number; more: boolean }> {
    const started = performance.now();
    let attempted = 0;
    let yielded = false;
    const { leases } = await readWorktreeCleanupState(currentEnv());
    const live = new Set(leases.liveScopes);
    const cached =
      <T>(
        cache: Map<string, T>,
        prepare: (records: ManagedWorktreeRecord[]) => Promise<Map<string, T>>,
      ) =>
      async (records: ManagedWorktreeRecord[]) => {
        const missing = records.filter(
          (record) => !cache.has(record.id + worktreeGcRevision(record)),
        );
        for (const [key, value] of await prepare(missing)) {
          cache.set(key, value);
        }
        return records.map((record) => cache.get(record.id + worktreeGcRevision(record))!);
      };
    const records = await readRegistryWorktrees(currentEnv(), { liveOnly: true });
    const refresh = async () => {
      const liveIds = new Set(await readLiveRegistryWorktreeIds(currentEnv()));
      return { liveIds, exceeded: (await readWorktreeSlotCount(currentEnv())) > maxCount };
    };
    let state = await refresh();
    if (!state.exceeded) {
      progress.result.limitsSatisfied = true;
      return { removed: [], attempted, more: false };
    }
    const idle: ManagedWorktreeRecord[] = [];
    const leased = new Set<string>();
    for (const record of records) {
      const protection = worktreeCleanupProtection(record, Date.now(), guard.retryDeferred);
      if (live.has(worktreeRunLeaseScope(record.id))) {
        leased.add(record.id);
        if (progress.start(record.id)) {
          const owner = `${record.ownerKind}:${record.ownerId ?? record.id}`;
          progress.protect("limits", record.id, "live-refused", `${owner} has an active run lease`);
          log.info(`Worktree eviction live-refused: ${record.id}; owner ${owner}`);
        }
      } else if (protection) {
        progress.protect("limits", record.id, protection);
      } else {
        idle.push(record);
      }
    }
    const commonDirs = new Map(
      (idle.length
        ? await cached(repositories, (missing) => prepareRepositories(missing, guard))(records)
        : []
      ).map(({ repoRoot, commonDir }) => [repoRoot, commonDir]),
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
        if (state.liveIds.has(child)) {
          return true;
        }
      }
      return false;
    };
    const reasons = new Map(
      idle.map((record) => [record.id, ranked.get(record.id + worktreeGcRevision(record))?.reason]),
    );
    const rank = (record: ManagedWorktreeRecord) => {
      const reason = reasons.get(record.id);
      return reason === "merged" ? 0 : reason === "squashed" ? 1 : 2;
    };
    idle.sort(
      (a, b) => rank(a) - rank(b) || a.lastActiveAt - b.lastActiveAt || a.id.localeCompare(b.id),
    );
    const removed: string[] = [];
    for (const record of idle) {
      if (
        !state.exceeded ||
        (yielded = attempted > 0 && (attempted >= 8 || performance.now() - started >= 5_000))
      ) {
        break;
      }
      if (blocked(record.id)) {
        continue;
      }
      if (state.liveIds.has(record.id) && progress.start(record.id)) {
        try {
          progress.result.eligibleCount += 1;
          attempted += 1;
          const disposition = await withWorktreeMutationLease(
            { ...guard, env: currentEnv(), id: record.id },
            (checkout) =>
              evictManagedWorktree({
                env: currentEnv(),
                record,
                reason: reasons.get(record.id) ?? "idle-age",
                retryDeferred: guard.retryDeferred,
                guard: checkout,
                getConfig,
              }),
          );
          const counts = (progress.result.evictions ??= {});
          counts[disposition] = (counts[disposition] ?? 0) + 1;
          removed.push(record.id);
          const containers = [...(sourceContainers.get(record.id) ?? [])].filter((id) =>
            state.liveIds.has(id),
          );
          if (containers.length > 0) {
            log.warn(
              `Worktree ${record.id} recovery remains inside managed checkout(s) ${containers.join(", ")}; evicting them can also remove its recovery snapshot`,
            );
          }
        } catch (error) {
          guard.commitGuard?.();
          progress.error("limits", error, record.id);
        }
      }
      state = await refresh();
    }
    progress.result.limitsSatisfied = !state.exceeded;
    return { removed, attempted, more: yielded || removed.length > 0 };
  }

  async function classify(
    records: ManagedWorktreeRecord[],
    guard: WorktreeDiskEvictionGuard,
    repositories: ReadonlyMap<string, WorktreeRepositoryInventory>,
    checkpoint?: () => Promise<void>,
  ): Promise<Map<string, WorktreeEvictionCandidate>> {
    const ranked = new Map<string, WorktreeEvictionCandidate>();
    if (records.length === 0) {
      return ranked;
    }
    const { readKnownWorktreeMergedHeads } = await import("../../gateway/worktree-merged-heads.js");
    const config = getConfig();
    for (let offset = 0; offset < records.length; offset += 8) {
      const batch = records.slice(offset, offset + 8);
      const candidates = [];
      for (const record of batch) {
        const repository = repositories.get(record.id + worktreeGcRevision(record));
        candidates.push({
          id: record.id,
          repoRoot: record.repoRoot,
          branch: record.branch,
          head: repository?.heads[path.resolve(record.path)],
          defaultHead: repository?.defaultHead,
          mergedHeads: await readKnownWorktreeMergedHeads(record, config),
        });
      }
      const results = await runGitWorkerOperation(
        { type: "worktree.eviction-classify", input: { records: candidates } },
        {
          signal: guard.signal,
          assertCurrent: guard.commitGuard,
          onEffect: () => guard.commitGuard?.(),
        },
      );
      for (const [index, candidate] of results.entries()) {
        ranked.set(candidate.id + worktreeGcRevision(batch[index]!), candidate);
        await checkpoint?.();
      }
    }
    return ranked;
  }

  async function prepareRepositories(
    records: ManagedWorktreeRecord[],
    guard: WorktreeDiskEvictionGuard,
    checkpoint?: () => Promise<void>,
  ): Promise<Map<string, WorktreeRepositoryInventory>> {
    const roots = [...new Set(records.map((record) => record.repoRoot))];
    const directories = new Map<string, WorktreeRepositoryInventory>();
    for (let offset = 0; offset < roots.length; offset += 8) {
      const repoRoots = roots.slice(offset, offset + 8);
      const results = await runGitWorkerOperation(
        { type: "worktree.eviction-repositories", input: { repoRoots } },
        {
          signal: guard.signal,
          assertCurrent: guard.commitGuard,
          onEffect: () => guard.commitGuard?.(),
        },
      );
      for (const directory of results) {
        directories.set(directory.repoRoot, directory);
        await checkpoint?.();
      }
    }
    return new Map(
      records.map((record) => [
        record.id + worktreeGcRevision(record),
        directories.get(record.repoRoot)!,
      ]),
    );
  }

  async function cleanup(params: {
    records: ManagedWorktreeRecord[];
    hasLiveLease: (id: string) => boolean;
    progress: WorktreeGcProgress;
    guard: WorktreeDiskEvictionGuard;
    checkpoint: () => Promise<void>;
  }): Promise<void> {
    const { records, progress, guard, checkpoint } = params;
    const result = progress.result;
    const maxCount = configuredMaxCount();
    const liveRecords = records.filter((record) => record.removedAt === undefined);
    const countExceeded = (await readWorktreeSlotCount(currentEnv())) > maxCount;
    let pressuredVolumes = findPressuredWorktreeVolumes(liveRecords);
    if (!countExceeded && pressuredVolumes.size === 0) {
      result.limitsSatisfied = true;
      return;
    }
    // Rank off the allocation lane; foreground creates may proceed between batches.
    const repositories = await prepareRepositories(liveRecords, guard, checkpoint);
    const ranked = await classify(
      liveRecords.filter((record) => !params.hasLiveLease(record.id)),
      guard,
      repositories,
      checkpoint,
    );
    if (countExceeded) {
      do {
        const batch = await enforce(maxCount, progress, guard, ranked, repositories);
        result.removed.push(...batch.removed);
        for (let count = 0; count < Math.max(1, batch.attempted); count += 1) {
          await checkpoint();
        }
        if (!batch.more) {
          break;
        }
      } while (result.limitsSatisfied === false);
    } else {
      result.limitsSatisfied = true;
    }
    const countSatisfied = result.limitsSatisfied === true;
    const remainingRecords = await readRegistryWorktrees(currentEnv(), { liveOnly: true });
    pressuredVolumes = findPressuredWorktreeVolumes(remainingRecords);
    if (pressuredVolumes.size > 0) {
      const zeroProgressByDevice = new Map<string, number>();
      let unresolvedDisk: boolean;
      do {
        const batch = await diskEvictor.enforceDiskPressure(
          pressuredVolumes,
          progress,
          guard,
          ranked,
          repositories,
          zeroProgressByDevice,
        );
        result.removed.push(...batch.removed);
        unresolvedDisk = batch.unresolved;
        for (let count = 0; count < Math.max(1, batch.attempted); count += 1) {
          await checkpoint();
        }
        if (!batch.more) {
          break;
        }
      } while (pressuredVolumes.size > 0);
      result.limitsSatisfied = countSatisfied && !unresolvedDisk;
    }
  }

  async function admitAndReserve(
    params: Parameters<typeof withWorktreeAllocationLease>[0],
    reserve: (guard: WorktreeAllocationGuard) => Promise<void>,
  ): Promise<void> {
    await withAllocation(params, async (allocation) => {
      await admit(allocation);
      await reserve(allocation);
    });
  }

  function createWithAllocation(
    params: Omit<Parameters<typeof createWithWorktreeAllocation>[0], "env" | "reclaimDiskSpace">,
    run: Parameters<typeof createWithWorktreeAllocation>[1],
    rollbackPublished: Parameters<typeof createWithWorktreeAllocation>[2],
  ) {
    return createWithWorktreeAllocation(
      { ...params, env: currentEnv(), reclaimDiskSpace: diskEvictor.reclaimDiskSpace },
      run,
      rollbackPublished,
    );
  }

  return {
    admit,
    admitAndReserve,
    createWithAllocation,
    withAllocation,
    reclaimDiskSpace: diskEvictor.reclaimDiskSpace,
    withDiskSpaceRetry: diskEvictor.withDiskSpaceRetry,
    cleanup,
  };
}
