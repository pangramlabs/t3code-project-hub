// oxlint-disable effecttsgo/node-builtin-import -- each test gets its own temporary memory directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const testLayer = () =>
  ProjectHubLayer.layerTest(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-memory-"))).pipe(
    Layer.provideMerge(NodeServices.layer),
  );

const setup = Effect.fn("test.setup")(function* () {
  yield* TestClock.setTime(Date.parse("2026-11-01T12:00:00.000Z"));
  const hub = yield* ProjectHubService.ProjectHubService;
  const projectId = ProjectId.make("proj-memory");
  yield* hub.enable({ projectId, coordinatorModelSelection: null, createCoordinatorThread: false });
  const memory = yield* ProjectMemoryService.ProjectMemoryService;
  const index = yield* memory.read(projectId, "MEMORY.md");
  yield* memory.write({
    projectId,
    relPath: "MEMORY.md",
    content: `${index.content}\n## Open User Requests\n- Add CSV export\n- Fix login\n`,
    expectedRevision: index.revision,
    actorKind: "user",
  });
  return { projectId, memory };
});

const failure = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isFailure(exit) ? String(exit.cause) : "");

it.effect("edit replaces text that matches exactly once at the expected revision", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    const file = yield* memory.read(projectId, "decisions.md");
    const edit = (oldStr: string, expectedRevision = file.revision) =>
      Effect.exit(
        memory.edit({
          projectId,
          relPath: "decisions.md",
          oldStr,
          newStr: "Record every decision.",
          expectedRevision,
          actorKind: "worker",
        }),
      );
    expect(failure(yield* edit("no such text"))).toContain("not found");
    expect(failure(yield* edit("d"))).toContain("include more surrounding text");
    expect(failure(yield* edit("Record durable", file.revision + 1))).toContain(
      `expected revision ${file.revision + 1}`,
    );
    const done = yield* edit("Record durable decisions with date and rationale.");
    expect(Exit.isSuccess(done)).toBe(true);
    expect((yield* memory.read(projectId, "decisions.md")).content).toContain(
      "Record every decision.",
    );
  }).pipe(Effect.provide(testLayer())),
);

it.effect("agents must pass expectedRevision to replace an existing file", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    const blind = yield* Effect.exit(
      memory.write({
        projectId,
        relPath: "decisions.md",
        content: "# Gone\n",
        actorKind: "coordinator",
      }),
    );
    expect(failure(blind)).toContain("expectedRevision");
    const created = yield* Effect.exit(
      memory.write({ projectId, relPath: "topics/new.md", content: "# New\n", actorKind: "dream" }),
    );
    expect(Exit.isSuccess(created)).toBe(true);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("open requests survive agent writes and close only with evidence", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    const index = yield* memory.read(projectId, "MEMORY.md");
    expect(index.content).toContain("- [ ] R-1 (2026-11-01) Add CSV export");
    expect(index.content).toContain("- [ ] R-2 (2026-11-01) Fix login");

    const dropped = yield* Effect.exit(
      memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: index.content.replace("- [ ] R-2 (2026-11-01) Fix login\n", ""),
        expectedRevision: index.revision,
        actorKind: "dream",
      }),
    );
    expect(failure(dropped)).toContain("open request R-2");
    const ticked = yield* Effect.exit(
      memory.edit({
        projectId,
        relPath: "MEMORY.md",
        oldStr: "- [ ] R-2",
        newStr: "- [x] R-2",
        expectedRevision: index.revision,
        actorKind: "coordinator",
      }),
    );
    expect(failure(ticked)).toContain("open request R-2");

    // A new bullet from an agent gets the next ID.
    const added = yield* memory.append({
      projectId,
      relPath: "MEMORY.md",
      text: "- Dark mode",
      actorKind: "coordinator",
    });
    expect(added.content).toContain("- [ ] R-3 (2026-11-01) Dark mode");

    const closed = yield* memory.closeRequest({
      projectId,
      requestId: "R-2",
      evidence: "Task #7 fixed login",
      actorKind: "dream",
    });
    expect(closed.content).toContain(
      "- [x] R-2 (2026-11-01) Fix login (closed 2026-11-01: Task #7 fixed login)",
    );
    // The user may edit their own list.
    const userEdit = yield* Effect.exit(
      memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: closed.content.replace("- [ ] R-1 (2026-11-01) Add CSV export\n", ""),
        expectedRevision: closed.revision,
        actorKind: "user",
      }),
    );
    expect(Exit.isSuccess(userEdit)).toBe(true);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("closed requests move to the read-only archive after 7 days and can be reopened", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    yield* memory.closeRequest({
      projectId,
      requestId: "R-1",
      evidence: "Shipped in v2",
      actorKind: "coordinator",
    });
    yield* TestClock.adjust("6 days");
    expect((yield* memory.maintainRequests({ projectId })).archived).toEqual([]);
    yield* TestClock.adjust("1 day");
    const maintained = yield* memory.maintainRequests({ projectId });
    expect(maintained.archived).toEqual(["R-1"]);
    expect((yield* memory.read(projectId, "MEMORY.md")).content).not.toContain("R-1");
    const archive = yield* memory.read(projectId, "archive/requests-2026.md");
    expect(archive.content).toContain("R-1 (2026-11-01) Add CSV export (closed 2026-11-01");

    const edited = yield* Effect.exit(
      memory.append({ projectId, relPath: archive.relPath, text: "- x", actorKind: "coordinator" }),
    );
    expect(failure(edited)).toContain("archive/ is kept by the server");

    const reopened = yield* memory.reopenRequest({
      projectId,
      requestId: "R-1",
      actorKind: "coordinator",
    });
    expect(reopened.content).toContain("- [ ] R-1 (2026-11-01) Add CSV export");
    expect((yield* memory.read(projectId, archive.relPath)).content).not.toContain("R-1 ");
    // New requests never reuse an archived ID.
    const added = yield* memory.append({
      projectId,
      relPath: "MEMORY.md",
      text: "- Another",
      actorKind: "coordinator",
    });
    expect(added.content).toContain("R-3 (2026-11-08) Another");
  }).pipe(Effect.provide(testLayer())),
);

