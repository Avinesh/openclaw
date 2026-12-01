import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { discoverOpenClawPlugins, type PluginCandidate } from "./discovery.js";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import {
  extractPluginInstallRecordsFromInstalledPluginIndex,
  type InstalledPluginIndex,
  type InstalledPluginIndexRecord,
} from "./installed-plugin-index.js";
import { loadPluginManifest, resolvePackageExtensionEntries } from "./manifest.js";
import { recordPackEntryAlias, readPackEntryAlias } from "./pack-entry-alias.js";
import { resolvePluginPackageEntries } from "./package-entry-resolution.js";
import { readPluginCacheFile } from "./plugin-cache-files.js";

/** A scoped index may omit a disabled sibling that claimed the same runtime basename. */
export function prepareIndexedPackEntryAliases(
  index: InstalledPluginIndex,
  env: NodeJS.ProcessEnv,
) {
  const packages = new Map<string, ReturnType<typeof resolvePluginPackageEntries>>();
  let globalCandidates: PluginCandidate[] | undefined;
  return (record: InstalledPluginIndexRecord, candidate: PluginCandidate): PluginCandidate => {
    const metadata = candidate.packageManifest;
    if (
      !record.source ||
      !record.packageJson ||
      !record.pluginId.includes("/") ||
      !Array.isArray(metadata?.extensions) ||
      metadata.extensions.length < 2 ||
      path.basename(record.pluginId) === path.parse(record.source).name
    ) {
      return candidate;
    }
    const { rootDir, origin } = candidate;
    const rejectHardlinks = shouldRejectHardlinkedPluginFiles({ origin, rootDir, env });
    const file = readPluginCacheFile({
      rootDir,
      relativePath: record.packageJson.path,
      rejectHardlinks,
    });
    if (!file.ok || file.hash !== record.packageJson.hash) {
      return candidate;
    }
    // For inferred global runtimes, discovery owns the installed-vs-linked TS fallback.
    if (origin === "global" && !metadata.runtimeExtensions?.length) {
      globalCandidates ??= discoverOpenClawPlugins({
        env,
        installRecords: extractPluginInstallRecordsFromInstalledPluginIndex(index),
      }).candidates;
      const match = globalCandidates.find(
        (entry) =>
          entry.origin === origin &&
          entry.rootDir === rootDir &&
          entry.effectivePluginId === record.pluginId &&
          entry.source === record.source,
      );
      return match ? recordPackEntryAlias(candidate, readPackEntryAlias(match)) : candidate;
    }
    const key = JSON.stringify([rootDir, origin, record.packageJson.path, file.hash]);
    let entries = packages.get(key);
    if (!entries) {
      const manifest = { name: candidate.packageName, openclaw: metadata };
      const declarations = resolvePackageExtensionEntries(manifest);
      if (declarations.status !== "ok") {
        return candidate;
      }
      const pack = loadPluginManifest(rootDir, rejectHardlinks);
      entries = resolvePluginPackageEntries({
        packageDir: path.resolve(rootDir, path.dirname(record.packageJson.path)),
        manifest,
        manifestId: pack.ok ? pack.manifest.id : normalizeOptionalString(metadata.plugin?.id),
        extensions: declarations.entries,
        origin,
        sourceLabel: rootDir,
        diagnostics: [],
        rejectHardlinks,
      });
      packages.set(key, entries);
    }
    const matchingEntry = entries.find(
      (entry) => entry.idHint === record.pluginId && entry.source === record.source,
    );
    return recordPackEntryAlias(candidate, matchingEntry?.legacyRuntimeId);
  };
}
