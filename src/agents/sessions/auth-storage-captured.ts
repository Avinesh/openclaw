import {
  authStorageCatalogReaders,
  type AuthStorageCatalogSnapshot,
} from "./auth-storage-projection.js";
import { AuthStorage } from "./auth-storage.core.js";

/** Bind only this discovery's account snapshot to its in-memory storage. */
export function createCapturedAuthStorage({
  authStore,
  credentials,
  env,
}: AuthStorageCatalogSnapshot) {
  const storage = AuthStorage.inMemory(credentials);
  const facts = { authStore, credentials, env };
  const reader = authStorageCatalogReaders.get(storage)!;
  reader.env = env;
  reader.read = () =>
    reader.runtimeApiKeys.size
      ? { ...facts, readRequestKey: (provider) => reader.runtimeApiKeys.get(provider) || undefined }
      : facts;
  return storage;
}
