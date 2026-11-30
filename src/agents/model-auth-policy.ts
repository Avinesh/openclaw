import type {
  ProviderModelAuthPolicy,
  ProviderModelAuthPolicyContext,
} from "../plugin-sdk/provider-model-types.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveProviderModelPolicySurface } from "../plugins/provider-model-routes.js";
import { resolveProviderModelRouteAuthRequirement } from "./provider-model-route-auth.js";

/** Credential renewal and inference authorization are independent provider contracts. */
export function resolveProviderModelAuthPolicy(
  context: ProviderModelAuthPolicyContext,
  surface = resolveProviderModelPolicySurface(context.provider),
): ProviderModelAuthPolicy {
  return (
    surface?.resolveModelAuthPolicy?.(context) ?? {
      authRequirement: resolveProviderModelRouteAuthRequirement(context.mode) ?? null,
      compatible: true,
    }
  );
}

/** Bind the artifact, not a policy result: each physical route still asks its owner. */
export function createModelAuthRoutePolicy(metadata?: PluginMetadataSnapshot) {
  const surfaces = new Map<string, ReturnType<typeof resolveProviderModelPolicySurface>>();
  return (
    provider: string,
    target: {
      api?: string | null;
      baseUrl?: unknown;
      authRequirement?: ProviderModelAuthPolicy["authRequirement"];
    },
    mode: string | undefined,
    authFlow?: string,
  ): boolean => {
    let surface = surfaces.get(provider);
    if (surface === undefined && metadata) {
      surface = resolveProviderModelPolicySurface(provider, metadata);
      surfaces.set(provider, surface);
    }
    const policy = resolveProviderModelAuthPolicy(
      {
        provider,
        mode,
        authFlow,
        api: target.api ?? undefined,
        baseUrl: typeof target.baseUrl === "string" ? target.baseUrl : undefined,
      },
      surface,
    );
    return (
      policy.compatible &&
      (!target.authRequirement || policy.authRequirement === target.authRequirement)
    );
  };
}

type ModelAuthPolicyParams = {
  provider: string;
  modelApi?: string;
  modelBaseUrl?: string;
  mode?: string;
  authFlow?: string;
  capability?: string;
};

function policyForModel(params: ModelAuthPolicyParams): ProviderModelAuthPolicy {
  return resolveProviderModelAuthPolicy({
    provider: params.provider,
    mode: params.mode,
    authFlow: params.authFlow,
    capability: params.capability,
    api: params.modelApi,
    baseUrl: params.modelBaseUrl,
  });
}

export function isAuthModeAllowedForModel(params: ModelAuthPolicyParams): boolean {
  return policyForModel(params).compatible;
}

export function assertAuthModeAllowedForModel(
  params: ModelAuthPolicyParams & { profileId: string },
): void {
  const policy = policyForModel(params);
  if (policy.compatible) {
    return;
  }
  throw new Error(
    `Auth profile "${params.profileId}" uses ${params.mode} auth, but ${params.provider}/${params.capability ?? params.modelApi ?? "inference"} ${policy.incompatibilityReason ?? "does not accept this credential"}.`,
  );
}
