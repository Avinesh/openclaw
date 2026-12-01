import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { resolveStateDir } from "../../config/paths.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { runGitWorkerOperation, type GitWorkerOperationOptions } from "../../infra/git-worker.js";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import { releaseOpenClawStateLeaseBestEffort } from "../../state/openclaw-state-lease-storage.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import {
  WORKTREE_CAPACITY_RESERVATION_SCOPE,
  type WorktreeDiskSpaceShortfall,
} from "./capacity-contract.js";
import { reserveWorktreeCapacity, releaseWorktreeCapacity } from "./capacity-store.js";
import type { GitWorktreeOperations } from "./git-worktree-operations.js";
import { timeWorktreePreparationPhase } from "./preparation-timing.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import type { WorktreeLeaseSet, WorktreeWorkerAuthority } from "./types.js";

export { WORKTREE_CAPACITY_RESERVATION_SCOPE } from "./capacity-contract.js";
export type { WorktreeDiskSpaceShortfall } from "./capacity-contract.js";
export const WORKTREE_SETUP_HEADROOM_BYTES = 4 * 1024 ** 3;
export const WORKTREE_DISK_RESERVE_BYTES = 4 * 1024 ** 3;
export const WORKTREE_DISK_PRESSURE_MIN_FREE_BYTES = 8 * 1024 ** 3;
export const WORKTREE_DISK_PRESSURE_MAX_FREE_BYTES = 64 * 1024 ** 3;
export const WORKTREE_DISK_PRESSURE_FREE_RATIO = 0.05;
export const WORKTREE_DISK_PRESSURE_MAX_VOLUME_RATIO = 0.25;
export const WORKTREE_DISK_PRESSURE_MIN_IDLE_MS = 60_000;

/**
 * Deterministic free-space floor for background worktree cleanup on a volume:
 * 5% of total volume capacity clamped to [8 GiB, 64 GiB], never exceeding 25% of
 * small volumes, and always at least the 4 GiB allocation reserve.
 */
export function resolveWorktreeDiskPressureTargetBytes(totalBytes: number | null): number {
  if (totalBytes === null || !Number.isFinite(totalBytes) || totalBytes <= 0) {
    return WORKTREE_DISK_PRESSURE_MIN_FREE_BYTES;
  }
  const proportional = Math.min(
    WORKTREE_DISK_PRESSURE_MAX_FREE_BYTES,
    Math.max(
      WORKTREE_DISK_PRESSURE_MIN_FREE_BYTES,
      Math.floor(totalBytes * WORKTREE_DISK_PRESSURE_FREE_RATIO),
    ),
  );
  const smallVolumeCap = Math.max(
    WORKTREE_DISK_RESERVE_BYTES,
    Math.floor(totalBytes * WORKTREE_DISK_PRESSURE_MAX_VOLUME_RATIO),
  );
  return Math.min(proportional, smallVolumeCap);
}

type CapacityRelease = { context: OpenClawStateWorkerContext; retry: () => Promise<void> };
const pendingCapacityReleases = new Set<CapacityRelease>();

