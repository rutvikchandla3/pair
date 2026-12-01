import { type BotJobId, BotsError, OrchestratorMcpFailure } from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { loadBrief } from "../../../bots/botBrief.ts";
import { isStatusNoteText } from "../../../bots/botNoteText.ts";
import { loadRecall } from "../../../bots/botRecall.ts";
import * as BotSessions from "../../../bots/BotSessions.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { BotsToolkit } from "./tools.ts";

const accessDenied = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "These tools are only for a bot's home thread.",
});

/** The scope already decided whether this is a bot's home thread; the refusal is a backstop. */
const resolveBotId = Effect.fn("bots.resolveBotId")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const botId = scope.bot?.botId;
  if (botId !== undefined) return botId;
  return yield* accessDenied;
});

const botsFailure = (error: BotsError): OrchestratorMcpFailure => {
  switch (error.reason) {
    case "not-found":
      return new OrchestratorMcpFailure({ code: "task_not_found", message: error.message });
    case "invalid-request":
    case "already-answered":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "cloud-only":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "unavailable":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const HERE = "this machine";

const mapError = <A, R>(effect: Effect.Effect<A, BotsError, R>) =>
  effect.pipe(Effect.mapError(botsFailure));

export const layer = McpToolAccess.toLayer(BotsToolkit, {
  bot_brief: McpToolAccess.reads((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      return yield* mapError(loadBrief(botId, { since: params.since ?? null }));
    }),
  ),

  bot_job_create: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const bots = yield* BotService.BotService;
      const projects = yield* ProjectService.ProjectService;
      if (params.projectId !== undefined) {
        const project = yield* projects
          .getById(params.projectId)
          .pipe(Effect.mapError(() => unavailable()));
        if (Option.isNone(project)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "That project was not found. Leave out projectId for work outside any project.",
          });
        }
      }
      const job = yield* mapError(
        bots.createJobForBot(botId, {
          title: params.title,
          request: params.request,
          ...(params.projectId === undefined ? {} : { projectId: params.projectId }),
        }),
      );
      return { jobId: job.id, title: job.title };
    }),
  ),

  bot_job_update: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const bots = yield* BotService.BotService;
      if (params.status === "done" && params.report === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Finishing a job needs a report.",
        });
      }
      const report =
        params.report === undefined
          ? undefined
          : {
              changed: params.report.changed,
              evidence: params.report.evidence,
              openQuestions: params.report.openQuestions,
              next:
                params.report.next === undefined
                  ? null
                  : {
                      text: params.report.next.text,
                      suggestedRequest: params.report.next.suggestedRequest ?? null,
                    },
            };
      return yield* mapError(
        bots.updateJob(botId, params.jobId, {
          ...(params.headline === undefined ? {} : { headline: params.headline }),
          ...(params.title === undefined ? {} : { title: params.title }),
          ...(params.status === undefined ? {} : { status: params.status }),
          ...(params.archived === undefined ? {} : { archived: params.archived }),
          ...(report === undefined ? {} : { report }),
        }),
      );
    }),
  ),

  bot_start_session: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const sessions = yield* BotSessions.BotSessions;
      const session = yield* mapError(
        sessions.start(botId, {
          jobId: params.jobId,
          projectId: params.projectId,
          role: params.role,
          title: params.title,
          task: params.task,
          cloud: params.cloud,
          modelSelection: params.modelSelection,
          attachments: params.attachments,
        }),
      );
      return {
        threadId: session.threadId,
        link: formatThreadLink(
          {
            environmentId: session.cloud?.environmentId ?? scope.environmentId,
            threadId: session.threadId,
          },
          session.title,
        ),
        where: session.cloud?.label ?? HERE,
        ...(session.cloud === undefined ? {} : { environmentId: session.cloud.environmentId }),
        ...(session.modelSelection === undefined ? {} : { modelSelection: session.modelSelection }),
      };
    }),
  ),

  bot_session_message: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const sessions = yield* BotSessions.BotSessions;
      yield* mapError(
        sessions.message(botId, params.threadId, params.text, params.attachments ?? []),
      );
      return { ok: true as const };
    }),
  ),

  bot_session_reclaim: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const sessions = yield* BotSessions.BotSessions;
      yield* mapError(sessions.reclaim(botId, params.threadId));
      return { ok: true as const };
    }),
  ),

  bot_session_respond: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const bots = yield* BotService.BotService;
      const sessions = yield* BotSessions.BotSessions;
      yield* mapError(
        sessions.respond(botId, {
          threadId: params.threadId,
          requestId: params.requestId,
          ...(params.decision === undefined ? {} : { decision: params.decision }),
          ...(params.answers === undefined ? {} : { answers: params.answers }),
          ...(params.feedback === undefined ? {} : { feedback: params.feedback }),
        }),
      );
      const session = Option.getOrNull(yield* mapError(bots.sessionForThread(params.threadId)));
      if (session !== null) {
        yield* mapError(
          bots.addEvent({
            botId,
            jobId: session.jobId,
            kind: "decision",
            text: params.answer,
            sessionThreadId: params.threadId,
            decision: {
              sessionTitle: session.title,
              question: params.question,
              answer: params.answer,
              cite: params.cite,
              noteId: params.noteId ?? null,
              requestId: params.requestId,
              correction: null,
            },
          }),
        );
        if (params.noteId !== undefined) yield* mapError(bots.citeNote(params.noteId));
      }
      return { ok: true as const };
    }),
  ),

  bot_ask: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const bots = yield* BotService.BotService;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const homeThreadId = scope.thread?.threadId;
      const shell =
        homeThreadId === undefined
          ? null
          : yield* threads.getThreadShell(homeThreadId).pipe(Effect.orElseSucceed(() => null));
      if (params.options.length > 3) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "An Ask takes at most three suggested answers.",
        });
      }
      if (params.pick !== undefined && !params.options.includes(params.pick)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "pick must be one of options.",
        });
      }
      const ask = yield* mapError(
        bots.createAsk(botId, {
          jobId: params.jobId ?? null,
          question: params.question,
          why: params.why,
          options: params.options,
          pick: params.pick ?? null,
          homeRunId: shell?.activeRunId ?? null,
        }),
      );
      return { askId: ask.id };
    }),
  ),

  bot_ask_resolve: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const bots = yield* BotService.BotService;
      const snapshot = yield* mapError(bots.snapshotForBot(botId));
      const resolved = yield* mapError(
        bots.resolveAsk(botId, params.askId, {
          answerKind: params.decidedByYou ? "bot-decides" : "text",
          answer: params.answer,
        }),
      );
      if (params.decidedByYou) {
        const bot = snapshot.bots[0];
        const job =
          resolved.jobId === null
            ? undefined
            : snapshot.jobs.find((candidate) => candidate.id === resolved.jobId);
        yield* mapError(
          bots.addEvent({
            botId,
            jobId: resolved.jobId,
            kind: "decision",
            text: params.answer,
            sessionThreadId: null,
            decision: {
              sessionTitle: job?.title ?? "",
              question: resolved.question,
              answer: params.answer,
              cite: `You let ${bot?.name ?? "the bot"} decide`,
              noteId: null,
              requestId: null,
              correction: null,
            },
          }),
        );
      }
      return { ok: true as const };
    }),
  ),

  bot_learn: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const bots = yield* BotService.BotService;
      const snapshot = yield* mapError(bots.snapshotForBot(botId));
      const ask =
        params.askId === undefined
          ? undefined
          : snapshot.asks.find((candidate) => candidate.id === params.askId);
      const sourceJobId: BotJobId | null = ask?.jobId ?? null;
      const job =
        sourceJobId === null
          ? undefined
          : snapshot.jobs.find((candidate) => candidate.id === sourceJobId);
      const source =
        params.source ?? (job === undefined ? "From Chat" : `From your reply about ${job.title}`);
      // Status text is accepted, but it belongs in job history; the user's own rule always saves.
      if (params.explicit !== true && isStatusNoteText(params.text)) {
        yield* mapError(
          bots.addEvent({ botId, jobId: sourceJobId, kind: "info", text: params.text }),
        );
        return { filedAsHistory: true as const };
      }
      const note = yield* mapError(
        bots.addNote(botId, {
          text: params.text,
          source,
          sourceJobId,
          explicit: params.explicit ?? false,
          ...(params.askId === undefined ? {} : { askId: params.askId }),
        }),
      );
      const known = snapshot.notes.some((candidate) => candidate.id === note.id);
      const count = snapshot.notes.length + (known ? 0 : 1);
      return count > BotService.NOTE_SOFT_LIMIT
        ? { noteId: note.id, overLimit: true as const }
        : { noteId: note.id };
    }),
  ),

  bot_recall: McpToolAccess.reads((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      return yield* mapError(loadRecall(botId, params.query, params.limit ?? 8));
    }),
  ),

  bot_forget: McpToolAccess.writes((params) =>
    Effect.gen(function* () {
      const botId = yield* resolveBotId();
      const bots = yield* BotService.BotService;
      const note = yield* mapError(bots.forgetNote(botId, params.noteId));
      return { forgotten: true as const, text: note.text };
    }),
  ),
});
