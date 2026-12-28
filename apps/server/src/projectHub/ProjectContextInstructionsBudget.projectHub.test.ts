// oxlint-disable effecttsgo/node-builtin-import -- isolated temp directory per test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_HUB_INSTRUCTIONS_SOFT_HYGIENE_CHARS } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

const makeLayer = () =>
  ProjectHubLayer.layerTest(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-instr-budget-")),
  ).pipe(
    Layer.provideMerge(ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    Layer.provideMerge(NodeServices.layer),
  );

const failureText = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? String(exit.cause) : "";

const extractInstructionsBody = (ctx: string): string => {
  const start = ctx.indexOf("### Instructions (INSTRUCTIONS.md");
  expect(start).toBeGreaterThan(-1);
  const bodyStart = ctx.indexOf("\n", start) + 1;
  const nextSection = ctx.indexOf("\n\n### ", bodyStart);
  return nextSection === -1
    ? ctx.slice(bodyStart, ctx.lastIndexOf("\n</t3_project_context>"))
    : ctx.slice(bodyStart, nextSection);
};

it.effect(
  "injects full 25,000+ char INSTRUCTIONS.md verbatim on turn 1 / omitted session while keeping non-instructions context bounded",
  () =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

      const projectId = ProjectId.make("proj-full-instr-25k");
      const coordId = ThreadId.make("thread:full-instr-coord");

      yield* projects.apply({
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-12-24T00:00:00.000Z",
        sequence: 1,
        eventId: EventId.make("evt-proj-full-instr"),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Hub",
          workspaceRoot: "/work/t3code",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
          trackedFolders: [
            { name: "web", path: "/work/web" },
            { name: "mobile", path: "/work/mobile" },
          ],
        },
      });

      yield* hub.enable({
        projectId,
        goal: `Evolve Project Hub reliably across surfaces. ${"G".repeat(500)}`,
        createCoordinatorThread: false,
      });
      yield* config.updateExisting({
        projectId,
        coordinatorThreadId: coordId,
        workerModelPreferences: {
          implementation: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "high" }],
          },
          review: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "high" }],
          },
        },
      });

      const seededInstr = yield* memory.read(projectId, "INSTRUCTIONS.md");
      const hugeInstructions = [
        "# Standing Rules",
        "HEAD_RULE_MARKER",
        "## Section 1",
        "Rule body text. ".repeat(850),
        "## Section 2",
        "More standing rules and GPU caps. ".repeat(450),
        "## Promoted Laws",
        "- **Law 1:** Keep diffs minimal.",
        "- **Law 2:** TAIL_PROMOTED_LAW_MARKER",
      ].join("\n");
      expect(hugeInstructions.length).toBeGreaterThan(25_000);

      const written = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: hugeInstructions,
        expectedRevision: seededInstr.revision,
        actorKind: "user",
      });

      const seededMem = yield* memory.read(projectId, "MEMORY.md");
      yield* memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: `# Memory Index\n${"Memory line. ".repeat(300)}\n`,
        expectedRevision: seededMem.revision,
        actorKind: "coordinator",
      });
      yield* artifacts.publish({
        projectId,
        slug: "launch-plan",
        title: "Launch Plan",
        kind: "markdown",
        pinned: true,
        content: "# Plan",
      });
      yield* board.createTask({
        projectId,
        title: "Remote build check",
        targetEnvironmentId: EnvironmentId.make("env-remote-mac"),
      });

      const result = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId: coordId,
      });
      expect(result.fullInstructionsRevision).toBe(written.revision);
      expect(extractInstructionsBody(result.text)).toBe(hugeInstructions);
      expect(result.text).toContain("HEAD_RULE_MARKER");
      expect(result.text).toContain("TAIL_PROMOTED_LAW_MARKER");
      expect(result.text).toContain("### Workspace Repositories");
      expect(result.text).toContain("### Preferred Worker Models");
      expect(result.text).toContain("### Review Policy");
      expect(result.text).toContain("`launch-plan`");
      expect(result.text).toContain("### Project Board Summary");

      // Non-instructions portion stays bounded within MAX_CONTEXT_CHARS.
      const nonInstructionsLen = result.text.length - hugeInstructions.length;
      expect(nonInstructionsLen).toBeLessThanOrEqual(ProjectContextBuilder.MAX_CONTEXT_CHARS);

      // Also verify 25k+ INSTRUCTIONS.md without `## Promoted Laws` is injected completely verbatim.
      const plainHuge = `# Plain Rules\n${"P".repeat(26_000)}\nPLAIN_TAIL_MARKER`;
      const writtenPlain = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: plainHuge,
        expectedRevision: written.revision,
        actorKind: "user",
      });
      const plainResult = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId: coordId,
      });
      expect(plainResult.fullInstructionsRevision).toBe(writtenPlain.revision);
      expect(extractInstructionsBody(plainResult.text)).toBe(plainHuge);
      expect(plainResult.text).toContain("PLAIN_TAIL_MARKER");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "emits 1-line stub on subsequent unchanged session turns and re-injects full INSTRUCTIONS.md on rev, compaction, session switch, rollback, or unaccepted turns",
  () =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

      const projectId = ProjectId.make("proj-session-stub");
      const threadId = ThreadId.make("thread:session-stub");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const seeded = yield* memory.read(projectId, "INSTRUCTIONS.md");
      const fullV2 = `# Session Rules\n${"Rule line.\n".repeat(400)}END_V2_SENTINEL`;
      const v2 = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: fullV2,
        expectedRevision: seeded.revision,
        actorKind: "user",
      });

      const run1Id = RunId.make("run-session-1");
      const run2Id = RunId.make("run-session-2");
      const activeRuns = new Set<RunId>([run1Id]);
      const baseSession = {
        providerThreadId: "prov-thread-1",
        nativeThreadId: "native-1",
        lastCompactionId: null as string | null,
        isDeliveredRunActive: (deliveredRunId: RunId) =>
          Effect.succeed(activeRuns.has(deliveredRunId)),
      };

      // Turn 1: full injection.
      const turn1 = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: baseSession,
      });
      expect(turn1.fullInstructionsRevision).toBe(v2.revision);
      expect(extractInstructionsBody(turn1.text)).toBe(fullV2);

      // Unaccepted turn (markInstructionsDelivered NOT called): retry still injects full.
      const retryBeforeAccept = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: baseSession,
      });
      expect(retryBeforeAccept.fullInstructionsRevision).toBe(v2.revision);
      expect(extractInstructionsBody(retryBeforeAccept.text)).toBe(fullV2);

      // Mark delivered after acceptance.
      yield* contextBuilder.markInstructionsDelivered({
        threadId,
        providerThreadId: "prov-thread-1",
        nativeThreadId: "native-1",
        revision: v2.revision,
        lastCompactionId: null,
        deliveredRunId: run1Id,
      });

      // Turn 2 on same session with active delivering run: emits exact 1-line stub and fits MAX_CONTEXT_CHARS.
      const turn2 = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: baseSession,
      });
      expect(turn2.fullInstructionsRevision).toBeNull();
      expect(turn2.text.length).toBeLessThanOrEqual(ProjectContextBuilder.MAX_CONTEXT_CHARS);
      expect(extractInstructionsBody(turn2.text)).toBe(
        'Unchanged since full injection earlier in this session (read anytime via `project_memory` `action: "read"`, `relPath: "INSTRUCTIONS.md"`).',
      );
      expect(turn2.text).not.toContain("END_V2_SENTINEL");

      // Rollback / fresh turn (`isDeliveredRunActive` returns false): deletes stale cache and re-injects full.
      const afterRollback = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: {
          ...baseSession,
          isDeliveredRunActive: () => Effect.succeed(false),
        },
      });
      expect(afterRollback.fullInstructionsRevision).toBe(v2.revision);
      expect(extractInstructionsBody(afterRollback.text)).toBe(fullV2);

      // Stale entry was deleted above, so even if isDeliveredRunActive later returns true, it must still inject full until re-marked.
      const afterStaleEviction = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: baseSession,
      });
      expect(afterStaleEviction.fullInstructionsRevision).toBe(v2.revision);

      // Re-mark delivered for remaining checks.
      yield* contextBuilder.markInstructionsDelivered({
        threadId,
        providerThreadId: "prov-thread-1",
        nativeThreadId: "native-1",
        revision: v2.revision,
        lastCompactionId: null,
        deliveredRunId: run1Id,
      });

      // Null nativeThreadId: re-injects full.
      const nullNative = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: {
          ...baseSession,
          nativeThreadId: null,
        },
      });
      expect(nullNative.fullInstructionsRevision).toBe(v2.revision);
      expect(extractInstructionsBody(nullNative.text)).toBe(fullV2);

      // Native session switch: re-injects full.
      const nativeSwitch = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: {
          ...baseSession,
          nativeThreadId: "native-2",
        },
      });
      expect(nativeSwitch.fullInstructionsRevision).toBe(v2.revision);
      expect(extractInstructionsBody(nativeSwitch.text)).toBe(fullV2);

      // Provider thread switch: re-injects full.
      const providerSwitch = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: {
          ...baseSession,
          providerThreadId: "prov-thread-2",
        },
      });
      expect(providerSwitch.fullInstructionsRevision).toBe(v2.revision);
      expect(extractInstructionsBody(providerSwitch.text)).toBe(fullV2);

      // Compaction occurred (`lastCompactionId` changed): re-injects full.
      const afterCompaction = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: {
          ...baseSession,
          lastCompactionId: "compaction-item-1",
        },
      });
      expect(afterCompaction.fullInstructionsRevision).toBe(v2.revision);
      expect(extractInstructionsBody(afterCompaction.text)).toBe(fullV2);

      // After marking delivered post-compaction, next turn stubs again.
      activeRuns.add(run2Id);
      yield* contextBuilder.markInstructionsDelivered({
        threadId,
        providerThreadId: "prov-thread-1",
        nativeThreadId: "native-1",
        revision: v2.revision,
        lastCompactionId: "compaction-item-1",
        deliveredRunId: run2Id,
      });
      const postCompactionTurn2 = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: {
          ...baseSession,
          lastCompactionId: "compaction-item-1",
        },
      });
      expect(postCompactionTurn2.fullInstructionsRevision).toBeNull();
      expect(postCompactionTurn2.text).not.toContain("END_V2_SENTINEL");

      // clearDeliveredInstructions forces full injection on next turn even while run2Id is active.
      yield* contextBuilder.clearDeliveredInstructions({
        threadId,
        providerThreadId: "prov-thread-1",
      });
      const afterClear = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: {
          ...baseSession,
          lastCompactionId: "compaction-item-1",
        },
      });
      expect(afterClear.fullInstructionsRevision).toBe(v2.revision);
      expect(extractInstructionsBody(afterClear.text)).toBe(fullV2);

      // Re-mark and verify INSTRUCTIONS.md revision increment re-injects full new content.
      yield* contextBuilder.markInstructionsDelivered({
        threadId,
        providerThreadId: "prov-thread-1",
        nativeThreadId: "native-1",
        revision: v2.revision,
        lastCompactionId: "compaction-item-1",
        deliveredRunId: run2Id,
      });
      const fullV3 = `${fullV2}\nNEW_V3_RULE`;
      const v3 = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: fullV3,
        expectedRevision: v2.revision,
        actorKind: "user",
      });
      const afterRevBump = yield* contextBuilder.buildTurnContextWithMeta({
        projectId,
        threadId,
        instructionsSession: {
          ...baseSession,
          lastCompactionId: "compaction-item-1",
        },
      });
      expect(afterRevBump.fullInstructionsRevision).toBe(v3.revision);
      expect(extractInstructionsBody(afterRevBump.text)).toBe(fullV3);
      expect(afterRevBump.text).toContain("NEW_V3_RULE");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "Dream edit on INSTRUCTIONS.md enforces strict shrink, non-empty, and verbatim Promoted Laws preservation",
  () =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = ProjectId.make("proj-dream-compact");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const seeded = yield* memory.read(projectId, "INSTRUCTIONS.md");
      const initialContent = [
        "# Project Instructions",
        "",
        "## Standing Rules",
        "- Never edit Migrations.ts.",
        "",
        "## Long Runbook",
        "Detailed operational steps that belong in topics/runbook.md. ".repeat(20),
        "",
        "## Promoted Laws",
        "- **Law A:** Keep diffs minimal.",
        "- **Law B:** Never drop unread badges.",
        "",
      ].join("\n");
      const v2 = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: initialContent,
        expectedRevision: seeded.revision,
        actorKind: "user",
      });

      const deleteLaw = yield* Effect.exit(
        memory.edit({
          projectId,
          relPath: "INSTRUCTIONS.md",
          oldStr: "- **Law B:** Never drop unread badges.\n",
          newStr: "",
          expectedRevision: v2.revision,
          actorKind: "dream",
        }),
      );
      expect(failureText(deleteLaw)).toContain("## Promoted Laws");

      const alterLaw = yield* Effect.exit(
        memory.edit({
          projectId,
          relPath: "INSTRUCTIONS.md",
          oldStr: "- **Law A:** Keep diffs minimal.",
          newStr: "- **Law A:** Short.",
          expectedRevision: v2.revision,
          actorKind: "dream",
        }),
      );
      expect(failureText(alterLaw)).toContain("## Promoted Laws");

      const forgeLaw = yield* Effect.exit(
        memory.edit({
          projectId,
          relPath: "INSTRUCTIONS.md",
          oldStr: [
            "## Long Runbook",
            "Detailed operational steps that belong in topics/runbook.md. ".repeat(20),
            "",
            "## Promoted Laws",
            "- **Law A:** Keep diffs minimal.",
          ].join("\n"),
          newStr: [
            "## Long Runbook",
            "- See `topics/runbook.md`.",
            "",
            "## Promoted Laws",
            "- **Law A:** Keep diffs minimal.",
            "- **Forged Law:** Dream snuck this in.",
          ].join("\n"),
          expectedRevision: v2.revision,
          actorKind: "dream",
        }),
      );
      expect(failureText(forgeLaw)).toContain("## Promoted Laws");

      const sameLength = yield* Effect.exit(
        memory.edit({
          projectId,
          relPath: "INSTRUCTIONS.md",
          oldStr: "## Long Runbook",
          newStr: "## Full Runbook",
          expectedRevision: v2.revision,
          actorKind: "dream",
        }),
      );
      expect(failureText(sameLength)).toContain("strictly shorter");

      const noLawsDoc = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: "# Only one line\n",
        expectedRevision: v2.revision,
        actorKind: "user",
      });
      const emptyEdit = yield* Effect.exit(
        memory.edit({
          projectId,
          relPath: "INSTRUCTIONS.md",
          oldStr: "# Only one line\n",
          newStr: "   \n",
          expectedRevision: noLawsDoc.revision,
          actorKind: "dream",
        }),
      );
      expect(failureText(emptyEdit)).toContain("empty");

      const restored = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: initialContent,
        expectedRevision: noLawsDoc.revision,
        actorKind: "user",
      });
      const compacted = yield* memory.edit({
        projectId,
        relPath: "INSTRUCTIONS.md",
        oldStr: "Detailed operational steps that belong in topics/runbook.md. ".repeat(20),
        newStr: "See `topics/runbook.md` for operational steps.",
        expectedRevision: restored.revision,
        reason: "Move long runbook to topics/runbook.md",
        actorKind: "dream",
      });
      expect(compacted.updatedByActor).toBe("dream");
      expect(compacted.content.length).toBeLessThan(restored.content.length);
      expect(compacted.content).toContain("See `topics/runbook.md` for operational steps.");
      expect(compacted.content).toContain("- **Law A:** Keep diffs minimal.");
      expect(compacted.content).toContain("- **Law B:** Never drop unread badges.");

      const [latestRev] = yield* memory.history(projectId, "INSTRUCTIONS.md", 1);
      expect(latestRev).toMatchObject({
        actorKind: "dream",
        reason: "Move long runbook to topics/runbook.md",
      });
    }).pipe(Effect.provide(makeLayer())),
);

