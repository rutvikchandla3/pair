import {
  BotId,
  BotNoteId,
  EnvironmentId,
  MemberId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type Bot,
  type BotNote,
  type BotsSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { BotMemoryPanel } from "./BotMemoryPanel";

const ENV = EnvironmentId.make("env-1");
const botId = BotId.make("bot-1");

const model = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
};

const bot: Bot = {
  id: botId,
  ownerId: MemberId.make("member:1"),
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
  homeProjectId: ProjectId.make("project:home"),
  paused: false,
  lastSeenAt: null,
  nextJobNumber: 1,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

const note = (id: string, text: string): BotNote => ({
  id: BotNoteId.make(id),
  botId,
  text,
  source: "From Chat",
  sourceJobId: null,
  citedCount: 0,
  lastCitedAt: null,
  explicit: false,
  supersededBy: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
});

const shown = note("note:shown", "Ship small changes");
const agedOut = note("note:aged-out", "An old status log");

const snapshot: BotsSnapshot = {
  bots: [bot],
  jobs: [],
  sessions: [],
  asks: [],
  notes: [shown, agedOut],
  briefNoteIds: [shown.id],
  events: [],
  revision: 0,
};

describe("BotMemoryPanel", () => {
  it("marks only the notes the brief left out", async () => {
    // The panel has no links or navigation, so it does not need a router.
    await using screen = await render(
      <BotMemoryPanel environmentId={ENV} bot={bot} snapshot={snapshot} onClose={() => {}} />,
      { router: false },
    );

    await expect.element(screen.getByText("Ship small changes")).toBeVisible();
    await expect.element(screen.getByText("Not in brief")).toBeVisible();
    expect(screen.getByText("Not in brief").elements()).toHaveLength(1);
  });
});
