import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { GITHUB_COPILOT_DOMAIN_ENV } from "../../extensions/github-copilot/api.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { canResolveEnvSecretRefInReadOnlyPath } from "../plugin-sdk/secret-ref-readonly.internal.js";
import type { PluginManifestSetupProvider } from "../plugins/manifest-types.js";
import type { CatalogSourceCredential } from "../plugins/provider-catalog-expiry.js";
import {
  readOAuthRefreshGenerationDigest,
  isOAuthRefreshFence,
} from "./auth-profiles/oauth-refresh-marker.js";
import {
  resolveAuthProfileOrder,
  resolveFencedInventoryProfileOrder,
} from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { PreparedApiKeyMarkers } from "./model-auth-markers.js";
import { resolveUsableCustomProviderApiKey } from "./model-auth-provider-config.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import {
  resolveProviderIdForAuth,
  type ProviderAuthAliasLookupParams,
} from "./provider-auth-aliases.js";

/** Validate the observed source once. On restart compare *all* declared selection inputs;
 * only the plugin knows which account wins, so never replay the previously selected slot. */
export function fingerprintProviderSourceTokenSelection(params: {
  provider: string;
  realm: string;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  setup: PluginManifestSetupProvider;
  store: AuthProfileStore;
  lookup: ProviderAuthAliasLookupParams;
  markers: PreparedApiKeyMarkers;
  nativeKey?: string;
  hasCurrentAccount: boolean;
  observation?: CatalogSourceCredential;
}): string | undefined {
  const { provider, realm, config, env, setup, store, lookup, observation } = params;
  const direct = [
    resolveUsableCustomProviderApiKey({ cfg: config, provider, env, markers: params.markers })
      ?.apiKey,
    ...(setup.envVars ?? []).map((name) => env[name]?.trim()),
  ];
  if (params.nativeKey && direct.includes(params.nativeKey)) {
    return undefined;
  }
  let matches =
    !observation ||
    (!observation.profileId &&
      direct.some((value) => value && sha256Hex(value) === observation.tokenDigest));
  const profiles = [];
  const unfenced = [];
  for (const [id, credential] of Object.entries(store.profiles)) {
    if (resolveProviderIdForAuth(credential.provider, lookup) !== realm) {
      continue;
    }
    const oauth = credential.type === "oauth" ? credential : undefined;
    if (!oauth || !isOAuthRefreshFence(oauth)) {
      unfenced.push(id);
    }
    const ref =
      credential.type === "token"
        ? credential.tokenRef
        : credential.type === "api_key"
          ? credential.keyRef
          : undefined;
    if (
      oauth?.oauthRef ||
      (ref &&
        (ref.source !== "env" ||
          !canResolveEnvSecretRefInReadOnlyPath({
            cfg: config,
            provider: ref.provider,
            id: ref.id,
          })))
    ) {
      return undefined;
    }
    const value = (
      ref
        ? env[ref.id]
        : credential.type === "oauth"
          ? credential.refresh
          : credential.type === "token"
            ? credential.token
            : credential.key
    )?.trim();
    if (
      observation?.profileId === id &&
      value &&
      sha256Hex(value) === observation.tokenDigest &&
      oauth?.enterpriseUrl === observation.enterpriseUrl &&
      !(oauth && isOAuthRefreshFence(oauth))
    ) {
      matches = true;
    }
    profiles.push([
      id,
      credential.type,
      oauth?.enterpriseUrl,
      oauth ? readOAuthRefreshGenerationDigest({ profileId: id, credential: oauth }) : value,
    ]);
  }
  if (!matches || (!profiles.length && !direct.some(Boolean))) {
    return undefined;
  }
  const orderParams = {
    cfg: config,
    store,
    provider,
    authAliasLookupParams: lookup,
    readinessMode: "read-only" as const,
  };
  const eligible = resolveAuthProfileOrder(orderParams);
  const hasAlternative = unfenced.length > 0 || direct.some(Boolean) || params.hasCurrentAccount;
  return fingerprintPreparedRuntimeFacts({
    direct,
    profiles,
    // Provider insertion order and host eligibility can differ. Preserve the lone
    // ended generation, but never hide its withdrawal when a sibling can take over.
    candidates: hasAlternative ? unfenced : profiles.map(([id]) => id),
    route: [env[GITHUB_COPILOT_DOMAIN_ENV]],
    order:
      findNormalizedProviderValue(store.order, realm) ??
      findNormalizedProviderValue(config.auth?.order, realm),
    // Only inventory may recognize the ended generation, and never before a usable alternative.
    eligible:
      eligible.length || hasAlternative
        ? eligible
        : resolveFencedInventoryProfileOrder(orderParams),
  });
}
