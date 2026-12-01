import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseModelCatalogJson } from "./model-catalog-json.js";
import type { PersistedPluginModelCatalog } from "./plugin-model-catalog-read.types.js";
import {
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  stripPluginModelCatalogCredentials,
} from "./plugin-model-catalog-repair.js";

/** A discovery result, never reconstructed from a persisted or caller-supplied record. */
export class LivePluginModelCatalog implements PersistedPluginModelCatalog {
  constructor(
    readonly pluginId: string,
    readonly contents: string,
    readonly liveProviderIds: readonly string[],
  ) {}
}

/** Merge only the provider listings this acquisition observed. The other bindings stay unchanged. */
export function mergePluginModelCatalogListings(
  previous: string,
  update: string,
  recoverableKeys?: ReadonlySet<string>,
  isApiKeyMarker?: (value: string) => boolean,
): string {
  let saved: Record<string, unknown> | undefined;
  try {
    saved = asOptionalRecord(parseModelCatalogJson(previous, true));
  } catch {
    // Doctor owns malformed recovery bytes. Live discovery is independent of their repair.
    return recoverableKeys ? previous : update;
  }
  if (saved?.generatedBy !== PLUGIN_MODEL_CATALOG_GENERATED_BY) {
    return update;
  }
  const oldBindings = asOptionalRecord(saved.listingFingerprints);
  // Legacy rows have no account evidence. They cannot qualify a new acquisition.
  if (!oldBindings) {
    if (
      recoverableKeys &&
      stripPluginModelCatalogCredentials(
        JSON.stringify(saved),
        recoverableKeys,
        "reject",
        isApiKeyMarker,
      ) === null
    ) {
      // Keep Doctor's recovery source until every credential value has a canonical copy.
      return previous;
    }
    return update;
  }
  const next = asOptionalRecord(parseModelCatalogJson(update, true));
  const observed = asOptionalRecord(next?.providers);
  if (!observed) {
    return update;
  }
  const retained = Object.fromEntries(
    Object.entries(asOptionalRecord(saved.providers) ?? {}).filter(
      ([id]) => !Object.hasOwn(observed, id) && typeof oldBindings[id] === "string",
    ),
  );
  const bindings = Object.fromEntries(Object.keys(retained).map((id) => [id, oldBindings[id]]));
  return JSON.stringify({
    ...next,
    providers: { ...retained, ...observed },
    listingFingerprints: { ...bindings, ...asOptionalRecord(next?.listingFingerprints) },
  });
}
