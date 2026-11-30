import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readDatabase } from "./lib/upgrade-survivor/observations.mjs";

const [baseline, archive] = process.argv.slice(2);
assert.match(
  baseline ?? "",
  /^2026\.\d+\.\d+$/u,
  "Pass a published baseline version and candidate tarball",
);
assert.ok(archive, "Pass the candidate tarball");
const target = path.resolve(archive);
const buildInfo = "dist/build-info.json";
const expectedBuild = JSON.parse(
  execFileSync("tar", ["-xOf", target, "package/" + buildInfo], { encoding: "utf8" }),
);
assert.match(expectedBuild.commit, /^[a-f0-9]{40}$/u);
const root = mkdtempSync(path.join(tmpdir(), "openclaw-ollama-upgrade-"));
const prefix = path.join(root, "npm");
const state = path.join(root, "state");
const cli = path.join(prefix, "bin", "openclaw");
const env = {
  ...process.env,
  HOME: root,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  npm_config_prefix: prefix,
  PATH: path.dirname(cli) + path.delimiter + process.env.PATH,
};
const oldKey = randomUUID();
const newKey = randomUUID();
env.CATALOG_FIXTURE_KEY = oldKey;
const oldId = "entitled-before-upgrade:latest";
const currentId = "entitled-after-upgrade:latest";
let serveListing = false;
let accepted = 0;
const fixture = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/tags" && serveListing && req.headers.authorization === "Bearer " + newKey) {
    accepted++;
    res.end(JSON.stringify({ models: [...authored, currentId].map((name) => ({ name })) }));
  } else if (req.url === "/api/show") {
    res.end(
      JSON.stringify({
        capabilities: ["completion"],
        model_info: { "llama.context_length": 32768 },
      }),
    );
  } else {
    res.writeHead(403);
    res.end("{}");
  }
});
const agent = path.join(state, "agents/main/agent");
const savedCatalog = () =>
  readDatabase(
    path.join(agent, "openclaw-agent.sqlite"),
    (db) =>
      db
        .prepare("SELECT value_json FROM cache_entries WHERE scope = ? AND key = ?")
        .get("plugin-model-catalog-v1", "ollama")?.value_json,
  );
const plain = "ollama/team-vision:latest";
const namespaced = "ollama/ollama/team-vision:latest";
const authored = ["team-vision:latest", "ollama/team-vision:latest"];
const models = {
  [plain]: { alias: "plain", params: { topP: 0.9 } },
  [namespaced]: { alias: "namespaced", params: { temperature: 0.27 } },
};
const llm = {
  allowAuthProfileOverride: false,
  allowModelOverride: true,
  allowedModels: [namespaced],
  allowedCompletionModels: [namespaced],
};
const config = (key) =>
  JSON.parse(
    execFileSync(cli, ["config", "get", key, "--json"], { env, cwd: root, encoding: "utf8" }),
  );
const run = (binary, args) => execFileSync(binary, args, { env, cwd: root, stdio: "inherit" });
const call = promisify(execFile);
const list = async (refresh = false) => {
  const args = ["models", "list", "--provider", "ollama", "--json"];
  if (refresh) {
    args.push("--refresh");
  }
  const { stdout } = await call(cli, args, { env, cwd: root, timeout: 120_000 });
  return JSON.parse(stdout).models.map((model) => model.key);
};
try {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const endpoint = "http://127.0.0.1:" + fixture.address().port;
  mkdirSync(state, { mode: 0o700 });
  run("npm", ["install", "--global", "--no-audit", "--no-fund", `openclaw@${baseline}`]);
  run(cli, [
    "config",
    "set",
    "--batch-json",
    JSON.stringify([
      { path: "gateway.mode", value: "local" },
      {
        path: "models.providers.ollama",
        value: {
          api: "ollama",
          baseUrl: endpoint,
          apiKey: "${CATALOG_FIXTURE_KEY}",
          models: authored.map((id) => ({
            id,
            name: id,
          })),
        },
      },
      { path: "agents.defaults.model.primary", value: namespaced },
      { path: "agents.defaults.models", value: models },
      { path: "plugins.entries.llm-task.llm", value: llm },
    ]),
  ]);
  const check = () => {
    assert.equal(config("agents.defaults.model.primary"), namespaced);
    assert.deepEqual(config("agents.defaults.models"), models);
    assert.deepEqual(config("plugins.entries.llm-task.llm"), llm);
  };
  check();
  // Let the published Doctor write the unqualified catalog into its own SQLite schema.
  const sidecar = path.join(agent, "plugins/ollama");
  mkdirSync(sidecar, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(sidecar, "catalog.json"),
    JSON.stringify({
      generatedBy: "openclaw-plugin-model-catalog-v1",
      providers: {
        ollama: {
          api: "ollama",
          baseUrl: endpoint,
          models: [{ id: oldId, name: "Old account discovery" }],
        },
      },
    }),
    { mode: 0o600 },
  );
  await call(cli, ["doctor", "--fix", "--non-interactive"], { env, cwd: root, timeout: 120_000 });
  assert(JSON.parse(savedCatalog()).providers.ollama.models.some((m) => m.id === oldId));
  const oldRef = "ollama/" + oldId;
  const currentRef = "ollama/" + currentId;
  assert(
    (await list()).includes(oldRef),
    "released CLI could not read its unqualified discovery row",
  );
  console.log("Released catalog read back:", baseline, oldRef);
  env.CATALOG_FIXTURE_KEY = newKey;
  const update = await call(
    cli,
    ["update", "--channel", "stable", "--tag", `file:${target}`, "--yes", "--no-restart", "--json"],
    { env, cwd: root, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 },
  );
  assert.equal(JSON.parse(update.stdout).status, "ok");
  const installed = JSON.parse(
    readFileSync(path.join(prefix, "lib/node_modules/openclaw", buildInfo), "utf8"),
  );
  assert.deepEqual(installed, expectedBuild, "old updater did not install the candidate archive");
  console.log("Installed candidate:", installed.commit);
  const checkList = async (shouldHaveCurrent, refresh = false) => {
    const rows = await list(refresh);
    assert(rows.includes(plain) && rows.includes(namespaced), "lost an authored model");
    assert(!rows.includes(oldRef), "served an unqualified old account model");
    assert.equal(
      rows.includes(currentRef),
      shouldHaveCurrent,
      "unexpected current account model visibility",
    );
  };
  await checkList(false);
  assert.equal(accepted, 0);
  serveListing = true;
  await checkList(true, true);
  assert(accepted > 0, "no authenticated current-account listing");
  serveListing = false;
  const saved = savedCatalog();
  assert(saved.includes(currentId) && !saved.includes(oldId), "wrong persisted account models");
  assert(!saved.includes(oldKey) && !saved.includes(newKey), "credential bytes in saved catalog");
  await checkList(true);
  console.log(
    "Current account listing refreshed, saved without credential bytes and read in a new process:",
    baseline,
  );
  check();
  run(cli, ["models", "set", plain]);
  run(cli, ["models", "set", namespaced]);
  check();
  console.log(
    "Ollama primary, both model settings and exact plugin permissions survived",
    baseline,
  );
} finally {
  fixture.close();
  rmSync(root, { recursive: true, force: true });
}
