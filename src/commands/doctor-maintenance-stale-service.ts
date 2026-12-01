import { formatCliCommand } from "../cli/command-format.js";
import { inspectGatewayRestart } from "../cli/daemon-cli/restart-health.js";
import type { PreManagedServiceStop } from "../cli/update-cli/update-command-service-maintenance.js";
import { resolveUpdatedGatewayRestartPort } from "../cli/update-cli/update-command-service-plan.js";
import { readGatewayRebindCommand } from "../daemon/service-rebind.js";
import { resolveGatewayService } from "../daemon/service.js";
import { readLegacyGatewayLockIdentity } from "../infra/gateway-lock-legacy.js";
import {
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
  readLockHeartbeat,
} from "../infra/gateway-lock-payload.js";
import { readPackageVersion } from "../infra/package-json.js";
import { probePortUsage } from "../infra/ports-probe.js";
import { DoctorMaintenanceRefusalError, UpdateDoctorError } from "../infra/update-doctor-result.js";
import { createUpdateFailureFact } from "../infra/update-failure-facts.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { sleep } from "../utils/sleep.js";

export type DoctorStaleGateway = {
  version: string;
  buildId: string;
  pid: number | undefined;
  port: number;
};

export function doctorGatewayMaintenanceError(params: {
  env: NodeJS.ProcessEnv;
  phase: "gateway-stop" | "gateway-restoration";
  code: string;
  detail: string;
  cause?: unknown;
}): UpdateDoctorError {
  const restart = formatCliCommand("openclaw gateway restart", params.env);
  const status = formatCliCommand("openclaw gateway status --deep", params.env);
  const doctor = formatCliCommand("openclaw doctor --fix", params.env);
  const next = `Run ${status}; resolve the reported failure, then ${doctor} and ${restart}.`;
  const message = `Doctor ${params.phase} failed. ${params.detail} ${next}`;
  const failureFacts = [
    { code: params.code, message: params.detail },
    { code: "stale-gateway-recovery-command", message: next },
  ].map((fact) => createUpdateFailureFact({ check: params.phase, ...fact }, params.env));
  return params.phase === "gateway-stop"
    ? new DoctorMaintenanceRefusalError(
        message,
        { kind: "data-at-risk", reason: "gateway-state-unverified" },
        { cause: params.cause, failureFacts },
      )
    : new UpdateDoctorError(message, failureFacts, { cause: params.cause });
}

/** Identify predecessor code without requiring startup before offline migrations. */
export async function inspectStaleDoctorGateway(params: {
  root: string;
  env: NodeJS.ProcessEnv;
  before: PreManagedServiceStop;
  assertCurrent?: () => void;
}): Promise<DoctorStaleGateway | undefined> {
  const { before, root, env } = params;
  const legacy = await readLegacyGatewayLockIdentity(env);
  if (!before.running && !legacy) {
    return undefined;
  }
  const serviceEnv = before.serviceEnv ?? env;
  const service = resolveGatewayService();
  const [version, buildId, serviceCommand] = await Promise.all([
    readPackageVersion(root),
    readBuiltGatewayBuildId(root),
    (legacy?.windowsLegacyLockCreatedAt
      ? readGatewayRebindCommand(service.readCommand, serviceEnv)
      : service.readCommand(serviceEnv)
    ).catch(() => null),
  ]);
  params.assertCurrent?.();
  if ((!version || !buildId) && !legacy) {
    return undefined;
  }
  const port = await resolveUpdatedGatewayRestartPort({ serviceEnv, serviceCommand });
  // A live legacy lock is already positive stale evidence. RPC can be unavailable
  // until Doctor imports retained sessions, so do not require it at admission.
  const health = legacy
    ? undefined
    : await inspectGatewayRestart({
        service,
        port,
        env: serviceEnv,
        expectedVersion: version,
        expectedBuildId: buildId,
      });
  params.assertCurrent?.();
  const stale =
    legacy ||
    health?.buildIdMismatch?.actual != null ||
    health?.versionMismatch ||
    health?.staleConnection !== undefined;
  if (!stale) {
    return undefined;
  }
  const pid = legacy?.pid ?? before.servicePid ?? health?.runtime.pid;
  const ownedService =
    before.serviceUpdateVerdict?.kind === "owned" &&
    before.serviceEnv !== undefined &&
    before.running &&
    (!legacy || legacy.pid === before.servicePid);
  let verifiedLock = !legacy || legacy.state === "alive";
  if (ownedService && !verifiedLock && legacy?.windowsLegacyLockCreatedAt && serviceCommand) {
    // April's lock cannot attest its process namespace. Identify the listener
    // independently through the selected service's registered command.
    const { windowsServiceOwnsListener } = await import("../daemon/schtasks-port-diagnostics.js");
    verifiedLock = await windowsServiceOwnsListener(
      port,
      legacy.pid,
      serviceCommand.programArguments,
      legacy.windowsLegacyLockCreatedAt,
    );
  }
  if (!ownedService || !verifiedLock) {
    throw doctorGatewayMaintenanceError({
      env,
      phase: "gateway-stop",
      code: "stale-gateway-service-unverified",
      detail: `Gateway PID ${pid ?? "unknown"} is stale, but its managed service ownership is unverified. ${before.blockMessage ?? before.serviceMutationSkipMessage ?? ""}`,
    });
  }
  if (!version || !buildId) {
    throw doctorGatewayMaintenanceError({
      env,
      phase: "gateway-stop",
      code: "stale-gateway-identity-unavailable",
      detail: "The installed candidate's build identity is unavailable.",
    });
  }
  return { version, buildId, pid, port };
}

