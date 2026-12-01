import { createSqliteWorkerTransferOwner } from "../infra/sqlite-worker-transfer.js";
import type { WorkerTaskChannel } from "../infra/worker-task-server.js";
import { assertOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../state/openclaw-agent-db-readonly-scope.js";
import type {
  PluginModelCatalogReadInput,
  PluginModelCatalogReadResult,
} from "./plugin-model-catalog-read.types.js";
import {
  PLUGIN_MODEL_CATALOG_CACHE_SCOPE,
  readPluginModelCatalogEntries,
} from "./plugin-model-catalog.kernel.js";

/** Both transports close the admitted agent reader before handing back bounded frames. */
export async function streamPluginModelCatalogs(
  input: PluginModelCatalogReadInput,
  channel: WorkerTaskChannel | undefined,
): Promise<PluginModelCatalogReadResult> {
  if (!channel) {
    throw new Error("Plugin catalog read requires a result channel");
  }
  const scope = new OpenClawAgentDatabaseReadOnlyScope();
  let catalogs;
  try {
    const result = scope.read((database) => {
      if (input.expectedIdentity) {
        assertOpenClawAgentDatabaseIdentity(database, input.expectedIdentity);
      }
      return readPluginModelCatalogEntries(
        database.db,
        PLUGIN_MODEL_CATALOG_CACHE_SCOPE,
        input.pluginIds,
      );
    }, input);
    catalogs = result.found ? result.value : [];
  } catch (error) {
    // Report ordinary refusal only after native cleanup succeeds; failed close retires the worker.
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    scope.close();
  }
  const transfer = createSqliteWorkerTransferOwner();
  const handle = transfer.start([{ kind: "catalogs", value: catalogs }].values(), {
    kinds: ["catalogs"],
  });
  try {
    for (;;) {
      const frame = transfer.next(handle.id);
      const response = await channel.request({ handle, frames: [frame] });
      response.consumed();
      if (frame.done) {
        break;
      }
    }
  } finally {
    transfer.close();
  }
  return undefined;
}