it("buildDreamPrompt explains once-per-session full injection, stale-rule cleanup proposals, and soft 16k hygiene threshold", () => {
  const belowThreshold = ProjectDreamService.buildDreamPrompt({
    goal: "Keep instructions crisp",
    trigger: "manual",
    memoryIndexBytes: 1_200,
    instructionsChars: PROJECT_HUB_INSTRUCTIONS_SOFT_HYGIENE_CHARS,
    codeDrift: [],
    staleRequestIds: [],
  });

  expect(belowThreshold).toContain(
    "The full `INSTRUCTIONS.md` is injected once per provider session",
  );
  expect(belowThreshold).toContain("proposedInstructionCleanups");
  expect(belowThreshold).toContain("NEVER silently delete or rewrite human-signed standing rules");
  expect(belowThreshold).not.toContain("HYGIENE NOTE:");
  expect(belowThreshold).not.toContain("3,000");

  const aboveThreshold = ProjectDreamService.buildDreamPrompt({
    goal: "Keep instructions crisp",
    trigger: "manual",
    memoryIndexBytes: 1_200,
    instructionsChars: PROJECT_HUB_INSTRUCTIONS_SOFT_HYGIENE_CHARS + 2_500,
    codeDrift: [],
    staleRequestIds: [],
  });
  expect(aboveThreshold).toContain("HYGIENE NOTE:");
  expect(aboveThreshold).toContain("16,000-char soft hygiene threshold");
  expect(aboveThreshold).toContain("proposedInstructionCleanups");
});

