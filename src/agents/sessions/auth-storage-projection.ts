import { isDeepStrictEqual } from "node:util";
import { AUTH_STORE_VERSION } from "../auth-profiles/constants.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { AuthStoragePersistenceError } from "./auth-storage-error.js";
import type { AuthCredential, AuthStorageData } from "./auth-storage-types.js";
import { resolveLiteralConfigValue } from "./resolve-config-value.js";

export type AuthStorageCatalogSnapshot = {
  authStore: AuthProfileStore;
  credentials: Readonly<AuthStorageData>;
  readRequestKey?: (provider: string, exchangedSourceToken: boolean) => string | null | undefined;
  env?: NodeJS.ProcessEnv;
};

/** Read the canonical account view without exposing the full profile store on the public SDK. */
export const authStorageCatalogReaders = new WeakMap<
  object,
  {
    env?: NodeJS.ProcessEnv;
    runtimeApiKeys: ReadonlyMap<string, string>;
    read(): AuthStorageCatalogSnapshot | undefined;
    reload?(): Promise<void>;
  }
>();

/** Undefined selects the ordinary fallback. Null means a command result cannot be compared offline. */
function comparableSdkKey(credential: AuthCredential | undefined): string | null | undefined {
  let value: string | undefined;
  if (credential?.type === "api_key" && !credential.nativeAuth) {
    value = credential.key;
  } else if (
    credential?.type === "token" &&
    (credential.expires === undefined || credential.expires > Date.now())
  ) {
    value = credential.token;
  }
  return value?.startsWith("!") ? null : value && resolveLiteralConfigValue(value);
}

/** Capture the SDK's request credential without executing commands or refreshing OAuth. */
export function projectSdkCatalogAuth(
  credentials: AuthStorageData,
  overrides: ReadonlyMap<string, string>,
  canonicalStore?: AuthProfileStore,
): AuthStorageCatalogSnapshot {
  let authStore = canonicalStore;
  if (!authStore) {
    // Public backends are provider-keyed. Project their comparable values onto default profiles.
    const selected: AuthStorageData = {};
    for (const [provider, credential] of Object.entries(credentials)) {
      if (credential.type === "oauth") {
        selected[provider] = credential;
      } else {
        const key = comparableSdkKey(credential);
        if (key) {
          selected[provider] =
            credential.type === "token" ? { ...credential, token: key } : { type: "api_key", key };
        }
      }
    }
    for (const [provider, key] of overrides) {
      if (key) {
        selected[provider] = { type: "api_key", key };
      }
    }
    authStore = applyAuthStorageData({ version: AUTH_STORE_VERSION, profiles: {} }, selected, {});
  }
  return {
    authStore,
    credentials,
    readRequestKey(provider, exchangedSourceToken) {
      return (
        overrides.get(provider) ||
        (exchangedSourceToken ? undefined : comparableSdkKey(credentials[provider]))
      );
    },
  };
}

export function collectStateOnlyAuthProfileIds(store: AuthProfileStore): string[] {
  const referenced = new Set([
    ...Object.values(store.order ?? {}).flat(),
    ...Object.values(store.lastGood ?? {}),
    ...Object.keys(store.usageStats ?? {}),
  ]);
  return [...referenced].filter((profileId) => !store.profiles[profileId]);
}

export function materializeAuthStorageStore(
  store: AuthProfileStore,
  snapshots: readonly AuthProfileStore[],
): AuthProfileStore {
  if (snapshots.length === 0) {
    return store;
  }
  const profiles = Object.fromEntries(
    Object.entries(store.profiles).map(([profileId, credential]) => {
      const runtimeCredential = snapshots
        .map((snapshot) => snapshot.profiles[profileId])
        .find((candidate) =>
          credential.type === "api_key" && credential.keyRef
            ? candidate?.type === "api_key" &&
              Boolean(candidate.key) &&
              candidate.provider === credential.provider &&
              isDeepStrictEqual(candidate.keyRef, credential.keyRef)
            : credential.type === "token" && credential.tokenRef
              ? candidate?.type === "token" &&
                Boolean(candidate.token) &&
                candidate.provider === credential.provider &&
                isDeepStrictEqual(candidate.tokenRef, credential.tokenRef)
              : false,
        );
      return [profileId, runtimeCredential ?? credential];
    }),
  );
  return { ...store, profiles };
}

export function projectAuthoritativeAuthStorageData(
  store: AuthProfileStore,
  snapshots: readonly AuthProfileStore[],
): AuthStorageData {
  const materialized = materializeAuthStorageStore(store, snapshots);
  assertAuthStorageSecretRefsMaterialized(materialized);
  const projected: AuthStorageData = {};
  for (const [profileId, credential] of Object.entries(materialized.profiles)) {
    if (profileId !== `${credential.provider}:default`) {
      continue;
    }
    if (credential.type === "api_key" && credential.key) {
      projected[credential.provider] = { type: "api_key", key: credential.key };
    } else if (credential.type === "token" && credential.token) {
      projected[credential.provider] = {
        type: "token",
        token: credential.token,
        ...(credential.expires !== undefined ? { expires: credential.expires } : {}),
      };
    } else if (credential.type === "oauth") {
      projected[credential.provider] = { ...credential };
    }
  }
  return projected;
}

export function assertAuthStorageSecretRefsMaterialized(store: AuthProfileStore): void {
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    if (profileId !== `${credential.provider}:default`) {
      continue;
    }
    if (
      (credential.type === "api_key" && credential.keyRef && !credential.key) ||
      (credential.type === "token" && credential.tokenRef && !credential.token)
    ) {
      throw new AuthStoragePersistenceError(
        "AuthStorage.forAgent requires the active secrets runtime to materialize SecretRef credentials.",
        undefined,
      );
    }
  }
}

export function applyAuthStorageData(
  store: AuthProfileStore,
  data: AuthStorageData,
  materializedBaseline: AuthStorageData,
): AuthProfileStore {
  const profiles = { ...store.profiles };
  const projectedProviders = new Set([
    ...Object.keys(materializedBaseline),
    ...Object.entries(store.profiles).flatMap(([profileId, credential]) =>
      profileId === `${credential.provider}:default` ? [credential.provider] : [],
    ),
  ]);
  for (const provider of projectedProviders) {
    if (!data[provider]) {
      delete profiles[`${provider}:default`];
    }
  }
  for (const [provider, credential] of Object.entries(data)) {
    const profileId = `${provider}:default`;
    const existing = profiles[profileId];
    if (
      (credential.type === "api_key" &&
        existing?.type === "api_key" &&
        existing.keyRef &&
        materializedBaseline[provider]?.type === "api_key" &&
        materializedBaseline[provider].key === credential.key) ||
      (credential.type === "token" &&
        existing?.type === "token" &&
        existing.tokenRef &&
        materializedBaseline[provider]?.type === "token" &&
        materializedBaseline[provider].token === credential.token)
    ) {
      profiles[profileId] = existing;
      continue;
    }
    profiles[profileId] =
      credential.type === "api_key"
        ? { type: "api_key", provider, key: credential.key }
        : credential.type === "token"
          ? { type: "token", provider, token: credential.token, expires: credential.expires }
          : { ...credential, provider };
  }
  return { ...store, profiles };
}
