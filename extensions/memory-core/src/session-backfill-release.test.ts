import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { streamSessionEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { resolveSessionTranscriptsDirForAgent } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  appendSessionTranscriptMessagesByIdentity,
  readSessionTranscriptEvents,
  readVisibleSessionTranscriptMessageEntries,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawStateDatabaseAsync,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { describe, expect, it, vi } from "vitest";
import { writeSessionIngestionState } from "./dreaming-ingestion-state.js";
import { runDreamingSweepPhases } from "./dreaming-sweep-phases.js";
import {
  markSessionBackfillRewindBaseline,
  recordSessionBackfillRewindBatch,
} from "./session-backfill-lifecycle.js";
import {
  ownerMessage,
  runBackfill,
  useBackfillWorkspace,
} from "./session-backfill.test-support.js";
import { seedCanonicalTranscript } from "./session-ingestion.test-support.js";
import { dreamingTestState } from "./test-helpers.js";

const createIsolatedWorkspace = useBackfillWorkspace();
const liveSweep = (workspaceDir: string) =>
  runDreamingSweepPhases({
    agentId: "main",
    workspaceDir,
    cfg: { agents: { defaults: { workspace: workspaceDir } } },
    nowMs: Date.parse("2026-02-02T10:00:00Z"),
    pluginConfig: {
      dreaming: {
        enabled: true,
        phases: { light: { enabled: true }, rem: { enabled: false } },
      },
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
function storedTurn(id: string, content: string, timestamp = "2026-02-01T10:00:00.000Z") {
  return {
    type: "message",
    id,
    timestamp,
    message: { role: "user", content, timestamp, __openclaw: { senderIsOwner: true } },
  };
}

async function restoreTurns(turns: ReturnType<typeof storedTurn>[], archive: boolean) {
  const session = await seedCanonicalTranscript("s", []);
  const file = path.join(
    path.dirname(session.storePath),
    "s.jsonl.deleted.2026-03-01T12-00-00.000Z",
  );
  if (archive) {
    await fs.writeFile(file, turns.map((turn) => JSON.stringify(turn)).join("\n") + "\n");
    const at = new Date("2026-03-01T12:00:00Z");
    await fs.utimes(file, at, at);
  } else {
    await appendSessionTranscriptMessagesByIdentity({
      ...session,
      messages: turns.map(({ id, timestamp, message }) => ({
        eventId: id,
        now: Date.parse(timestamp),
        message,
      })),
    });
  }
  return { session, file };
}

// Materialize the released cursor, seen hashes, journal and physical corpus, not candidate state.
async function releasedHistory(
  workspaceDir: string,
  turns: ReturnType<typeof storedTurn>[],
  staged: number[],
  archive = false,
) {
  const { session, file } = await restoreTurns(turns, archive);
  const source = "sessions/main/" + (archive ? path.basename(file) : "s");
  const stateKey = "main:" + source;
  const scope = archive ? "main:s" : stateKey;
  const lines: number[] = [];
  const summary = await streamSessionEntry(
    archive ? file : "",
    { ...(!archive ? session : {}), sessionKind: "interactive" },
    {
      onPage: (page) => {
        lines.push(...page.lineMap);
      },
    },
  );
  if (!summary || summary.lineCount !== turns.length) {
    throw new Error("Expected seeded release transcript");
  }
  const reservations = staged.map((contentIndex) => {
    const {
      message: { content, timestamp },
    } = turns[contentIndex]!;
    return {
      contentIndex,
      stateKey,
      scope,
      hash: createHash("sha1")
        .update(scope + "\nts:" + Date.parse(timestamp) + "\nUser: " + content)
        .digest("hex"),
    };
  });
  const corpus = path.join(workspaceDir, "memory/.dreams/session-corpus/2026-02-01.txt");
  const before = staged
    .map((i) => "[main/" + source + "#L" + lines[i] + "] User: " + turns[i]!.message.content + "\n")
    .join("");
  await fs.mkdir(path.dirname(corpus), { recursive: true });
  await fs.writeFile(corpus, before);
  await recordSessionBackfillRewindBatch({ workspaceDir, candidates: reservations });
  await writeSessionIngestionState(workspaceDir, {
    version: 3,
    files: {
      [stateKey]: {
        size: summary.size,
        mtimeMs: summary.mtimeMs,
        contentHash: summary.hash,
        lineCount: lines.length,
        lastContentLine: staged.length === lines.length ? lines.length : 0,
      },
    },
    seenMessages: { [scope]: reservations.map(({ hash }) => hash) },
  });
  return { before, corpus, file, summary, lines };
}

describe("backfill from released session progress", () => {
  it.each([false, true])(
    "imports released positional progress without guessing colliding IDs (collision=%s)",
    async (collision) => {
      const workspaceDir = await createIsolatedWorkspace("release-checkpoint-");
      const jan = ownerMessage("Keep the January reading.", "2026-01-01T10:00:00Z");
      const feb = ownerMessage("Keep the February reading.");
      const retry = ownerMessage("Retry the reserved reading.");
      const live = ownerMessage("Keep the live reading.");
      const session = await seedCanonicalTranscript("s", [
        jan,
        feb,
        ...(collision ? [feb] : []),
        retry,
        live,
      ]);
      const key = "main:sessions/main/s";
      const releasedHash = (turn: typeof feb) =>
        createHash("sha1")
          .update(`${key}\nts:${Date.parse(turn.timestamp)}\nUser: ${turn.content}`)
          .digest("hex");
      const rows = await readVisibleSessionTranscriptMessageEntries(session);
      const summary = await streamSessionEntry("", { ...session, sessionKind: "interactive" });
      if (!summary) {
        throw new Error("Expected a canonical transcript");
      }
      // Released state: the February append survived cache eviction; the retry was only reserved.
      await writeSessionIngestionState(workspaceDir, {
        version: 3,
        seenMessages: { [key]: [releasedHash(live)] },
        files: {
          [key]: {
            mtimeMs: summary.mtimeMs,
            size: summary.size,
            contentHash: summary.hash,
            lineCount: rows.length,
            lastContentLine: 0,
          },
        },
      });
      const reserved = [feb, retry].map((turn, i) => ({
        stateKey: key,
        scope: key,
        contentIndex: i === 0 ? 1 : rows.length - 2,
        hash: releasedHash(turn),
      }));
      await recordSessionBackfillRewindBatch({ workspaceDir, candidates: reserved });
      const dir = path.join(workspaceDir, "memory/.dreams/session-corpus");
      await fs.mkdir(dir, { recursive: true });
      const corpus = path.join(dir, "2026-02-01.txt");
      const cite = (seq: number, content: string) =>
        `[main/sessions/main/s#L${seq}] User: ${content}\n`;
      const before = cite(rows[1]!.seq, feb.content) + cite(rows.at(-1)!.seq, live.content);
      await fs.writeFile(corpus, before);
      const apply = (from?: string) => runBackfill(workspaceDir, { apply: true, from });
      const first = await apply("2026-02-01");
      expect(first.candidateCount).toBe(1);
      expect(await fs.readFile(corpus, "utf8")).toBe(
        before + cite(rows.at(-2)!.seq, retry.content),
      );
      expect(first.legacyProgress).toEqual([
        {
          source: key,
          status: "positions-only",
          ...(collision ? { uncertainContentIndexes: [1, 2] } : {}),
        },
      ]);
      expect((await apply("2026-02-01")).legacyProgress).toEqual(first.legacyProgress);
      expect((await apply()).candidateCount).toBe(1);
      expect((await apply()).candidateCount).toBe(0);
      await markSessionBackfillRewindBaseline({ workspaceDir, agentId: "main" });
      await runBackfill(workspaceDir, { rollback: true });
      const reopened = await runBackfill(workspaceDir);
      expect(reopened.days.flatMap(({ topCandidates }) => topCandidates)).toEqual(
        [jan, ...(collision ? [] : [feb]), retry].map(({ content }) => "User: " + content),
      );
    },
  );

  it.each([false, true])(
    "stages the corrected turn alone after release adoption (archive=%s)",
    async (archive) => {
      const workspaceDir = await createIsolatedWorkspace("release-correction-");
      const a = storedTurn("A", "Keep the reading in its case.");
      const d = storedTurn("D", "Keep the gauge in its case.");
      const { before, corpus, file, summary, lines } = await releasedHistory(
        workspaceDir,
        [a, d],
        [0, 1],
        archive,
      );
      const apply = () => runBackfill(workspaceDir, { apply: true });
      expect((await apply()).candidateCount).toBe(0);
      if (archive) {
        // Reopen without the bounded seen cache; the release reservation and append survived.
        const state = await dreamingTestState.readSessionIngestionState(workspaceDir);
        await writeSessionIngestionState(workspaceDir, { ...state, seenMessages: {} });
      } else {
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "corrected"));
      }
      const corrected = storedTurn("D", "Keep the gauge on its case.");
      await restoreTurns([a, corrected], archive);
      if (archive) {
        const stat = await fs.stat(file);
        expect([stat.size, stat.mtimeMs]).toEqual([summary.size, summary.mtimeMs]);
      }
      expect((await apply()).days.flatMap(({ topCandidates }) => topCandidates)).toEqual([
        "User: " + corrected.message.content,
      ]);
      const prefix = archive ? path.basename(file) : "s";
      expect(await fs.readFile(corpus, "utf8")).toBe(
        before + `[main/sessions/main/${prefix}#L${lines[1]}] User: ${corrected.message.content}\n`,
      );
      expect((await apply()).candidateCount).toBe(0);
      if (archive) {
        const state = await dreamingTestState.readSessionIngestionState(workspaceDir);
        await writeSessionIngestionState(workspaceDir, { ...state, seenMessages: {} });
        const revised = storedTurn("A", "Keep the reading on its case.");
        await restoreTurns([revised, corrected], true);
        expect((await apply()).days.flatMap(({ topCandidates }) => topCandidates)).toEqual([
          "User: " + revised.message.content,
        ]);
      }
    },
  );

  it.each([
    ["A", "restored-longer-identity-B", false],
    ["longer-original-identity-A", "B", false],
    ["A", "restored-longer-identity-B", true],
    ["A", "B", true],
  ] as const)(
    "resolves restored identity %s to %s only with a unique release-era predecessor (ambiguous=%s)",
    async (oldId, newId, ambiguous) => {
      const workspaceDir = await createIsolatedWorkspace("release-replacement-");
      const a = storedTurn(oldId, "Keep the reading in its case.");
      const { before, corpus, lines } = await releasedHistory(workspaceDir, [a], [0]);
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "restored"));
      const b = { ...a, id: newId };
      await restoreTurns([b], false);
      const { file } = await restoreTurns([a], true);
      if (ambiguous && oldId.length !== newId.length) {
        await fs.writeFile(
          file.replace("03-01", "04-01"),
          JSON.stringify({ ...a, id: "Z" }) + "\n",
        );
      }
      if (oldId === "longer-original-identity-A") {
        expect(await liveSweep(workspaceDir)).toMatchObject({ failed: false });
      } else {
        expect((await runBackfill(workspaceDir, { apply: true })).candidateCount).toBe(
          ambiguous ? 0 : 1,
        );
      }
      // Resolve the added line against the restored store; don't reattribute the original citation.
      expect((await fs.readFile(corpus, "utf8")).slice(before.length)).toBe(
        ambiguous ? "" : `[main/sessions/main/s#L${lines[0]}] User: ${b.message.content}\n`,
      );
      expect((await runBackfill(workspaceDir, { apply: true })).candidateCount).toBe(0);
      if (newId === "restored-longer-identity-B" && !ambiguous) {
        const state = await dreamingTestState.readSessionIngestionState(workspaceDir);
        await writeSessionIngestionState(workspaceDir, { ...state, seenMessages: {} });
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "original-restored"));
        await restoreTurns([a], false);
        expect((await runBackfill(workspaceDir, { apply: true })).candidateCount).toBe(0);
      }
    },
  );

  it.each([false, true])(
    "holds an unscanned archived copy across an unrelated edit (edit=%s)",
    async (edit) => {
      const workspaceDir = await createIsolatedWorkspace("release-held-copy-");
      const x = storedTurn("X", "Keep the January reading.", "2026-01-01T10:00:00.000Z");
      const a = storedTurn("A", "Keep the February reading.");
      const b = { ...a, id: "B" };
      const { before, corpus } = await releasedHistory(workspaceDir, [x, a, b], [1]);
      const apply = () => runBackfill(workspaceDir, { apply: true, from: "2026-02-01" });
      expect(await apply()).toMatchObject({
        candidateCount: 0,
        legacyProgress: [{ uncertainContentIndexes: [1, 2] }],
      });
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      if (edit) {
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "edited"));
        await restoreTurns([storedTurn("X", "Edited January reading.", x.timestamp), a, b], false);
      }
      await restoreTurns([a], true);
      expect((await apply()).candidateCount).toBe(0);
      expect((await apply()).candidateCount).toBe(0);
      expect(await fs.readFile(corpus, "utf8")).toBe(before);
    },
  );

  it("keeps rewritten history and its retained copies out of a later apply and rollback", async () => {
    const workspaceDir = await createIsolatedWorkspace("held-rewrite-");
    const turn = ownerMessage("Keep the pressure readings.");
    const original = await seedCanonicalTranscript("s", [turn, turn]);
    const events = await readSessionTranscriptEvents(original);
    const key = "main:sessions/main/s";
    const summary = await streamSessionEntry("", { ...original, sessionKind: "interactive" });
    if (!summary) {
      throw new Error("Expected a canonical transcript");
    }
    await writeSessionIngestionState(workspaceDir, {
      version: 3,
      seenMessages: {},
      files: {
        [key]: {
          mtimeMs: summary.mtimeMs,
          size: summary.size,
          contentHash: summary.hash,
          lineCount: 2,
          lastContentLine: 2,
        },
      },
    });
    const apply = () => runBackfill(workspaceDir, { apply: true });
    expect((await apply()).candidateCount).toBe(0);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "replacement"));
    await seedCanonicalTranscript("s", [ownerMessage("An earlier reading was corrected.")]);
    expect(await apply()).toMatchObject({
      candidateCount: 0,
      legacyProgress: [{ source: key, status: "snapshot-changed", heldPrefixLines: 1 }],
    });
    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      "s.jsonl.deleted.2026-03-01T12-00-00.000Z",
    );
    await fs.writeFile(archive, events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    await seedCanonicalTranscript("s", [turn]);
    expect(await apply()).toMatchObject({
      candidateCount: 1,
      days: [{ topCandidates: ["User: " + turn.content] }],
    });
    const corpus = path.join(workspaceDir, "memory/.dreams/session-corpus/2026-02-01.txt");
    expect((await fs.readFile(corpus, "utf8")).trimEnd().split("\n")).toHaveLength(1);
    expect((await apply()).candidateCount).toBe(0);
    await runBackfill(workspaceDir, { rollback: true });
    expect(await runBackfill(workspaceDir)).toMatchObject({
      candidateCount: 1,
      days: [{ topCandidates: ["User: " + turn.content] }],
    });
  });

  it("admits a distinct stable ID after a large held prefix is replaced again", async () => {
    const workspaceDir = await createIsolatedWorkspace("retired-ids-");
    const name = "s.jsonl.deleted.2026-03-01T12-00-00.000Z";
    const dir = resolveSessionTranscriptsDirForAgent("main");
    await seedCanonicalTranscript("s", []);
    const archive = path.join(dir, name);
    const turn = {
      role: "user",
      content: "Remember the pressure reading.",
      timestamp: "2026-02-01T10:00:00Z",
    };
    const trusted = { ...turn, __openclaw: { senderIsOwner: true } };
    const line = (id: string) => JSON.stringify({ type: "message", id, message: trusted }) + "\n";
    const release = { mtimeMs: 0, size: 0, lineCount: 1, lastContentLine: 1, contentHash: "old" };
    await writeSessionIngestionState(workspaceDir, {
      version: 3,
      seenMessages: {},
      files: { [`main:sessions/main/${name}`]: release },
    });
    const apply = () => runBackfill(workspaceDir, { apply: true });
    await fs.writeFile(
      archive,
      Array.from({ length: 4097 }, (_, i) => line(`retired-${i}`)).join(""),
    );
    expect(await apply()).toMatchObject({
      candidateCount: 0,
      legacyProgress: [{ heldPrefixLines: 4097 }],
    });
    await fs.writeFile(archive, line("replacement"));
    expect(await apply()).toMatchObject({
      candidateCount: 0,
      legacyProgress: [{ heldPrefixLines: 1 }],
    });
    await fs.appendFile(archive, line("retired-4096") + line("fresh-346") + line(""));
    expect((await apply()).candidateCount).toBe(1);
    const corpus = await fs.readFile(
      path.join(workspaceDir, "memory/.dreams/session-corpus/2026-02-01.txt"),
      "utf8",
    );
    expect(corpus.trimEnd().split("\n")).toEqual([
      `[main/sessions/main/${name}#L3] User: Remember the pressure reading.`,
    ]);
    expect((await apply()).candidateCount).toBe(0);
    await fs.unlink(archive);
    expect(await liveSweep(workspaceDir)).toMatchObject({ failed: false });
    const copy = "s.jsonl.deleted.2026-04-01T12-00-00.000Z";
    await fs.writeFile(path.join(dir, copy), line("retired-0") + line("") + line("new-copy-turn"));
    expect(await apply()).toMatchObject({
      candidateCount: 1,
      legacyProgress: [{ source: `main:sessions/main/${copy}`, uncertainContentIndexes: [0, 1] }],
    });
    expect((await apply()).candidateCount).toBe(0);
  });
});
