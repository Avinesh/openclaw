import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import type { ProviderPrepareDynamicModelContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  coerceSecretRef,
  ensureAuthProfileStoreAsync,
  findNormalizedProviderValue,
  listProfilesForProvider,
  normalizeOptionalSecretInput,
  resolveAuthProfileOrder,
  type AuthProfileStore,
} from "openclaw/plugin-sdk/provider-auth";
import type { recordCatalogSourceCredential } from "openclaw/plugin-sdk/provider-catalog-shared";
import { isOAuthRefreshFence } from "openclaw/plugin-sdk/provider-oauth-runtime";
import {
  resolveConfiguredSecretInputWithFallback,
  resolveRequiredConfiguredSecretRefInputString,
} from "openclaw/plugin-sdk/secret-input-runtime";
import { PUBLIC_GITHUB_COPILOT_DOMAIN } from "./domain.js";
import { PROVIDER_ID } from "./models.js";
import { formatGithubCopilotApiKey, parseGithubCopilotApiKey } from "./oauth.js";

type GithubTokenContext = {
  agentDir?: string;
  config?: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  profileId?: string;
  authProfileMode?: ProviderPrepareDynamicModelContext["authProfileMode"];
};

export async function resolveFirstGithubToken(
  params: GithubTokenContext,
  recordSource?: typeof recordCatalogSourceCredential,
) {
  const store = await ensureAuthProfileStoreAsync(params.agentDir, { allowKeychainPrompt: false });
  const selected = await selectGithubToken(params, store);
  if (recordSource && selected.githubToken) {
    const profile = selected.profileId ? store.profiles[selected.profileId] : undefined;
    recordSource({
      tokenDigest: sha256Hex(selected.githubToken),
      profileId: selected.profileId,
      enterpriseUrl: profile?.type === "oauth" ? profile.enterpriseUrl : undefined,
    });
  }
  return selected;
}

async function selectGithubToken(
  params: GithubTokenContext,
  authStore: AuthProfileStore,
): Promise<{
  githubToken: string;
  githubDomain?: string;
  profileId?: string;
}> {
  const profileIds = listProfilesForProvider(authStore, PROVIDER_ID).filter((id) => {
    const candidate = authStore.profiles[id];
    return candidate?.type !== "oauth" || !isOAuthRefreshFence(candidate);
  });
  const hasProfile = profileIds.length > 0;
  const requestedProfileId = params.profileId?.trim();
  const githubToken = normalizeOptionalSecretInput(params.env.COPILOT_GITHUB_TOKEN) ?? "";
  const providerConfig = params.config?.models?.providers?.[PROVIDER_ID];
  const configuredRefCanOwnAuth =
    providerConfig?.auth === undefined ||
    providerConfig.auth === "api-key" ||
    providerConfig.auth === "token";
  const preferConfiguredToken =
    (configuredRefCanOwnAuth &&
      Boolean(coerceSecretRef(providerConfig?.apiKey, params.config?.secrets?.defaults))) ||
    (providerConfig?.auth === "api-key" &&
      Boolean(normalizeOptionalSecretInput(providerConfig.apiKey)));
  if (
    !requestedProfileId &&
    (params.authProfileMode || preferConfiguredToken || githubToken || !hasProfile)
  ) {
    // Prepared direct-auth attempts must not borrow a stored profile: model
    // limits and the later runtime exchange must use the same source token.
    if (githubToken && !preferConfiguredToken) {
      return { githubToken };
    }
    if (!params.config) {
      return { githubToken: "" };
    }
    const resolved = await resolveConfiguredSecretInputWithFallback({
      config: params.config,
      env: params.env,
      value: configuredRefCanOwnAuth
        ? providerConfig?.apiKey
        : normalizeOptionalSecretInput(providerConfig?.apiKey),
      path: `models.providers.${PROVIDER_ID}.apiKey`,
      readFallback: () => "",
    });
    if (resolved.secretRefConfigured && !resolved.value) {
      throw new Error(
        resolved.unresolvedRefReason ??
          `models.providers.${PROVIDER_ID}.apiKey SecretRef is unresolved.`,
      );
    }
    return { githubToken: resolved.value?.trim() || githubToken };
  }

  const explicitProfileOrder =
    findNormalizedProviderValue(authStore.order, PROVIDER_ID) ??
    findNormalizedProviderValue(params.config?.auth?.order, PROVIDER_ID);
  // Preserve discovery's existing first-profile default; authored order alone
  // delegates eligibility and cooldown handling to the canonical auth owner.
  const profileId = requestedProfileId
    ? profileIds.find((candidate) => candidate === requestedProfileId)
    : explicitProfileOrder === undefined
      ? profileIds[0]
      : resolveAuthProfileOrder({
          cfg: params.config,
          store: authStore,
          provider: PROVIDER_ID,
        })[0];
  const profile = profileId ? authStore.profiles[profileId] : undefined;
  if (profile?.type === "oauth") {
    const formatted = formatGithubCopilotApiKey(profile);
    if (!normalizeOptionalSecretInput(profile.refresh)) {
      return { githubToken: "" };
    }
    const parsed = parseGithubCopilotApiKey(formatted);
    return {
      ...parsed,
      githubDomain: parsed.githubDomain ?? PUBLIC_GITHUB_COPILOT_DOMAIN,
      profileId,
    };
  }
  if (profile?.type !== "token") {
    return { githubToken: "" };
  }
  const resolved = await resolveRequiredConfiguredSecretRefInputString({
    config: params.config ?? {},
    env: params.env,
    value: profile.tokenRef,
    path: `providers.github-copilot.authProfiles.${profileId ?? "default"}.tokenRef`,
  });
  return { githubToken: (resolved ?? profile.token ?? "").trim(), profileId };
}
