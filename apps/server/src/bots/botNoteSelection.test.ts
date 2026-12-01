import { BotId, BotNoteId, type BotNote } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { NOTE_OMITTED_TEXT_CHARS, noteIsStale, selectBriefNotes } from "./botNoteSelection.ts";

const now = "2026-12-01T00:00:00.000Z";

const note = (overrides: Partial<BotNote> & Pick<BotNote, "id" | "updatedAt">): BotNote => ({
  botId: BotId.make("bot:one"),
  text: "A durable rule",
  source: "From Chat",
  sourceJobId: null,
  citedCount: 0,
  lastCitedAt: null,
  explicit: false,
  supersededBy: null,
  createdAt: overrides.updatedAt,
  ...overrides,
});

describe("noteIsStale", () => {
  it("ages out a never-cited note past the TTL, and protects the rest", () => {
    const old = "2026-08-01T00:00:00.000Z";
    expect(
      noteIsStale(note({ id: BotNoteId.make("note:old"), updatedAt: old }), Date.parse(now)),
    ).toBe(true);
    // The user's own rule never ages out.
    expect(
      noteIsStale(
        note({ id: BotNoteId.make("note:explicit"), updatedAt: old, explicit: true }),
        Date.parse(now),
      ),
    ).toBe(false);
    // A cited note stays, however old.
    expect(
      noteIsStale(
        note({ id: BotNoteId.make("note:cited"), updatedAt: old, citedCount: 2 }),
        Date.parse(now),
      ),
    ).toBe(false);
    expect(
      noteIsStale(
        note({ id: BotNoteId.make("note:recently-cited"), updatedAt: old, lastCitedAt: now }),
        Date.parse(now),
      ),
    ).toBe(false);
    // Recent notes stay.
    expect(
      noteIsStale(note({ id: BotNoteId.make("note:fresh"), updatedAt: now }), Date.parse(now)),
    ).toBe(false);
  });
});

describe("selectBriefNotes", () => {
  it("shows fresh notes, lists the aged-out ones to merge or forget, and counts them", () => {
    const stale = note({
      id: BotNoteId.make("note:stale"),
      updatedAt: "2026-08-01T00:00:00.000Z",
      text: "1 Dec: cloud dropped",
    });
    const fresh = note({
      id: BotNoteId.make("note:fresh"),
      updatedAt: now,
      text: "Ship small changes",
    });
    const selected = selectBriefNotes({ notes: [stale, fresh], nowIso: now });

    expect(selected.shown.map((entry) => entry.noteId)).toEqual(["note:fresh"]);
    expect(selected.omittedNotes).toEqual([{ noteId: "note:stale", text: "1 Dec: cloud dropped" }]);
    expect(selected.moreNotes).toBe(1);
  });

  it("ranks the user's rules, then cited notes, first and lists the ones the budget left out", () => {
    const notes = [
      note({ id: BotNoteId.make("note:plain"), updatedAt: now, citedCount: 0 }),
      note({ id: BotNoteId.make("note:cited"), updatedAt: now, citedCount: 3 }),
      note({
        id: BotNoteId.make("note:explicit"),
        updatedAt: "2026-01-01T00:00:00.000Z",
        explicit: true,
      }),
    ];
    const selected = selectBriefNotes({ notes, nowIso: now });
    expect(selected.shown.map((entry) => entry.noteId)).toEqual([
      "note:explicit",
      "note:cited",
      "note:plain",
    ]);
    expect(selected.moreNotes).toBe(0);
  });

  it("never returns a merged-away note to the brief, and does not list it", () => {
    const keeper = note({ id: BotNoteId.make("note:keeper"), updatedAt: now });
    const merged = note({
      id: BotNoteId.make("note:merged"),
      updatedAt: now,
      supersededBy: BotNoteId.make("note:keeper"),
    });
    const selected = selectBriefNotes({ notes: [merged, keeper], nowIso: now });
    expect(selected.shown.map((entry) => entry.noteId)).toEqual(["note:keeper"]);
    expect(selected.omittedNotes).toEqual([]);
    expect(selected.moreNotes).toBe(0);
    // A brief since the merge still knows the original was merged away.
    const olderKeeper = { ...keeper, updatedAt: "2026-11-30T00:00:00.000Z" };
    const since = selectBriefNotes({ notes: [merged, olderKeeper], nowIso: now, since: now });
    expect(since.shown).toEqual([]);
    // Forgetting the merged note undoes the merge.
    const orphan = selectBriefNotes({ notes: [merged], nowIso: now });
    expect(orphan.shown.map((entry) => entry.noteId)).toEqual(["note:merged"]);
  });

  it("caps each omitted note's text to its opening words", () => {
    const long = note({
      id: BotNoteId.make("note:long"),
      updatedAt: "2026-08-01T00:00:00.000Z",
      text: "x".repeat(200),
    });
    const selected = selectBriefNotes({ notes: [long], nowIso: now });
    expect(selected.omittedNotes[0]?.text.length).toBe(NOTE_OMITTED_TEXT_CHARS);
    expect(selected.omittedNotes[0]?.text.endsWith("…")).toBe(true);
  });
});