it.effect(
  "dream_finish with proposedInstructionCleanups publishes a revision-deduped attention Outbox card with 1-tap options, caps at 10, and never alters INSTRUCTIONS.md",
  () =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const dreams = yield* ProjectDreamService.ProjectDreamService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const db = yield* ProjectHubDb.ProjectHubDb;

      const projectId = ProjectId.make("proj-dream-cleanups");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const seededInstr = yield* memory.read(projectId, "INSTRUCTIONS.md");
      const v2Instr = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: "# Standing Rules\n- Nano-3 training cap expires Nov 27.\n- Keep diffs small.\n",
        expectedRevision: seededInstr.revision,
        actorKind: "user",
      });

      const insertRunningDream = (id: string) =>
        db.sql`
          INSERT INTO hub_dream_runs (id, project_id, trigger, status, started_at, thread_id)
          VALUES (${id}, ${projectId}, 'manual', 'running', '2026-12-24T10:00:00.000Z', ${`thread:dream:${id}`})
        `;

      // Pass 12 items including 1 case-insensitive duplicate -> deduped & capped at 10.
      yield* insertRunningDream("dream-cleanup-1");
      const cleanupsInput = [
        {
          ruleExcerpt: "Nano-3 training cap expires Nov 27.",
          reason: "Nano-3 training finished and Nov 27 passed.",
          action: "remove" as const,
        },
        {
          ruleExcerpt: "  nano-3 training cap expires nov 27.  ",
          reason: "Duplicate case-insensitive excerpt should be ignored.",
          action: "archive" as const,
        },
        {
          ruleExcerpt: "Use old /srv/legacy path for staging.",
          reason: "Staging moved to /srv/v2.",
          action: "update" as const,
          suggestedReplacement: "Use /srv/v2 path for staging.",
        },
        ...Array.from({ length: 10 }, (_, idx) => ({
          ruleExcerpt: `Completed milestone rule #${idx + 3}`,
          reason: `Milestone #${idx + 3} shipped.`,
          action: "archive" as const,
        })),
      ];

      yield* dreams.finishDream({
        projectId,
        dreamRunId: "dream-cleanup-1",
        summary: "Audited standing rules.",
        proposedInstructionCleanups: cleanupsInput,
      });

      // INSTRUCTIONS.md is untouched.
      const afterRun1 = yield* memory.read(projectId, "INSTRUCTIONS.md");
      expect(afterRun1.revision).toBe(v2Instr.revision);
      expect(afterRun1.content).toBe(v2Instr.content);

      const messages1 = yield* outbox.list(projectId, 20);
      const cleanupCards1 = messages1.filter((m) =>
        m.dedupeKey?.startsWith(`dream:instructions-cleanup:${projectId}:`),
      );
      expect(cleanupCards1).toHaveLength(1);
      const card1 = cleanupCards1[0]!;
      expect(card1.level).toBe("attention");
      expect(card1.dedupeKey).toBe(
        `dream:instructions-cleanup:${projectId}:rev:${v2Instr.revision}`,
      );
      expect(card1.title).toBe("Review 10 stale rules in INSTRUCTIONS.md");
      // Lead-in Coordinator instruction must fit within the 500-char Outbox answer truncation window.
      expect(card1.body.slice(0, 500)).toContain(
        'Coordinator: read the full proposal list via `project_hub` (`action: "list_outbox"`, `messageId`) before editing `INSTRUCTIONS.md`.',
      );
      expect(card1.body).toContain(`rev ${v2Instr.revision}`);
      expect(card1.body).toContain("has **not** been changed yet");
      expect(card1.body).toContain(
        '1. **[remove]** "Nano-3 training cap expires Nov 27.": Nano-3 training finished and Nov 27 passed.',
      );
      expect(card1.body).toContain("Suggested update: Use /srv/v2 path for staging.");
      expect(card1.body).not.toContain("Completed milestone rule #11");
      expect(card1.body).not.toContain("Completed milestone rule #12");
      expect(card1.options).toEqual([
        {
          id: "approve_all",
          label: "Apply all cleanups (read full Outbox card first & archive retired rules)",
          recommended: true,
        },
        {
          id: "keep_all",
          label: "Keep all (leave INSTRUCTIONS.md as-is)",
        },
      ]);

      // Dream Brief also mentions the cleanup proposals.
      const briefCard = messages1.find((m) => m.dedupeKey === "dream:brief:dream-cleanup-1");
      expect(briefCard?.body).toContain(
        "Proposed 10 stale-rule cleanup(s) for INSTRUCTIONS.md (awaiting review in Outbox).",
      );

      // Run 2 on SAME revision while unread: deduped without overwriting the existing unread card's body or title.
      yield* insertRunningDream("dream-cleanup-2");
      yield* dreams.finishDream({
        projectId,
        dreamRunId: "dream-cleanup-2",
        summary: "Second audit pass.",
        proposedInstructionCleanups: [
          {
            ruleExcerpt: "Nano-3 training cap expires Nov 27.",
            reason: "Still expired.",
            action: "remove",
          },
        ],
      });
      const messages2 = yield* outbox.list(projectId, 20);
      const activeCleanupCards2 = messages2.filter(
        (m) =>
          m.dedupeKey?.startsWith(`dream:instructions-cleanup:${projectId}:`) &&
          m.status !== "suppressed",
      );
      expect(activeCleanupCards2).toHaveLength(1);
      expect(activeCleanupCards2[0]!.id).toBe(card1.id);
      expect(activeCleanupCards2[0]!.title).toBe(card1.title);
      expect(activeCleanupCards2[0]!.body).toBe(card1.body);

      // Mark card read -> Run 3 on SAME revision is suppressed (no new card).
      yield* outbox.markRead(projectId, card1.id);
      yield* insertRunningDream("dream-cleanup-3");
      yield* dreams.finishDream({
        projectId,
        dreamRunId: "dream-cleanup-3",
        summary: "Third audit pass.",
        proposedInstructionCleanups: [
          {
            ruleExcerpt: "Nano-3 training cap expires Nov 27.",
            reason: "Still expired.",
            action: "remove",
          },
        ],
      });
      const messages3 = yield* outbox.list(projectId, 20);
      const activeCleanupCards3 = messages3.filter(
        (m) =>
          m.dedupeKey?.startsWith(`dream:instructions-cleanup:${projectId}:`) &&
          m.status !== "suppressed",
      );
      expect(activeCleanupCards3).toHaveLength(1);

      // Increment INSTRUCTIONS.md revision -> Run 4 publishes a fresh card with new rev dedupeKey.
      const v3Instr = yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: `${v2Instr.content}- Another stale rule.\n`,
        expectedRevision: v2Instr.revision,
        actorKind: "user",
      });
      yield* insertRunningDream("dream-cleanup-4");
      yield* dreams.finishDream({
        projectId,
        dreamRunId: "dream-cleanup-4",
        summary: "Audit after rev 3.",
        proposedInstructionCleanups: [
          {
            ruleExcerpt: "Another stale rule.",
            reason: "Superseded.",
            action: "archive",
          },
        ],
      });
      const messages4 = yield* outbox.list(projectId, 20);
      const rev3Card = messages4.find(
        (m) => m.dedupeKey === `dream:instructions-cleanup:${projectId}:rev:${v3Instr.revision}`,
      );
      expect(rev3Card).toBeDefined();
      expect(rev3Card!.status).toBe("delivered");
      expect(rev3Card!.id).not.toBe(card1.id);
    }).pipe(Effect.provide(makeLayer())),
);