/** Failed exact-token releases stay owned until a later admission or maintenance pass succeeds. */
export async function retryWorktreeCapacityReleases(env: NodeJS.ProcessEnv): Promise<unknown[]> {
  if (pendingCapacityReleases.size === 0) {
    return [];
  }
  const failures: unknown[] = [];
  const current = captureOpenClawStateWorkerContext({ env }).admission;
  for (const cleanup of pendingCapacityReleases) {
    const original = cleanup.context.admission;
    if (
      original.databasePath !== current.databasePath ||
      original.identity.key !== current.identity.key
    ) {
      continue;
    }
    try {
      await cleanup.retry();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

export class WorktreeCapacityContentionError extends Error {
  constructor(
    message: string,
    readonly reservationKey: string,
  ) {
    super(message);
    this.name = "WorktreeCapacityContentionError";
  }
}

export class WorktreeDiskSpaceShortfallError extends Error {
  constructor(
    message: string,
    readonly shortfall: WorktreeDiskSpaceShortfall,
  ) {
    super(message);
    this.name = "WorktreeDiskSpaceShortfallError";
  }
}

export async function requireAllocationSpace(
  guard: Pick<ReturnType<typeof createWorktreeDiskAdmission>, "requireDiskSpace">,
  env: NodeJS.ProcessEnv,
  target: string,
  repository: { commonDir: string; sourceRoot: string },
  bytes = 0,
) {
  await timeWorktreePreparationPhase("diskAdmission", () =>
    guard.requireDiskSpace(
      [
        { path: target, bytes },
        { path: repository.commonDir, bytes: 0 },
        { path: repository.sourceRoot, bytes: 0 },
        { path: resolveStateDir(env), bytes: 0 },
      ],
      "worktree allocation",
    ),
  );
}

/** Byte debt survives lease expiry until its native work settles, like existing worktree run custody. */
export function createWorktreeDiskAdmission(params: {
  env: NodeJS.ProcessEnv;
  workerAuthority: WorktreeWorkerAuthority & { leaseSet: WorktreeLeaseSet };
  assertCurrent: () => void;
}) {
  const key = randomUUID();
  const context = captureWorktreeRunEndContext(params.env);
  const { leaseSet, predicates, assertCurrent: assertWorkerCurrent } = params.workerAuthority;
  const owner = {
    pid: process.pid,
    host: hostname(),
    startedAt: getFileLockProcessStartTime(process.pid),
    processNamespace: readGatewayLockProcessNamespace(),
  };
  let reserved = false;
  let closed = false;
  let releasing: Promise<void> | undefined;
  const release = (): Promise<void> => {
    closed = true;
    if (!reserved) {
      return Promise.resolve();
    }
    return (releasing ??= (async () => {
      try {
        await releaseOpenClawStateLeaseBestEffort(
          {
            scope: WORKTREE_CAPACITY_RESERVATION_SCOPE,
            key,
            owner: key,
            database: {
              scope: "shared",
              options: { path: context.admission.databasePath, env: context.environment },
            },
            leaseLabel: "managed worktree capacity reservation",
            operationLabel: "agents.worktrees.capacity-release",
          },
          () =>
            releaseWorktreeCapacity({
              context,
              key,
              assertCurrent: () => {
                if (!closed || !reserved) {
                  throw new Error("Managed worktree reservation cleanup is no longer owned");
                }
              },
            }),
        );
        reserved = false;
        pendingCapacityReleases.delete(cleanup);
      } catch (cause) {
        pendingCapacityReleases.add(cleanup);
        throw new Error(
          "Managed worktree disk reservation cleanup failed; capacity release is unconfirmed",
          { cause },
        );
      } finally {
        releasing = undefined;
      }
    })());
  };
  const cleanup: CapacityRelease = { context, retry: release };
  return {
    requireDiskSpace: async (
      demands: readonly { path: string; bytes: number }[],
      purpose: string,
      snapshot = false,
      signal: AbortSignal | undefined = params.workerAuthority.signal,
    ): Promise<void> => {
      if (closed) {
        throw new Error("Managed worktree disk admission has closed");
      }
      signal?.throwIfAborted();
      params.assertCurrent();
      if (pendingCapacityReleases.size > 0) {
        // Failed retries still count against admission; unrelated writes can use remaining space.
        await racePromiseWithAbortSignal(retryWorktreeCapacityReleases(params.env), signal);
        params.assertCurrent();
      }
      reserved = true;
      const result = await reserveWorktreeCapacity({
        leaseSet,
        request: { key, owner, demands, purpose, snapshot },
        predicates,
        signal,
        assertCurrent: () => {
          context.admission.assertCurrent();
          assertWorkerCurrent?.();
        },
      });
      params.assertCurrent();
      if (!result.admitted) {
        if (result.reservationKey) {
          throw new WorktreeCapacityContentionError(result.message, result.reservationKey);
        }
        if (result.shortfall) {
          throw new WorktreeDiskSpaceShortfallError(result.message, result.shortfall);
        }
        throw new Error(result.message);
      }
    },
    release,
  };
}

export async function estimateWorktreeGitBytes(
  repoRoot: string,
  ref: string,
  options: Pick<
    GitWorkerOperationOptions,
    "signal" | "assertCurrent" | "git" | "idleIoPriority"
  > & {
    preparationKey?: string;
  } = {},
): Promise<number> {
  return await runGitWorkerOperation(
    {
      type: "worktree.git-size",
      input: {
        repoRoot,
        ref,
        replacementRefBase: process.env.GIT_REPLACE_REF_BASE ?? "refs/replace/",
        preparationKey: options.preparationKey,
      },
    },
    options,
  );
}

/** Budget a full snapshot checkout or the destination blobs written over a source clone. */
export async function estimateWorktreeCheckoutTransitionBytes(
  repoRoot: string,
  baseRef: string,
  targetRef: string,
  options: Pick<GitWorkerOperationOptions, "signal" | "assertCurrent"> = {},
): Promise<GitWorktreeOperations["worktree.checkout-transition-size"]["output"]> {
  return await runGitWorkerOperation(
    {
      type: "worktree.checkout-transition-size",
      input: {
        repoRoot,
        baseRef,
        targetRef,
        replacementRefBase: process.env.GIT_REPLACE_REF_BASE ?? "refs/replace/",
      },
    },
    options,
  );
}

/** Each call measures current files; allocation cannot use a settled directory-size cache. */
export async function directorySizeBytes(
  root: string,
  options: Pick<GitWorkerOperationOptions, "signal" | "assertCurrent"> = {},
): Promise<number> {
  return await runGitWorkerOperation({ type: "worktree.directory-size", input: { root } }, options);
}
