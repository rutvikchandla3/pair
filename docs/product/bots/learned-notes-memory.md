# Bounding the bot's learned notes

Status: design note (research + recommendation). Not yet implemented.

A bot's `bot_learn` notes grow without limit and every `bot_brief` ships a slice of them. This note
maps how that works today, measures a real bot, surveys how other agents bound memory, and recommends
a small first change.

## The problem

A bot on this machine (the "Chief of staff" bot) held **183 notes** when measured on 1 Dec.
`bot_brief` injects about **33** of them (`notesChars` 10,000 / 300 chars per note) and reports
`moreNotes: 150`. Almost all are one-off status logs — dated Slack/ask roundups and stale PR/session
state — not durable rules. The bot's own note says it best: *"1 Dec 06:34 UTC: Pair Cloud dropped
again and was back by 06:34 UTC; told the user."* Nothing expires, and no pass merges or supersedes.

## How it works today

### Storage

- Table `bot_notes` in `apps/server/src/persistence/Migrations/107_Bots.ts`: `id`, `bot_id`,
  `data_json`, `created_at`. The whole note lives in `data_json`; only `bot_id` is indexed.
- `apps/server/src/bots/BotStore.ts` reads/writes it: `listNotes` (`ORDER BY created_at`),
  `upsertNote`, `deleteNote`.
- The note shape is in `packages/contracts/src/bots.ts` (`BotNote`): `text`, `source`,
  `sourceJobId`, `citedCount`, `createdAt`, `updatedAt`.

### Writing

- `bot_learn` → `apps/server/src/mcp/toolkits/bots/handlers.ts` → `BotService.addNote` →
  `appendNote` in `apps/server/src/bots/BotService.ts`.
- `NOTE_MAX_CHARS = 300`; `cite` counts start at 0.
- `source` is free text. The only defaults are `"From Chat"` and
  `` `From your reply about ${job.title}` `` (`handlers.ts`); the bot may pass `source` itself, which
  is where `"Triage reply-style profile, 29 Nov"` and `"Review pair-fe #178/#185, 30 Nov"` come from.
  There is no `source` enum and no per-source retention.
- Dedup is exact only: `noteKey` lowercases and collapses whitespace, and an identical note returns
  the existing `noteId`. Near-duplicates and superseded rules are kept.
- `NOTE_SOFT_LIMIT = 200`: past it, `bot_learn` still saves but returns `overLimit: true`, telling
  the bot to merge or forget. Nothing enforces the cap.
- `bot_forget` (`forgetNote`) deletes a note. The user can edit or delete from the Memory panel
  (`apps/web/src/components/bots/BotMemoryPanel.tsx`, via `ws.ts` `bots.updateNote` /
  `bots.deleteNote`). `updateNote` bumps `updatedAt`; `citeNote` deliberately does not.

### Reading

- `bot_brief` → `loadBrief` / `composeBrief` in `apps/server/src/bots/botBrief.ts`. Notes are
  filtered by `updatedAt >= since`, sorted by **`citedCount` desc, then `updatedAt` desc**, clipped
  to 300 chars, and packed into the 10,000-char `notesChars` budget by `withinBudget`. `moreNotes`
  is the remainder. So the always-injected slice is bounded, but the store is not.
- `bot_recall` → `loadRecall` in `apps/server/src/bots/botRecall.ts` searches **all** notes plus
  chat, jobs and answered Asks (quality then recency, limit 8). Old notes stay reachable; they just
  fall out of the brief.
- `citedCount` rises only when the bot answers a session request citing a note
  (`bot_session_respond` → `citeNote`, `handlers.ts`). It is a ranking signal, not a validity one.
- Nothing expires, decays, merges or supersedes. There is no "last cited" time, only a count.

### Measurement (read-only, `~/.pair-app/userdata/statev2.sqlite`)

Bot `bot:db5ba189-68b6-4465-ab75-65f161fab680`:

| Metric | Value |
| --- | --- |
| Notes | 183 |
| `citedCount == 0` | 183 (all) |
| Created range | 2026-11-18 → 2026-12-01 (~13 days; ~14 notes/day) |
| Sources | `From Chat` 100, `Chat` 47, `Triage` 11, `Triage reply-style profile, <date>` 22, `Triage style profile` 1, one job review, one Ask reply |
| Shown in brief / `moreNotes` | ~33 / 150 |

Classifying the 183 texts (note granularity, regex heuristics for dated prefixes, UTC/IST stamps,
`ask:` ids, "told the user", PR/job status words):

- **~63 durable-rule-shaped** — imperative, reusable rules and reply-style preferences (31 start
  `Reply style:`).
- **~76 explicit episodic/status logs** — dated roundups ("27 Nov 13:00 IST triage: …"), cloud-drop
  and ask-list logs.
- **~44 one-off facts/state** — specific session ids, PR status snapshots, machine quirks; many
  already stale a day later.

So roughly **60 durable rules versus ~120 episodic or soon-stale entries**, and every note has zero
citations. The 33-note brief is mostly filled by whichever notes happen to be newest.

