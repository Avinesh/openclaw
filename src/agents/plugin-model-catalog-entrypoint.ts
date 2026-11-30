import path from "node:path";
import type { PluginManifestRecord } from "../plugins/manifest-registry.types.js";
import type { PluginCache } from "../plugins/plugin-cache.types.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";

/** The metadata owner observed unmanaged entrypoints; its worker must not stat a second copy. */
export function capturedCatalogEntrypointIdentity(
  plugin: Pick<PluginManifestRecord, "source" | "providerDiscoverySource">,
  cache: PluginCache,
): string | undefined {
  const entries = [];
  for (const entry of new Set([plugin.source, plugin.providerDiscoverySource])) {
    if (!entry) {
      continue;
    }
    const dir = path.dirname(entry);
    const facts = cache.roots
      .get(cache.rootAliases.get(dir) ?? dir)
      ?.paths.get(path.basename(entry));
    const stat = facts?.stat ?? facts?.lstat;
    if (!stat?.isFile()) {
      return undefined;
    }
    entries.push([entry, stat.dev, stat.ino, stat.size, stat.mtimeMs]);
  }
  return entries.length > 0 ? fingerprintPreparedRuntimeFacts(entries) : undefined;
}