it("paged reads cut long files into line pages or a heading's section", () => {
  const content = Array.from({ length: 1_000 }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n");
  const first = ProjectMemoryService.pageMemoryContent(content, {});
  expect(first.ok && first.page).toEqual({
    offset: 0,
    limit: 400,
    totalLines: 1_000,
    nextOffset: 400,
  });
  const last = ProjectMemoryService.pageMemoryContent(content, { offset: 900 });
  expect(last.ok && last.page?.nextOffset).toBeNull();
  const small = ProjectMemoryService.pageMemoryContent("# A\nshort", {});
  expect(small).toEqual({ ok: true, content: "# A\nshort", page: null });
  const section = ProjectMemoryService.pageMemoryContent("# A\none\n## B\ntwo\nthree\n## C\nfour", {
    section: "## B",
  });
  expect(section.ok && section.content).toBe("## B\ntwo\nthree");
  expect(ProjectMemoryService.pageMemoryContent("# A", { section: "Z" }).ok).toBe(false);
});

it.effect(
  "reopenRequest is atomic across archive and MEMORY.md when MEMORY.md exceeds MAX_MEMORY_FILE_BYTES, and skips request-shaped examples outside Open User Requests",
  () =>
    Effect.gen(function* () {
      const { projectId, memory } = yield* setup();
      yield* memory.closeRequest({
        projectId,
        requestId: "R-1",
        evidence: "Shipped in v2",
        actorKind: "coordinator",
      });
      yield* TestClock.adjust("8 days");
      const maintained = yield* memory.maintainRequests({ projectId });
      expect(maintained.archived).toEqual(["R-1"]);
      const archivePath = "archive/requests-2026.md";
      const archiveBefore = yield* memory.read(projectId, archivePath);
      expect(archiveBefore.content).toContain("R-1 (2026-11-01) Add CSV export");

      // Fill MEMORY.md right up to MAX_MEMORY_FILE_BYTES so reopening R-1 pushes it over the limit.
      const indexBefore = yield* memory.read(projectId, "MEMORY.md");
      const fillerLen =
        ProjectMemoryService.MAX_MEMORY_FILE_BYTES -
        Buffer.byteLength(indexBefore.content, "utf8") -
        4;
      yield* memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: `${indexBefore.content}\n${"x".repeat(Math.max(0, fillerLen))}`,
        expectedRevision: indexBefore.revision,
        actorKind: "user",
      });

      const failed = yield* Effect.exit(
        memory.reopenRequest({
          projectId,
          requestId: "R-1",
          actorKind: "coordinator",
        }),
      );
      expect(failure(failed)).toContain("exceeds maximum memory file size");

      // The archived request MUST remain intact in both DB and disk (no partial removal).
      const archiveAfterFailure = yield* memory.read(projectId, archivePath);
      expect(archiveAfterFailure.revision).toBe(archiveBefore.revision);
      expect(archiveAfterFailure.content).toBe(archiveBefore.content);

      // Shrink MEMORY.md and place an example `- [ ] R-1` outside Open User Requests:
      // reopenRequest must ignore the outside example and reopen R-1 from the archive cleanly.
      const bloated = yield* memory.read(projectId, "MEMORY.md");
      yield* memory.write({
        projectId,
        relPath: "MEMORY.md",
        content: [
          "# Project Memory Index",
          "",
          "## Conventions",
          "- [ ] R-1 (2026-01-01) Example outside section",
          "",
          "## Open User Requests",
          "- [ ] R-2 (2026-11-01) Keep login working",
          "",
        ].join("\n"),
        expectedRevision: bloated.revision,
        actorKind: "user",
      });

      const reopened = yield* memory.reopenRequest({
        projectId,
        requestId: "R-1",
        actorKind: "coordinator",
      });
      expect(reopened.content).toContain("- [ ] R-1 (2026-01-01) Example outside section");
      expect(reopened.content).toContain("- [ ] R-1 (2026-11-01) Add CSV export");
      expect((yield* memory.read(projectId, archivePath)).content).not.toContain(
        "R-1 (2026-11-01)",
      );
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "reopenRequest returns success and reconciles the disk mirror when the second disk rename fails after SQLite commit",
  () =>
    Effect.gen(function* () {
      const rootDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-memory-reopen-rename-"),
      );
      let failMemoryIndexRenameRemaining = 0;
      const faultFsLayer = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            rename: (oldPath: string, newPath: string) => {
              if (failMemoryIndexRenameRemaining > 0 && newPath.endsWith("MEMORY.md")) {
                failMemoryIndexRenameRemaining -= 1;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: newPath,
                    description: "simulated post-commit rename failure",
                  }),
                );
              }
              return realFs.rename(oldPath, newPath);
            },
          } satisfies FileSystem.FileSystem;
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      const layer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, faultFsLayer)),
      );

      yield* Effect.gen(function* () {
        const { projectId, memory } = yield* setup();
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memoryDir = db.memoryDir(projectId);

        // Close and archive both R-1 and R-2 so we can test transient and persistent rename faults.
        yield* memory.closeRequest({
          projectId,
          requestId: "R-1",
          evidence: "Shipped CSV",
          actorKind: "coordinator",
        });
        yield* memory.closeRequest({
          projectId,
          requestId: "R-2",
          evidence: "Fixed login",
          actorKind: "coordinator",
        });
        yield* TestClock.adjust("8 days");
        const maintained = yield* memory.maintainRequests({ projectId });
        expect(maintained.archived).toEqual(["R-1", "R-2"]);

        // 1. Transient failure on the 2nd rename (MEMORY.md): reopenRequest succeeds and immediate
        //    post-commit reconciliation heals MEMORY.md on disk.
        failMemoryIndexRenameRemaining = 1;
        const reopenedFirst = yield* memory.reopenRequest({
          projectId,
          requestId: "R-1",
          actorKind: "coordinator",
        });
        expect(reopenedFirst.content).toContain("- [ ] R-1 (2026-11-01) Add CSV export");
        expect(NodeFS.readFileSync(NodePath.join(memoryDir, "MEMORY.md"), "utf8")).toBe(
          reopenedFirst.content,
        );
        expect(
          NodeFS.readFileSync(NodePath.join(memoryDir, "archive/requests-2026.md"), "utf8"),
        ).not.toContain("R-1 (2026-11-01)");

        // 2. Persistent failure (fails both the batch rename and immediate reconcile): reopenRequest
        //    still returns success because SQLite committed, and a subsequent write heals the disk.
        failMemoryIndexRenameRemaining = 2;
        const reopenedSecond = yield* memory.reopenRequest({
          projectId,
          requestId: "R-2",
          actorKind: "coordinator",
        });
        expect(reopenedSecond.content).toContain("- [ ] R-2 (2026-11-01) Fix login");
        // Disk mirror is momentarily stale on MEMORY.md until the next write/reconcile succeeds.
        expect(NodeFS.readFileSync(NodePath.join(memoryDir, "MEMORY.md"), "utf8")).not.toContain(
          "R-2 (2026-11-01)",
        );
        // Once the disk fault clears, the next memory write triggers deferred disk reconciliation.
        yield* memory.write({
          projectId,
          relPath: "topics/reconcile-trigger.md",
          content: "# Reconcile trigger\n",
          actorKind: "worker",
        });
        expect(NodeFS.readFileSync(NodePath.join(memoryDir, "MEMORY.md"), "utf8")).toBe(
          reopenedSecond.content,
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "blocks dream write/append/revert on INSTRUCTIONS.md while allowing shrinking compaction edits that preserve Promoted Laws verbatim",
  () =>
    Effect.gen(function* () {
      const { projectId, memory } = yield* setup();
      const instructions = yield* memory.read(projectId, "INSTRUCTIONS.md");

      const dreamWrite = yield* Effect.exit(
        memory.write({
          projectId,
          relPath: "INSTRUCTIONS.md",
          content: "# Hijacked\n",
          expectedRevision: instructions.revision,
          actorKind: "dream",
        }),
      );
      expect(failure(dreamWrite)).toContain("Human-Signed Laws");
      expect(failure(dreamWrite)).toContain("facts/*.md");

      const dreamBloatEdit = yield* Effect.exit(
        memory.edit({
          projectId,
          relPath: "INSTRUCTIONS.md",
          oldStr: "## Operating Rules",
          newStr: "## Operating Rules\n- NEVER add new rules directly as dream",
          expectedRevision: instructions.revision,
          actorKind: "dream",
        }),
      );
      expect(failure(dreamBloatEdit)).toContain("strictly shorter");

      const dreamLowercaseWrite = yield* Effect.exit(
        memory.write({
          projectId,
          relPath: "instructions.md",
          content: "# Hijacked\n",
          actorKind: "dream",
        }),
      );
      expect(failure(dreamLowercaseWrite)).toContain("Human-Signed Laws");

      const dreamAppend = yield* Effect.exit(
        memory.append({
          projectId,
          relPath: "INSTRUCTIONS.md",
          text: "- NEVER do X",
          actorKind: "dream",
        }),
      );
      expect(failure(dreamAppend)).toContain("Human-Signed Laws");

      const dreamRevert = yield* Effect.exit(
        memory.revert({
          projectId,
          relPath: "INSTRUCTIONS.md",
          targetRevision: 1,
          actorKind: "dream",
        }),
      );
      expect(failure(dreamRevert)).toContain("Human-Signed Laws");

      // Dream may compact INSTRUCTIONS.md via edit when strictly shrinking and preserving Promoted Laws.
      const dreamCompact = yield* memory.edit({
        projectId,
        relPath: "INSTRUCTIONS.md",
        oldStr: "- Ask the user before destructive or costly actions.",
        newStr: "- Ask before destructive actions.",
        expectedRevision: instructions.revision,
        actorKind: "dream",
      });
      expect(dreamCompact.updatedByActor).toBe("dream");
      expect(dreamCompact.content.length).toBeLessThan(instructions.content.length);

      // Dream may still log dated observations in facts/*.md.
      const factFile = yield* memory.write({
        projectId,
        relPath: "facts/2026-11-01-tests.md",
        content: "# Test Environment Facts\n- 2026-11-01: browser tests require NODE_ENV=test.\n",
        actorKind: "dream",
      });
      expect(factFile.relPath).toBe("facts/2026-11-01-tests.md");

      // Human and explicit Coordinator edits to INSTRUCTIONS.md keep working.
      const coordEdit = yield* memory.append({
        projectId,
        relPath: "INSTRUCTIONS.md",
        text: "- Coordinator edit requested by user.",
        actorKind: "coordinator",
      });
      expect(coordEdit.content).toContain("Coordinator edit requested by user.");

      const userEdit = yield* memory.append({
        projectId,
        relPath: "INSTRUCTIONS.md",
        text: "- Human-signed invariant.",
        actorKind: "user",
      });
      expect(userEdit.content).toContain("Human-signed invariant.");
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "provisional habits auto-demote on coordinatorModelSelection change or inactivity, promote atomically into INSTRUCTIONS.md, and support keep/dismiss/restore/batch prune",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T12:00:00.000Z"));
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = ProjectId.make("proj-habits");

      const modelA = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      };
      const modelB = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      };

      yield* hub.enable({
        projectId,
        coordinatorModelSelection: modelA,
        createCoordinatorThread: false,
      });

      // 1. Propose two habits (dream + worker on modelB) and verify dedupe.
      const dreamHabit = yield* memory.proposeProvisionalHabit({
        projectId,
        title: "Avoid model A workaround",
        ruleText: "Retry flaky build step once before failing.",
        rationale: "Observed twice during nightly runs.",
        source: "dream",
      });
      expect(dreamHabit.status).toBe("active");
      expect(dreamHabit.sourceModelKey).toBe("claudeAgent/claude-opus-5-5");

      const dup = yield* memory.proposeProvisionalHabit({
        projectId,
        title: "Duplicate rule",
        ruleText: "  retry flaky build step once before failing.  ",
        source: "coordinator",
      });
      expect(dup.id).toBe(dreamHabit.id);

      const workerHabit = yield* memory.proposeProvisionalHabit({
        projectId,
        title: "Neon fast test flag",
        ruleText: "Use targeted vitest file filters during iteration.",
        source: "worker",
        sourceModelKey: "antigravity/gemini-4-neon",
      });
      expect(workerHabit.sourceModelKey).toBe("antigravity/gemini-4-neon");

      // 2. Updating unrelated config leaves habits active; changing coordinatorModelSelection marks mismatched habits stale.
      yield* hub.updateConfig({ projectId, goal: "Updated goal" });
      expect(
        (yield* memory.listProvisionalHabits(projectId)).every((h) => h.status === "active"),
      ).toBe(true);

      yield* hub.updateConfig({ projectId, coordinatorModelSelection: modelB });
      const afterSwitch = yield* memory.listProvisionalHabits(projectId);
      const staleDream = afterSwitch.find((h) => h.id === dreamHabit.id)!;
      const stillActiveWorker = afterSwitch.find((h) => h.id === workerHabit.id)!;
      expect(staleDream.status).toBe("stale");
      expect(staleDream.staleReason).toBe("model_changed");
      expect(stillActiveWorker.status).toBe("active");

      // 3. Keep / reconfirm updates sourceModelKey to modelB and returns stale -> active.
      const kept = yield* memory.keepProvisionalHabit({ projectId, habitId: dreamHabit.id });
      expect(kept.status).toBe("active");
      expect(kept.staleReason).toBeNull();
      expect(kept.sourceModelKey).toBe("antigravity/gemini-4-neon");

      // 4. Inactivity probation after 14 days marks active habits stale with reason "inactive".
      yield* TestClock.adjust("15 days");
      const afterInactivity = yield* memory.listProvisionalHabits(projectId);
      expect(afterInactivity.every((h) => h.status === "stale")).toBe(true);
      expect(afterInactivity.every((h) => h.staleReason === "inactive")).toBe(true);

      // 5. Promote to Law atomically appends to INSTRUCTIONS.md and marks habit promoted.
      const promoted = yield* memory.promoteProvisionalHabit({
        projectId,
        habitId: workerHabit.id,
      });
      expect(promoted.habit.status).toBe("promoted");
      expect(promoted.instructionsFile.relPath).toBe("INSTRUCTIONS.md");
      expect(promoted.instructionsFile.content).toContain("## Promoted Laws");
      expect(promoted.instructionsFile.content).toContain(
        "- **Neon fast test flag:** Use targeted vitest file filters during iteration.",
      );
      expect((yield* memory.read(projectId, "INSTRUCTIONS.md")).content).toContain(
        "Use targeted vitest file filters during iteration.",
      );

      // 6. Batch prune dismisses remaining stale habits, and restore brings one back (reverse state).
      const pruned = yield* memory.pruneStaleProvisionalHabits({ projectId });
      expect(pruned.dismissedCount).toBe(1);
      expect(pruned.habits[0]?.id).toBe(dreamHabit.id);
      expect(pruned.habits[0]?.status).toBe("dismissed");

      const restored = yield* memory.restoreProvisionalHabit({ projectId, habitId: dreamHabit.id });
      expect(restored.status).toBe("active");
      expect(restored.sourceModelKey).toBe("antigravity/gemini-4-neon");

      // 7. Composer model switch also triggers model_changed probation.
      const coordThreadId = ThreadId.make("thread-coord-habits");
      yield* hub.updateConfig({ projectId, coordinatorThreadId: coordThreadId });
      const synced = yield* hub.syncCoordinatorModelFromComposer({
        threadId: coordThreadId,
        modelSelection: modelA,
        eventSequence: 1,
      });
      expect(synced).toBe(true);
      const afterComposerSwitch = yield* memory.listProvisionalHabits(projectId);
      expect(afterComposerSwitch.find((h) => h.id === dreamHabit.id)?.status).toBe("stale");
      expect(afterComposerSwitch.find((h) => h.id === dreamHabit.id)?.staleReason).toBe(
        "model_changed",
      );
    }).pipe(Effect.provide(testLayer())),
);

