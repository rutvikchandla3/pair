import type { BotNote } from "@t3tools/contracts";

import { isStatusNoteText } from "./botNoteText.ts";

/** A note neither changed nor cited for this long leaves the brief. */
const NOTE_BRIEF_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/**
 * Notes saved before `explicit` existed all read `explicit: false`, though many are the user's
 * rules. Ones from before this date that don't read as status logs are kept as if explicit, so
 * they never age out. A fixed date, so notes saved since then follow the `explicit` flag alone.
 */
const LEGACY_CUTOFF = "2026-12-02T00:00:00.000Z";
/** How much of a note's text the brief shows. */
export const NOTE_BRIEF_TEXT_CHARS = 300;
/** The brief's whole notes section, in JSON characters. */
const NOTES_CHARS = 10_000;
/** Most omitted notes listed by id; the rest are counted. */
const NOTE_OMITTED_LIMIT = 25;
/** The omitted list's own budget, so naming them cannot blow the brief's cap. */
const NOTE_OMITTED_CHARS = 1_500;
/** Opening words of an omitted note, enough for the bot to recognise it. */
export const NOTE_OMITTED_TEXT_CHARS = 60;

const clip = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

/** Never ages out: the user's own rule, or a rule saved before `explicit` existed. */
export const ttlProtected = (note: BotNote): boolean =>
  note.explicit || (note.createdAt < LEGACY_CUTOFF && !isStatusNoteText(note.text));

/**
 * True when a note should age out of the brief: not protected, and neither changed nor cited
 * within the TTL. It stays in the Memory panel and `bot_recall`; only the brief drops it.
 */
export const noteIsStale = (note: BotNote, nowMs: number): boolean => {
  if (ttlProtected(note)) return false;
  const lastUsed = Math.max(
    Date.parse(note.updatedAt),
    note.lastCitedAt === null ? 0 : Date.parse(note.lastCitedAt),
  );
  return nowMs - lastUsed > NOTE_BRIEF_TTL_MS;
};

/**
 * Notes not merged away. A note whose merged note was forgotten counts again, so forgetting a
 * merge undoes it.
 */
export const activeNotes = (notes: ReadonlyArray<BotNote>): ReadonlyArray<BotNote> => {
  const ids = new Set(notes.map((note) => note.id));
  return notes.filter((note) => note.supersededBy === null || !ids.has(note.supersededBy));
};

/** Most worth reading first: the user's own rules, then cited, then recently changed. */
const rankBriefNotes = (notes: ReadonlyArray<BotNote>): ReadonlyArray<BotNote> =>
  notes.toSorted(
    (left, right) =>
      Number(right.explicit) - Number(left.explicit) ||
      right.citedCount - left.citedCount ||
      right.updatedAt.localeCompare(left.updatedAt),
  );

/** The notes a brief shows, and the ones it left out so the bot can merge or forget them. */
export const selectBriefNotes = (input: {
  readonly notes: ReadonlyArray<BotNote>;
  readonly nowIso: string;
  /** Only notes changed at or after this; merges are resolved against every note first. */
  readonly since?: string | null;
}): {
  readonly shown: ReadonlyArray<{
    readonly noteId: BotNote["id"];
    readonly text: string;
    readonly source: string;
    readonly citedCount: number;
  }>;
  readonly omittedNotes: ReadonlyArray<{ readonly noteId: BotNote["id"]; readonly text: string }>;
  readonly moreNotes: number;
} => {
  const nowMs = Date.parse(input.nowIso);
  const fresh: Array<BotNote> = [];
  const stale: Array<BotNote> = [];
  // A merged-away note leaves the brief; it stays in Memory and `bot_recall`.
  for (const note of activeNotes(input.notes)) {
    if (input.since != null && note.updatedAt < input.since) continue;
    (noteIsStale(note, nowMs) ? stale : fresh).push(note);
  }

  const shown: Array<{
    noteId: BotNote["id"];
    text: string;
    source: string;
    citedCount: number;
  }> = [];
  const omitted: Array<BotNote> = [...stale];
  let used = 0;
  for (const note of rankBriefNotes(fresh)) {
    const item = {
      noteId: note.id,
      text: clip(note.text, NOTE_BRIEF_TEXT_CHARS),
      source: note.source,
      citedCount: note.citedCount,
    };
    const size = JSON.stringify(item).length + 1;
    if (used + size > NOTES_CHARS) {
      omitted.push(note);
      continue;
    }
    used += size;
    shown.push(item);
  }

  const ranked = rankBriefNotes(omitted);
  const omittedNotes: Array<{ readonly noteId: BotNote["id"]; readonly text: string }> = [];
  let omittedUsed = 0;
  for (const note of ranked) {
    const item = { noteId: note.id, text: clip(note.text, NOTE_OMITTED_TEXT_CHARS) };
    const size = JSON.stringify(item).length + 1;
    if (omittedNotes.length >= NOTE_OMITTED_LIMIT || omittedUsed + size > NOTE_OMITTED_CHARS) break;
    omittedUsed += size;
    omittedNotes.push(item);
  }
  return { shown, omittedNotes, moreNotes: ranked.length };
};
