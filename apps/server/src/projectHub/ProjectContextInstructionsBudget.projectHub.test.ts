// oxlint-disable effecttsgo/node-builtin-import -- isolated temp directory per test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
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
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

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
  "Coordinator gets the full 3,000-char INSTRUCTIONS.md pocket and MEMORY.md/artifacts under heavy boilerplate",
  () =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

      const projectId = ProjectId.make("proj-coord-budget");
      const coordId = ThreadId.make("thread:coord-budget");

      yield* projects.apply({
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-12-24T00:00:00.000Z",
        sequence: 1,
        eventId: EventId.make("evt-proj-coord-budget"),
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
      const exactBudgetInstructions = `# Standing Rules\n${"R".repeat(2_900)}\nTAIL_RULE_MARKER`;
      expect(exactBudgetInstructions.length).toBeLessThanOrEqual(
        PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS,
      );
      yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: exactBudgetInstructions,
        expectedRevision: seededInstr.revision,
        actorKind: "user",
      });

      const seededMem = yield* memory.read(projectId, "MEMORY.md");
      yield* memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: "# Memory Index\n- Active release train is green.\n",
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

      const ctx = yield* contextBuilder.buildTurnContext({ projectId, threadId: coordId });
      expect(ctx.length).toBeLessThanOrEqual(ProjectContextBuilder.MAX_CONTEXT_CHARS);
      expect(ctx).toContain("### Workspace Repositories");
      expect(ctx).toContain("### Preferred Worker Models");
      expect(ctx).toContain("### Review Policy");
      expect(ctx).toContain("TAIL_RULE_MARKER");
      expect(extractInstructionsBody(ctx)).toBe(exactBudgetInstructions);
      expect(ctx).toContain("Active release train is green.");
      expect(ctx).toContain("`launch-plan`");
      expect(ctx).toContain("### Project Board Summary");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "Delegated worker gets the full 3,000-char INSTRUCTIONS.md pocket alongside Claimed Task Discussion and Active Sibling Workers",
  () =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

      const projectId = ProjectId.make("proj-worker-budget");
      const coordId = ThreadId.make("thread:worker-budget-coord");
      const workerA = ThreadId.make("thread:worker-budget-a");
      const workerB = ThreadId.make("thread:worker-budget-b");

      yield* hub.enable({
        projectId,
        goal: `Keep workers fully informed of standing rules. ${"G".repeat(450)}`,
        createCoordinatorThread: false,
      });
      yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

      const seededInstr = yield* memory.read(projectId, "INSTRUCTIONS.md");
      const exactBudgetInstructions = `# Worker Rules\n${"W".repeat(2_900)}\nWORKER_RULE_TAIL`;
      yield* memory.write({
        projectId,
        relPath: "INSTRUCTIONS.md",
        content: exactBudgetInstructions,
        expectedRevision: seededInstr.revision,
        actorKind: "user",
      });

      const taskA = yield* board.createTask({ projectId, title: "Worker A main task" });
      yield* board.claimTask({ projectId, taskId: taskA.id, claimedByThreadId: workerA });
      for (let i = 1; i <= 5; i += 1) {
        yield* board.post({
          projectId,
          taskId: taskA.id,
          authorKind: "user",
          authorLabel: "You",
          kind: "note",
          body: `Worker discussion item ${i}: ${"D".repeat(240)}`,
        });
      }
      const taskB = yield* board.createTask({ projectId, title: "Sibling worker B task" });
      yield* board.claimTask({ projectId, taskId: taskB.id, claimedByThreadId: workerB });

      const ctx = yield* contextBuilder.buildTurnContext({ projectId, threadId: workerA });
      expect(ctx.length).toBeLessThanOrEqual(ProjectContextBuilder.MAX_CONTEXT_CHARS);
      expect(ctx).toContain("### Claimed Task Discussion");
      expect(ctx).toContain("### Active Sibling Workers");
      expect(ctx).toContain(workerB);
      expect(ctx).toContain("WORKER_RULE_TAIL");
      expect(extractInstructionsBody(ctx)).toBe(exactBudgetInstructions);
    }).pipe(Effect.provide(makeLayer())),
);

it("formatInstructionsContent keeps Promoted Laws visible and lists omitted H2 headings while ignoring fenced headings", () => {
  const longInstructions = [
    "# Project Hub Engineering Rules",
    "",
    "## Minimal-Seam & Safety",
    "- Never edit upstream Migrations.ts or Orchestrator.ts.",
    "",
    "## Devbox hosting hazards",
    "Runbook details. ".repeat(180),
    "```markdown",
    "## Fake Heading Inside Fence",
    "```",
    "",
    "## Toolchain & Verification",
    "Verification steps. ".repeat(140),
    "",
    "## Devbox test traps",
    "Test trap notes. ".repeat(140),
    "",
    "## Promoted Laws",
    "- **Flat Hub surfaces:** Keep Hub surfaces flat with hairline rows.",
    "- **Preserve existing signals:** Never drop unread badges without approval.",
  ].join("\n");

  const formatted = ProjectContextBuilder.formatInstructionsContent(
    longInstructions,
    PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS,
  );

  expect(formatted.length).toBeLessThanOrEqual(PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS);
  expect(formatted).toContain("Never edit upstream Migrations.ts or Orchestrator.ts.");
  expect(formatted).toContain("## Promoted Laws");
  expect(formatted).toContain(
    "- **Flat Hub surfaces:** Keep Hub surfaces flat with hairline rows.",
  );
  expect(formatted).toContain(
    "- **Preserve existing signals:** Never drop unread badges without approval.",
  );
  expect(formatted).toContain("omitted sections:");
  expect(formatted).toContain('"Toolchain & Verification"');
  expect(formatted).toContain('"Devbox test traps"');
  expect(formatted).toContain('`section: "..."`');
  expect(formatted).not.toContain("Fake Heading Inside Fence");
});

