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
  authStorageCatalogReaders.set(storage, { env, read: () => facts });
  return storage;
}