export async function assertStaleDoctorGatewayStopped(params: {
  stale: DoctorStaleGateway;
  env: NodeJS.ProcessEnv;
  /** Why the stop was skipped rather than attempted, when it was. */
  skipped?: string;
  /** Remaining native stop budget, supplied only after the service was stopped. */
  stopBudgetMs?: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<void> {
  const deadline = performance.now() + (params.stopBudgetMs ?? 0);
  const observe = async () => ({
    runtime: await resolveGatewayService().readRuntime(params.env),
    port: await probePortUsage(params.stale.port),
    legacy: await readLegacyGatewayLockIdentity(params.env),
  });
  let { runtime, port, legacy } = await observe();
  if (
    (params.stopBudgetMs ?? 0) > 0 &&
    runtime.status === "stopped" &&
    !runtime.pid &&
    port === "free" &&
    legacy?.windowsLegacyLockCreatedAt &&
    legacy.pid === params.stale.pid &&
    isPidDefinitelyDead(legacy.pid)
  ) {
    // A terminated April Gateway can leave its tempfile behind. Wait only the
    // remaining heartbeat window; the normal lock reader still decides death.
    const heartbeat = readLockHeartbeat(legacy.path);
    const age = heartbeat === undefined ? undefined : Date.now() - heartbeat;
    if (age !== undefined && age >= 0 && age <= GATEWAY_OWNER_HEARTBEAT_STALE_MS) {
      const remaining = GATEWAY_OWNER_HEARTBEAT_STALE_MS - Math.floor(age) + 1;
      if (remaining <= deadline - performance.now()) {
        await sleep(remaining, params.signal);
        ({ runtime, port, legacy } = await observe());
      }
    }
  }
  params.assertCurrent?.();
  if (runtime.status !== "stopped" || (runtime.pid ?? 0) > 0 || port !== "free" || legacy) {
    const observed = `service=${runtime.status}, PID=${runtime.pid ?? "none"}, port ${params.stale.port}=${port}, legacy lock owner=${legacy?.pid ?? "none"}`;
    const stale = `Stale Gateway PID ${params.stale.pid ?? "unknown"}`;
    // Only a running service, a busy port or a live lock shows the old Gateway still runs.
    const stillRunning =
      runtime.status === "running" || port === "busy" || legacy?.state === "alive";
    throw new Error(
      params.skipped
        ? `${stale} was not stopped: ${params.skipped} Observed: ${observed}.`
        : stillRunning
          ? `${stale} did not stop: ${observed}.`
          : `${stale} could not be confirmed stopped: ${observed}.`,
    );
  }
}