it("formatInstructionsContent bounds oversized Promoted Laws without exceeding MAX_INSTRUCTIONS_CHARS", () => {
  const hugePromotedLaws = Array.from(
    { length: 40 },
    (_, i) => `- **Law ${i + 1}:** ${"L".repeat(120)}`,
  ).join("\n");
  const doc = [
    "# Rules",
    "",
    "## Core",
    "Top rule body. ".repeat(120),
    "",
    "## Runbook",
    "Long runbook. ".repeat(150),
    "",
    "## Promoted Laws",
    hugePromotedLaws,
  ].join("\n");

  const formatted = ProjectContextBuilder.formatInstructionsContent(
    doc,
    PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS,
  );

  expect(formatted.length).toBeLessThanOrEqual(PROJECT_HUB_INSTRUCTIONS_AUTO_INJECT_CHARS);
  expect(formatted).toContain("# Rules");
  expect(formatted).toContain("## Promoted Laws");
  expect(formatted).toContain("- **Law 1:**");
  expect(formatted).toContain('section: "Promoted Laws"');
  expect(formatted).toContain('"Runbook"');
});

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

      // 1. Reject deleting a Promoted Law even if file shrinks.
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

      // 2. Reject altering a Promoted Law even if file shrinks.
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

      // 3. Reject forging/adding a new Promoted Law even while shrinking another section.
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

      // 4. Reject same-length or growing edit.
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

      // 5. Reject emptying INSTRUCTIONS.md.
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

      // Restore doc with Promoted Laws and verify valid Dream compaction succeeds!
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

it("preserves a 2,100-char Promoted Laws section in full inside the 3,000-char window without cutting the last law", () => {
  const promotedLaws = [
    "## Promoted Laws",
    "- **Law 1:** " + "Keep Hub surfaces flat and compact. ".repeat(14),
    "- **Law 2:** " + "Reuse native safe-area insets on mobile OLED. ".repeat(10),
    "- **Law 3:** " + "Preserve existing user-visible unread badges. ".repeat(10),
    "- **Law 4:** " + "Omit normal-state telemetry pills and jargon. ".repeat(10),
    "- **Law 5:** Sibling *.projectHub.test.ts(x) tests and zero-force-push upstream merge PRs.",
  ].join("\n");
  expect(promotedLaws.length).toBeGreaterThan(2_000);
  expect(promotedLaws.length).toBeLessThan(2_350);

  const doc = [
    "# Project Rules",
    "Rule 1: Always run focused tests.",
    "Rule 2: Never edit Migrations.ts.",
    "",
    "## Long Runbook",
    ...Array.from({ length: 40 }, (_, i) => `- Step ${i + 1}: Operational runbook details.`),
    "",
    "## Hidden Runbook",
    "More operational details that sit below the fold.",
    "",
    promotedLaws,
  ].join("\n");

  const formatted = ProjectContextBuilder.formatInstructionsContent(doc, 3_000);
  expect(formatted.length).toBeLessThanOrEqual(3_000);
  expect(formatted).toContain("Rule 1: Always run focused tests.");
  expect(formatted).toContain("Sibling *.projectHub.test.ts(x) tests");
  expect(formatted).toContain('omitted sections: "Hidden Runbook"');
});

it("buildDreamPrompt informs Dream of the 3,000-char INSTRUCTIONS.md window and skips nudge when Promoted Laws fill the window", () => {
  const prompt = ProjectDreamService.buildDreamPrompt({
    goal: "Keep instructions crisp",
    trigger: "manual",
    memoryIndexBytes: 1_200,
    instructionsChars: 6_500,
    instructionsPromotedLawsChars: 2_000,
    codeDrift: [],
    staleRequestIds: [],
  });

  expect(prompt).toContain(
    "up to 3,000 characters on every turn (`## Promoted Laws` prioritized first",
  );
  expect(prompt).toContain("Non-Promoted-Laws content in `INSTRUCTIONS.md` is 4500 chars");
  expect(prompt).toContain("topics/*.md");
  expect(prompt).toContain("leave `## Promoted Laws` untouched verbatim");
  expect(prompt).toContain("propose_habit");

  // When Promoted Laws alone already fill the 3,000-char window, do not nag Dream to move standing rules.
  const saturatedPrompt = ProjectDreamService.buildDreamPrompt({
    goal: "Keep instructions crisp",
    trigger: "manual",
    memoryIndexBytes: 1_200,
    instructionsChars: 4_000,
    instructionsPromotedLawsChars: 3_100,
    codeDrift: [],
    staleRequestIds: [],
  });
  expect(saturatedPrompt).not.toContain("Non-Promoted-Laws content in `INSTRUCTIONS.md`");
});
