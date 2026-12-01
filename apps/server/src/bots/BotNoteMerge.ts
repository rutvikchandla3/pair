import { type Bot, BotNoteId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { activeNotes } from "./botNoteSelection.ts";
import * as BotService from "./BotService.ts";

/** A bot is merged once it holds this many notes. */
export const MERGE_MIN_NOTES = 60;
/** Most notes one pass sends to the model; the rest wait for the next pass. */
const MERGE_NOTES_PER_RUN = 40;
/** One bot is merged at most this often. */
const MERGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** How often every bot is checked. */
const MERGE_SWEEP_EVERY_MS = 60 * 60 * 1000;

/**
 * The background merge pass: groups duplicate and superseded notes through one cheap model call,
 * then keeps the originals as `supersededBy`. It never deletes. Runs at most once a day per bot.
 */
export class BotNoteMerge extends Context.Service<
  BotNoteMerge,
  {
    readonly sweep: () => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/bots/BotNoteMerge") {}

const make = Effect.fn("BotNoteMerge.make")(function* () {
  const bots = yield* BotService.BotService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const settings = yield* ServerSettings.ServerSettingsService;
  const lastRun = yield* Ref.make(new Map<string, number>());
  const nextOffset = yield* Ref.make(new Map<string, number>());

  const mergeBot = Effect.fn("BotNoteMerge.mergeBot")(function* (bot: Bot) {
    const notes = activeNotes((yield* bots.snapshotForBot(bot.id)).notes);
    if (notes.length < MERGE_MIN_NOTES) return;
    // The user's own rules keep their wording; only the bot's notes are merged.
    const mergeable = notes
      .filter((note) => !note.explicit)
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
    // Each pass takes the next window, wrapping, so every note gets a pass.
    const stored = (yield* Ref.get(nextOffset)).get(bot.id) ?? 0;
    const offset = stored < mergeable.length ? stored : 0;
    yield* Ref.update(nextOffset, (map) => new Map(map).set(bot.id, offset + MERGE_NOTES_PER_RUN));
    const candidates = mergeable.slice(offset, offset + MERGE_NOTES_PER_RUN);
    if (candidates.length < 2) return;
    const { textGenerationModelSelection } = yield* settings.getSettings;
    const result = yield* textGeneration.generateNoteMerge({
      cwd: process.cwd(),
      notes: candidates.map((note) => ({ noteId: note.id, text: note.text })),
      modelSelection: textGenerationModelSelection,
    });
    const merged = yield* bots.applyNoteMerges(
      bot.id,
      result.merges.map((merge) => ({
        text: merge.text,
        noteIds: merge.noteIds.map((id) => BotNoteId.make(id)),
      })),
    );
    if (merged.length > 0) {
      yield* Effect.logInfo("BotNoteMerge: merged notes", {
        botId: bot.id,
        groups: merged.length,
        into: merged.map((note) => note.id),
      });
    }
  });

  const sweep = Effect.fn("BotNoteMerge.sweep")(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const allBots = yield* bots
      .listAllBots()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BotNoteMerge: could not list bots", { cause }).pipe(Effect.as([])),
        ),
      );
    for (const bot of allBots) {
      const prior = (yield* Ref.get(lastRun)).get(bot.id);
      if (prior !== undefined && now - prior < MERGE_INTERVAL_MS) continue;
      // Recorded before the attempt, so a failure waits a day instead of retrying every sweep.
      yield* Ref.update(lastRun, (map) => new Map(map).set(bot.id, now));
      yield* mergeBot(bot).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BotNoteMerge: a bot's merge failed", { botId: bot.id, cause }),
        ),
      );
    }
  });

  const start = Effect.fn("BotNoteMerge.start")(function* () {
    yield* forkParked(
      Effect.forever(
        Effect.sleep(Duration.millis(MERGE_SWEEP_EVERY_MS)).pipe(Effect.andThen(sweep())),
      ),
    );
  });

  return BotNoteMerge.of({ sweep, start });
});

export const layer = Layer.effect(BotNoteMerge, make());
