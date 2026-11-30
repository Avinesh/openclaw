// Native projection; unbound scope and snapshot operations stay in store.ts.
import { nativePluginBindings } from "../../plugins/loader-runtime-load.js";
// Project operations separately: one public SDK import must not publish every private
// read scope, prepared writer, and persistence snapshot on the native binding.
export const createAuthProfileStoreReadScope =
  nativePluginBindings.authStore.createAuthProfileStoreReadScope;
export const createAuthProfileStoreReadScopeAsync =
  nativePluginBindings.authStore.createAuthProfileStoreReadScopeAsync;
export const updateAuthProfileStoreWithLock =
  nativePluginBindings.authStore.updateAuthProfileStoreWithLock;
export const loadAuthProfileStoreForRuntimeAsync =
  nativePluginBindings.authStore.loadAuthProfileStoreForRuntimeAsync;
export const prepareAuthProfileProvider = nativePluginBindings.authStore.prepareAuthProfileProvider;
export const findPersistedAuthProfileCredentialAsync =
  nativePluginBindings.authStore.findPersistedAuthProfileCredentialAsync;
export const prepareAuthProfileCredentialRead =
  nativePluginBindings.authStore.prepareAuthProfileCredentialRead;
export const withAuthProfileStoreAtEffect =
  nativePluginBindings.authStore.withAuthProfileStoreAtEffect;
export const resolvePersistedAuthProfileOwnerAgentDirAsync =
  nativePluginBindings.authStore.resolvePersistedAuthProfileOwnerAgentDirAsync;
export const loadAuthProfileStoreForSecretsRuntimeAsync =
  nativePluginBindings.authStore.loadAuthProfileStoreForSecretsRuntimeAsync;
export const loadAuthProfileStoreWithoutExternalProfilesAsync =
  nativePluginBindings.authStore.loadAuthProfileStoreWithoutExternalProfilesAsync;
export const loadAuthProfileStoreForCatalogAsync =
  nativePluginBindings.authStore.loadAuthProfileStoreForCatalogAsync;
export const ensureAuthProfileStoreAsync =
  nativePluginBindings.authStore.ensureAuthProfileStoreAsync;
export const ensureAuthProfileStoreWithoutExternalProfilesAsync =
  nativePluginBindings.authStore.ensureAuthProfileStoreWithoutExternalProfilesAsync;
export const ensureAuthProfileStoreForLocalUpdateAsync =
  nativePluginBindings.authStore.ensureAuthProfileStoreForLocalUpdateAsync;
export const saveAuthProfileStoreWithPreparedOwner =
  nativePluginBindings.authStore.saveAuthProfileStoreWithPreparedOwner;
export const saveAuthProfileStoreIfPersistenceSnapshotMatches =
  nativePluginBindings.authStore.saveAuthProfileStoreIfPersistenceSnapshotMatches;

/**
 * @deprecated Await loadAuthProfileStoreForRuntimeAsync from openclaw/plugin-sdk/agent-runtime
 * with readOnly: true and allowKeychainPrompt: false. Supported through 2026-12-31. Removal in the first January 2027 stable release.
 */
export const loadAuthProfileStoreForSecretsRuntime =
  nativePluginBindings.authStore.loadAuthProfileStoreForSecretsRuntime;

/**
 * @deprecated Use updateAuthProfileStoreWithLock from openclaw/plugin-sdk/provider-auth.
 * Supported through 2026-12-31. Removal in the first January 2027 stable release.
 */
export const saveAuthProfileStore = nativePluginBindings.authStore.saveAuthProfileStore;

/** @deprecated Use loadAuthProfileStoreForRuntimeAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
export const loadAuthProfileStoreForRuntime =
  nativePluginBindings.authStore.loadAuthProfileStoreForRuntime;

/** @deprecated Use loadAuthProfileStoreWithoutExternalProfilesAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
export const loadAuthProfileStoreWithoutExternalProfiles =
  nativePluginBindings.authStore.loadAuthProfileStoreWithoutExternalProfiles;
/** @deprecated Use ensureAuthProfileStoreAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
export const ensureAuthProfileStore = nativePluginBindings.authStore.ensureAuthProfileStore;
/** @deprecated Use ensureAuthProfileStoreWithoutExternalProfilesAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
export const ensureAuthProfileStoreWithoutExternalProfiles =
  nativePluginBindings.authStore.ensureAuthProfileStoreWithoutExternalProfiles;
/** @deprecated Use ensureAuthProfileStoreForLocalUpdateAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
export const ensureAuthProfileStoreForLocalUpdate =
  nativePluginBindings.authStore.ensureAuthProfileStoreForLocalUpdate;