## How other agents bound memory

| System | Tiers | Injected size | Consolidation | Decay / expiry | Retrieval | Curator |
| --- | --- | --- | --- | --- | --- | --- |
| Hermes Agent (Nous) | `MEMORY.md` + `USER.md` | Hard: 2,200 + 1,375 chars | Agent consolidates when a write overflows (tool errors) | None; removal is manual | Both injected at session start; `session_search` for gaps | Agent |
| OpenClaw | instructions / curated core / episodic daily notes / prospective | Curated core budgeted, loaded at session start | Background "dreaming" (light→REM→deep) promotes episodic→core | Recency decay in ranking; supersession keys | Hybrid BM25+vector, importance, MMR; episodic search-only | Background job (+ user edits) |
| OpenBot / OpenBots | one pool; `fact` / `observation` / `pinned` | "Essential" entries injected; rest searchable, capped by text limit | "Memory Bot" learns and merges topics; `invalidatedAt` keeps history | Invalidated, never deleted | Search over active entries, access-scoped | Agent ("memory Bot") + user |
| Letta / MemGPT | core blocks / recall / archival | Core blocks pinned in context | Sleep-time agents / rewriting blocks | None; archival is effectively unlimited | Core pinned; recall and archival searched on demand | Agent + developer |
| Mem0 | single store | none by default | "Dream": merge, supersede, synthesize (background) | Superseded hidden from `latest_only`; nothing deleted | Hybrid search, injected per call | Background job + dashboard review |
| Claude Code | `CLAUDE.md` (human) + auto memory | `MEMORY.md` first 200 lines / 25 KB | Warns Claude to shorten/merge stale entries near the limit | None; user deletes; excluded from transcript retention | `MEMORY.md` at start; topic files on demand | Agent + user (`/memory`) |
| ChatGPT | saved memories + dreaming + summary | summary page, not a fixed count | Dreaming synthesizes from chat history | Synthesis handles staleness | Retrieved per turn | Model + user (correct/dismiss) |
| Cursor | Rules / instruction files | project rules | — | — | loaded per session | Human (Memories removed) |

### Hermes Agent (Nous Research)

Two files, `MEMORY.md` (2,200 chars) and `USER.md` (1,375 chars), under `~/.hermes/memories/`,
injected as a frozen snapshot at session start. The agent self-manages with an `add` / `patch` /
`remove` tool. There is **no auto-compaction**: a write that would exceed the cap returns an error,
and the agent must free room in the same turn. The design treats the session boundary as the curation
moment; `session_search` covers what memory dropped. External providers (Mem0, Supermemory, …) can
add cross-session recall beyond the two files.
Sources: `hermes-agent.nousresearch.com/docs/user-guide/features/memory`, `.../memory-providers`.

### OpenClaw

Four tiers: **instructions** (`AGENTS.md`, human-only), **curated core** (`MEMORY.md`, `USER.md`;
budgeted, loaded at session start), **episodic** (`memory/YYYY-MM-DD.md`; search-only), and
**prospective** (intents/cron). A background **dreaming** pass (light → REM → deep) scores candidates
and promotes episodic material into the curated core; the model returns add/merge/supersede
*operations*, and the writer applies them within a prior-entry loss limit and the core's bootstrap
budget. Entries carry provenance and a supersession key so newer facts replace older ones; recalled
content is marked so it is never re-extracted. Search is hybrid BM25 + vector with recency decay,
importance and MMR; `DREAMS.md` is a review log.
Sources: `docs.openclaw.ai/concepts/memory-architecture`, `.../memory`, `.../dreaming`,
`.../memory-builtin`.

### OpenBot / OpenBots (the "openbots" project)

One memory pool per bot; entries are layered `fact` / `observation` / `pinned`, with access-scoped
tags set by the server (a model cannot widen visibility). The product choice is "essential or
searchable": essential entries are injected, the rest are searched. A helper **memory Bot** learns
from a `confide` tool and curates topics; entries are never deleted, only marked `invalidatedAt`.
`learningContext` passes the first 300 valid entries, and input is rewritten with only the entries
that fit the text limit.
Source: `docs.openbot.build/developers/memory/`.

*(OpenClaw and OpenBot are separate projects; both are covered because "openbots" is ambiguous.)*

### Letta / MemGPT

Two broad tiers: the active context and external storage. **Core memory blocks** are pinned and
agent-editable (persona, user preferences). **Recall memory** is conversation/event history;
**archival memory** is a semantic vector store, effectively unlimited, agent-immutable by default
(developers edit via SDK), searched on demand with `archival_memory_search`. The docs are explicit:
don't put frequently changing state in archival; that belongs in blocks.
Sources: `docs.letta.com/v1-sdk/memory/archival-memory`, the MemGPT paper.

### Mem0