it.effect("promoteProvisionalHabit is atomic when INSTRUCTIONS.md exceeds max size", () =>
  Effect.gen(function* () {
    const { projectId, memory } = yield* setup();
    const habit = yield* memory.proposeProvisionalHabit({
      projectId,
      title: "Oversized promotion",
      ruleText: "Keep instructions compact.",
      source: "dream",
    });
    const instructions = yield* memory.read(projectId, "INSTRUCTIONS.md");
    const padLen =
      ProjectMemoryService.MAX_MEMORY_FILE_BYTES - Buffer.byteLength(instructions.content, "utf8");
    yield* memory.write({
      projectId,
      relPath: "INSTRUCTIONS.md",
      content: `${instructions.content}${"x".repeat(Math.max(0, padLen))}`,
      expectedRevision: instructions.revision,
      actorKind: "user",
    });

    const failed = yield* Effect.exit(
      memory.promoteProvisionalHabit({ projectId, habitId: habit.id }),
    );
    expect(Exit.isFailure(failed)).toBe(true);
    const habits = yield* memory.listProvisionalHabits(projectId);
    expect(habits.find((h) => h.id === habit.id)?.status).toBe("active");
  }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "promoteProvisionalHabit recovers post-commit INSTRUCTIONS.md mirror rename failures without leaving stale disk state",
  () =>
    Effect.gen(function* () {
      const rootDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-memory-promote-rename-"),
      );
      let failInstructionsRenameRemaining = 0;
      const faultFsLayer = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            rename: (oldPath: string, newPath: string) => {
              if (failInstructionsRenameRemaining > 0 && newPath.endsWith("INSTRUCTIONS.md")) {
                failInstructionsRenameRemaining -= 1;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: newPath,
                    description: "simulated post-commit INSTRUCTIONS.md rename failure",
                  }),
                );
              }
              return realFs.rename(oldPath, newPath);
            },
          } satisfies FileSystem.FileSystem;
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      const layer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, faultFsLayer)),
      );

      yield* Effect.gen(function* () {
        const { projectId, memory } = yield* setup();
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memoryDir = db.memoryDir(projectId);

        const firstHabit = yield* memory.proposeProvisionalHabit({
          projectId,
          title: "Transient rename habit",
          ruleText: "Always run targeted checks first.",
          source: "dream",
        });
        const secondHabit = yield* memory.proposeProvisionalHabit({
          projectId,
          title: "Persistent rename habit",
          ruleText: "Keep migration numbers monotonic.",
          source: "dream",
        });

        // 1. Transient failure: SQLite commits promotion, immediate post-commit reconcile heals disk.
        failInstructionsRenameRemaining = 1;
        const firstPromoted = yield* memory.promoteProvisionalHabit({
          projectId,
          habitId: firstHabit.id,
        });
        expect(firstPromoted.habit.status).toBe("promoted");
        expect(NodeFS.readFileSync(NodePath.join(memoryDir, "INSTRUCTIONS.md"), "utf8")).toBe(
          firstPromoted.instructionsFile.content,
        );

        // 2. Persistent failure: initial rename AND immediate reconcile both fail, yet promotion
        //    succeeds cleanly (SQLite committed) and the next write reconciles the disk mirror.
        failInstructionsRenameRemaining = 2;
        const secondPromoted = yield* memory.promoteProvisionalHabit({
          projectId,
          habitId: secondHabit.id,
        });
        expect(secondPromoted.habit.status).toBe("promoted");
        expect(
          NodeFS.readFileSync(NodePath.join(memoryDir, "INSTRUCTIONS.md"), "utf8"),
        ).not.toContain("Keep migration numbers monotonic.");

        yield* memory.write({
          projectId,
          relPath: "topics/heal-mirror.md",
          content: "# Heal mirror\n",
          actorKind: "worker",
        });
        expect(NodeFS.readFileSync(NodePath.join(memoryDir, "INSTRUCTIONS.md"), "utf8")).toBe(
          secondPromoted.instructionsFile.content,
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "enforces conditional atomic provisional habit state transitions under writeMutex and rejects forbidden transitions",
  () =>
    Effect.gen(function* () {
      const { projectId, memory } = yield* setup();
      const habitA = yield* memory.proposeProvisionalHabit({
        projectId,
        title: "Promoted guard",
        ruleText: "Never overwrite promoted status.",
        source: "dream",
      });
      const habitB = yield* memory.proposeProvisionalHabit({
        projectId,
        title: "Dismissed guard",
        ruleText: "Must restore before promote or keep.",
        source: "coordinator",
      });
      const habitC = yield* memory.proposeProvisionalHabit({
        projectId,
        title: "Concurrent race habit",
        ruleText: "Only one terminal transition wins.",
        source: "worker",
      });

      // Active habit cannot be restored.
      const restoreActive = yield* Effect.exit(
        memory.restoreProvisionalHabit({ projectId, habitId: habitA.id }),
      );
      expect(Exit.isFailure(restoreActive)).toBe(true);

      // Promote habitA, then verify promote / keep / dismiss / restore all fail with Conflict.
      const promotedA = yield* memory.promoteProvisionalHabit({ projectId, habitId: habitA.id });
      expect(promotedA.habit.status).toBe("promoted");
      const forbiddenAfterPromote = [
        yield* Effect.exit(
          memory.promoteProvisionalHabit({ projectId, habitId: habitA.id }).pipe(Effect.asVoid),
        ),
        yield* Effect.exit(
          memory.keepProvisionalHabit({ projectId, habitId: habitA.id }).pipe(Effect.asVoid),
        ),
        yield* Effect.exit(
          memory.dismissProvisionalHabit({ projectId, habitId: habitA.id }).pipe(Effect.asVoid),
        ),
        yield* Effect.exit(
          memory.restoreProvisionalHabit({ projectId, habitId: habitA.id }).pipe(Effect.asVoid),
        ),
      ];
      for (const res of forbiddenAfterPromote) {
        expect(Exit.isFailure(res)).toBe(true);
      }

      // Dismiss habitB, then verify promote / keep / dismiss fail until restored.
      const dismissedB = yield* memory.dismissProvisionalHabit({ projectId, habitId: habitB.id });
      expect(dismissedB.status).toBe("dismissed");
      const forbiddenAfterDismiss = [
        yield* Effect.exit(
          memory.promoteProvisionalHabit({ projectId, habitId: habitB.id }).pipe(Effect.asVoid),
        ),
        yield* Effect.exit(
          memory.keepProvisionalHabit({ projectId, habitId: habitB.id }).pipe(Effect.asVoid),
        ),
        yield* Effect.exit(
          memory.dismissProvisionalHabit({ projectId, habitId: habitB.id }).pipe(Effect.asVoid),
        ),
      ];
      for (const res of forbiddenAfterDismiss) {
        expect(Exit.isFailure(res)).toBe(true);
      }

      // Concurrent promote vs dismiss on habitC: serialized under writeMutex so exactly one wins.
      const [promoteExit, dismissExit] = yield* Effect.all(
        [
          Effect.exit(
            memory.promoteProvisionalHabit({ projectId, habitId: habitC.id }).pipe(Effect.asVoid),
          ),
          Effect.exit(
            memory.dismissProvisionalHabit({ projectId, habitId: habitC.id }).pipe(Effect.asVoid),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const outcomes = [promoteExit, dismissExit];
      expect(outcomes.filter((outcome) => Exit.isSuccess(outcome))).toHaveLength(1);
      expect(outcomes.filter((outcome) => Exit.isFailure(outcome))).toHaveLength(1);
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "listProvisionalHabits and getSnapshot are strictly read-only when projecting inactivity staleness, while pruneStaleProvisionalHabits dismisses inactive habits atomically",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T12:00:00.000Z"));
      const { projectId, memory } = yield* setup();
      const hub = yield* ProjectHubService.ProjectHubService;
      const db = yield* ProjectHubDb.ProjectHubDb;

      const habit = yield* memory.proposeProvisionalHabit({
        projectId,
        title: "Read-only staleness check",
        ruleText: "Keep list and snapshot calls side-effect free.",
        source: "dream",
      });

      yield* TestClock.adjust("15 days");

      // Both listProvisionalHabits and hub.getSnapshot project status='stale', staleReason='inactive'.
      const listed = yield* memory.listProvisionalHabits(projectId);
      expect(listed.find((h) => h.id === habit.id)).toMatchObject({
        status: "stale",
        staleReason: "inactive",
      });
      const snapshot = yield* hub.getSnapshot(projectId);
      expect(snapshot.provisionalHabits?.find((h) => h.id === habit.id)).toMatchObject({
        status: "stale",
        staleReason: "inactive",
      });

      // Underlying SQLite row was NOT mutated by either read call.
      const rowsAfterReads = yield* db.sql<{
        readonly status: string;
        readonly stale_reason: string | null;
      }>`
        SELECT status, stale_reason FROM hub_provisional_habits WHERE id = ${habit.id}
      `;
      expect(rowsAfterReads).toEqual([{ status: "active", stale_reason: null }]);

      // Explicit pruneStaleProvisionalHabits dismisses inactive habits atomically in SQL.
      const pruned = yield* memory.pruneStaleProvisionalHabits({ projectId });
      expect(pruned.dismissedCount).toBe(1);
      expect(pruned.habits[0]?.id).toBe(habit.id);
      expect(pruned.habits[0]?.status).toBe("dismissed");
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "out-of-order superseded composer model syncs do not mark habits stale for the superseded model",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T12:00:00.000Z"));
      const hub = yield* ProjectHubService.ProjectHubService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = ProjectId.make("proj-habits-model-watermark");
      const coordThreadId = ThreadId.make("thread-coord-watermark");
      const modelA = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      };
      const modelB = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      };

      yield* hub.enable({
        projectId,
        coordinatorModelSelection: modelA,
        createCoordinatorThread: false,
      });
      yield* hub.updateConfig({ projectId, coordinatorThreadId: coordThreadId });
      // Advance to modelB via composer sequence 5.
      expect(
        yield* hub.syncCoordinatorModelFromComposer({
          threadId: coordThreadId,
          modelSelection: modelB,
          eventSequence: 5,
        }),
      ).toBe(true);

      const habitOnB = yield* memory.proposeProvisionalHabit({
        projectId,
        title: "Model B habit",
        ruleText: "Keep model B habit active against stale events.",
        source: "coordinator",
      });
      expect(habitOnB.sourceModelKey).toBe("antigravity/gemini-4-neon");

      // Superseded composer event (sequence 2 < 5) trying to revert to modelA is ignored.
      expect(
        yield* hub.syncCoordinatorModelFromComposer({
          threadId: coordThreadId,
          modelSelection: modelA,
          eventSequence: 2,
        }),
      ).toBe(false);

      const habitsAfterStaleEvent = yield* memory.listProvisionalHabits(projectId);
      expect(habitsAfterStaleEvent.find((h) => h.id === habitOnB.id)?.status).toBe("active");
    }).pipe(Effect.provide(testLayer())),
);
