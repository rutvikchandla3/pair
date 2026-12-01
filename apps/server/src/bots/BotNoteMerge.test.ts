import { assert, it } from "@effect/vitest";
import {
  BotId,
  BotNoteId,
  MemberId,
  ProviderInstanceId,
  ThreadId,
  type Bot,
  type BotNote,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as BotService from "./BotService.ts";
import * as BotNoteMerge from "./BotNoteMerge.ts";

const botId = BotId.make("bot:one");
const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku" };

const bot: Bot = {
  id: botId,
  ownerId: MemberId.make("member:one"),
  name: "Atlas",
  color: "#6366f1",
  shape: "round",
  voice: "crisp",
  picture: null,
  charter: "",
  instructions: "",
  limits: [],
  models: { brain: model, worker: model, reviewer: model },
  homeThreadId: ThreadId.make("thread:home"),
  homeProjectId: null,
  paused: false,
  lastSeenAt: null,
  nextJobNumber: 1,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

const notes = (count: number, explicitCount = 0): ReadonlyArray<BotNote> =>
  Array.from({ length: count }, (_, index) => ({
    id: BotNoteId.make(`note:${index}`),
    botId,
    text: `Rule ${index}`,
    source: "From Chat",
    sourceJobId: null,
    citedCount: 0,
    lastCitedAt: null,
    explicit: index < explicitCount,
    supersededBy: null,
    createdAt: `2026-11-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
    updatedAt: `2026-11-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
  }));

interface Spies {
  readonly merged: Array<{ text: string; noteIds: ReadonlyArray<string> }>;
  readonly calls: Array<unknown>;
}

const layerFor = (count: number, spies: Spies, explicitCount = 0) =>
  BotNoteMerge.layer.pipe(
    Layer.provide(
      Layer.mock(BotService.BotService)({
        listAllBots: () => Effect.succeed([bot]),
        snapshotForBot: () => Effect.succeed({ notes: notes(count, explicitCount) } as never),
        applyNoteMerges: (_botId, input) => {
          spies.merged.push(
            ...input.map((entry) => ({ text: entry.text, noteIds: entry.noteIds })),
          );
          return Effect.succeed([] as never);
        },
      }),
    ),
    Layer.provide(
      Layer.mock(TextGeneration.TextGeneration)({
        generateNoteMerge: (input) => {
          spies.calls.push(input);
          return Effect.succeed({
            merges: [{ noteIds: ["note:0", "note:1"], text: "Use tabs" }],
          });
        },
      }),
    ),
    Layer.provide(
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({ textGenerationModelSelection: model } as never),
      }),
    ),
  );

it.effect("merges a bot's notes once it holds enough, then waits before merging again", () => {
  const spies: Spies = { merged: [], calls: [] };
  return Effect.gen(function* () {
    const merge = yield* BotNoteMerge.BotNoteMerge;
    yield* merge.sweep();
    yield* merge.sweep();
    assert.strictEqual(spies.calls.length, 1);
    assert.deepStrictEqual(spies.merged, [{ text: "Use tabs", noteIds: ["note:0", "note:1"] }]);
  }).pipe(Effect.provide(layerFor(BotNoteMerge.MERGE_MIN_NOTES, spies)));
});

it.effect("leaves a bot below the note threshold alone", () => {
  const spies: Spies = { merged: [], calls: [] };
  return Effect.gen(function* () {
    const merge = yield* BotNoteMerge.BotNoteMerge;
    yield* merge.sweep();
    assert.strictEqual(spies.calls.length, 0);
    assert.strictEqual(spies.merged.length, 0);
  }).pipe(Effect.provide(layerFor(BotNoteMerge.MERGE_MIN_NOTES - 1, spies)));
});

it.effect("never sends the user's own rules, and moves to the next notes each day", () => {
  const spies: Spies = { merged: [], calls: [] };
  const sentIds = (call: unknown) =>
    (call as TextGeneration.NoteMergeGenerationInput).notes.map((note) => note.noteId);
  return Effect.gen(function* () {
    const merge = yield* BotNoteMerge.BotNoteMerge;
    yield* merge.sweep();
    yield* TestClock.adjust("25 hours");
    yield* merge.sweep();
    assert.strictEqual(spies.calls.length, 2);
    const [first, second] = spies.calls.map(sentIds);
    assert.ok(!first!.includes("note:0") && !first!.includes("note:1"));
    assert.strictEqual(first![0], "note:2");
    assert.strictEqual(second![0], "note:42");
  }).pipe(Effect.provide(layerFor(BotNoteMerge.MERGE_MIN_NOTES, spies, 2)));
});