A managed layer: retrieve → enrich → store, with `search()` and `add()`. The current algorithm is
single-pass, **ADD-only** (nothing is overwritten), with hash dedup and `linked_memory_ids` for
related facts. The **Dream** background pass adds merge (older marked `merged`, hidden from search by
default), supersede (older marked `superseded`, still searchable via `latest_only=false`), and
synthesize (recurring, multiply-observed behavior becomes a summary; single observations are not).
Nothing is deleted; changes are reviewable in a dashboard; `immutable` / `exclude_from_dream` opt
outs.
Sources: `docs.mem0.ai/core-concepts/how-it-works`, `mem0.ai/blog/dream-background-memory-consolidation-for-ai-agents`,
`docs.mem0.ai/migration/platform-v2-to-v3`.

### Claude Code, ChatGPT, Cursor

- **Claude Code** separates human `CLAUDE.md` instructions from Claude-written auto memory. The first
  200 lines or 25 KB of `MEMORY.md` load at session start; detail moves to topic files read on
  demand. Near the limit Claude Code prompts Claude to shorten and merge; over it, the write still
  succeeds but the tail is dropped next load and an error tells Claude to rewrite the index. `/memory`
  lets the user inspect, edit and delete. (`code.claude.com/docs/en/memory`)
- **ChatGPT** pairs explicit saved memories with **dreaming**, which synthesizes from chat history in
  the background to fight staleness, surfaced in a reviewable memory summary the user can correct or
  dismiss. (`openai.com/index/chatgpt-memory-dreaming/`)
- **Cursor** shipped per-project Memories in 1.0, made them GA with user approval in 1.2, and later
  **removed the feature**, leaving Rules and project instruction files. (`cursor.com/changelog/1-0`,
  `.../1-2`, `cursorhq.ai` guide)

### What the field agrees on

1. Bound the **always-injected** tier hard; it is a budget, not a store.
2. Separate durable rules from episodic logs; episodic stays searchable, not injected.
3. Consolidate off the hot path (background pass or a forced overflow), never silently delete.
4. Ranking uses citations/importance plus recency decay, not insertion order.
5. The user can see, edit and delete, and consolidation is reviewable.

## Recommendation

Three options:

**A. Bound the injection and stop filing status as memory (small, boring).** Keep the existing
10,000-char / ~30-note injected window, but make "durable rule" the contract for a note: strengthen
`bot_learn`'s description and the persona to forbid dated status logs, and route those to the job
history that already exists (`bot_events`) and `bot_recall`. Rank the injected slice by
`citedCount` then recency (already the case) and add a soft TTL so never-cited notes leave the
injected window while staying in Memory and `bot_recall`. No schema or UI change.

**B. TTL + background consolidation (more machinery).** A scheduled pass on a cheap model merges
near-duplicate notes and supersedes stale ones. Unlocks real dedup but adds a scheduler, model spend,
and a provenance/supersession model — and needs its own review surface so it doesn't silently
rewrite the user's memory.

**C. Two-tier memory (right long-term, big diff).** Split `BotNote` into durable *rules* (capped,
injected) and episodic *events* (search-only, auto-expired), with `kind` in the contract, a
migration, and Memory-panel grouping. Clean model, but touches contracts, server, web and mobile.

**Pick A now, defer C until it is measured as necessary.** It removes the growth driver — status logs
masquerading as rules — without new machinery, and keeps the diff small. Concretely:

1. **Keep the hard injected cap.** The always-injected notes section stays bounded at
   `notesChars`; state that a note is a durable rule and not a place for status.
2. **Separate durable from episodic at write time.** Tighten `bot_learn`'s tool description and the
   persona so dated/status text is not saved as a note; status lives in job reports and the timeline,
   and stays recallable. (Optional enforcement: reject a note whose text starts with a date/time
   prefix and point the bot at the job history — see product questions.)
3. **Rank by citations and recency.** Already implemented; add a soft TTL so a never-cited note older
   than ~30 days drops out of the injected window but stays in Memory and `bot_recall`. No deletion.
4. **Use the existing soft limit harder.** Lower/report `NOTE_SOFT_LIMIT` so the brief tells the bot
   which notes are *not* shown, giving it a concrete merge/forget target instead of a bare
   `overLimit`.
5. **No silent deletion, no new UI in this change.** The Memory panel keeps every note; archived
   notes remain editable and forgettable. Consolidation (option B) or the two-tier split (option C)
   are follow-ups if growth continues after step 2.

### Product questions (need a human answer)

1. **May notes leave the brief?** Recommended: a note can fall out of the always-injected window
   (still in Memory and `bot_recall`), but is never deleted without the user or bot acting. Is that
   acceptable, or must every note stay in the brief forever?
2. **Memory-panel changes.** Should it show a count / "not in brief" state or an archived section so
   the user can see what the bot no longer reads every turn? This is user-visible copy and layout.
3. **Reject or accept status logs?** Should `bot_learn` refuse a dated status note (the bot sees an
   error and must save a rule instead), or accept it and file it as an event? This changes what the
   bot says and how the timeline reads.
4. **Spend on consolidation?** A background merge pass costs model tokens. Is that wanted, or is the
   write-time fix enough for now?
5. **Hard cap semantics.** May `bot_learn` refuse saves past a hard cap, or must saving never be
   refused (today's `NOTE_SOFT_LIMIT` behavior)?
