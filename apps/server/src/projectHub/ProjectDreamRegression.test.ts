import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProjectHubSnapshot } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError, ProjectHubValidationError } from "./ProjectHubErrors.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

const MODEL: ModelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };
const encodeProjectHubSnapshot = Schema.encodeSync(ProjectHubSnapshot);

const makeRootDir = (prefix: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.makeTempDirectoryScoped({ prefix: `t3-dream-regression-${prefix}-` }),
  );

const testLayer = (rootDir: string, executor: ProjectDreamService.ProjectDreamExecutorPort) =>
  ProjectHubLayer.layerTest(
    rootDir,
    undefined,
    undefined,
    Layer.succeed(ProjectDreamService.ProjectDreamExecutor, executor),
  ).pipe(Layer.provideMerge(NodeServices.layer));

/** A worker that starts, never settles, and reports each start. */
const recordingWorker = (
  onStart: (dreamRunId: string) => Effect.Effect<void> = () => Effect.void,
) => {
  const started: Array<string> = [];
  const executor: ProjectDreamService.ProjectDreamExecutorPort = {
    start: (input) =>
      Effect.gen(function* () {
        started.push(input.dreamRunId);
        yield* onStart(input.dreamRunId);
        return { threadId: ThreadId.make(`dream-thread-${started.length}`) };
      }),
    isSettled: () => Effect.succeed(false),
    stop: () => Effect.void,
    archive: () => Effect.void,
  };
  return { started, executor };
};

/** A worker whose start fails with `detail`, as a provider error would. */
const failingWorker = (detail: () => string): ProjectDreamService.ProjectDreamExecutorPort => ({
  start: () =>
    Effect.fail(
      new ProjectHubStorageError({ operation: "dream.executor.start", cause: new Error(detail()) }),
    ),
  isSettled: () => Effect.succeed(true),
  stop: () => Effect.void,
  archive: () => Effect.void,
});

/** Enables a Hub with a dream model but no nightly timer, so only the test's timers fire. */
const enableHub = Effect.fn("test.enableHub")(function* (projectId: ProjectId) {
  const hub = yield* ProjectHubService.ProjectHubService;
  yield* hub.enable({
    projectId,
    coordinatorModelSelection: null,
    dreamConfig: { enabled: false, modelSelection: MODEL },
    createCoordinatorThread: false,
  });
  yield* (yield* ProjectHubConfigService.ProjectHubConfigService).updateExisting({
    projectId,
    dreamConfig: { enabled: true },
  });
});

const insertFailedRun = (projectId: ProjectId, id: string, errorMessage: string, at: string) =>
  Effect.flatMap(
    ProjectHubDb.ProjectHubDb,
    (db) => db.sql`
      INSERT INTO hub_dream_runs (
        id, project_id, trigger, status, model_selection_json, summary,
        changed_paths_json, revisions_json, error_message, started_at, completed_at, reverted_at
      ) VALUES (
        ${id}, ${projectId}, 'manual', 'failed', NULL, '', '[]', '[]', ${errorMessage}, ${at}, ${at}, NULL
      )
    `,
  );

it.effect(
  "a scheduled dream timer queues a durable run that waits out a running dream and drains after restart",
  () =>
    Effect.gen(function* () {
      const worker = recordingWorker();
      yield* Effect.gen(function* () {
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const timers = yield* ProjectTimerService.ProjectTimerService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const projectId = ProjectId.make("proj-durable-timer");
        yield* enableHub(projectId);
        // An unread note, so the scheduled run has work and starts a worker.
        yield* memory.write({
          projectId,
          relPath: "episodic/2026-11-29.md",
          content: "# Session\n- Decided: exports are CSV only.\n",
          actorKind: "worker",
        });

        const manual = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(manual.status).toBe("running");

        yield* timers.create({
          projectId,
          kind: "dream",
          title: "Nightly dream",
          promptHint: "Consolidate nightly",
          schedule: { type: "once", runAt: "2020-01-01T00:00:00.000Z" },
        });
        expect(yield* timers.fireDueTimers("2020-01-01T00:05:00.000Z")).toHaveLength(1);

        // The queued run is kept, never dropped, while the manual dream runs.
        expect(yield* dreams.processQueuedDreams("2020-01-01T00:05:00.000Z")).toEqual([]);
        const whileBusy = yield* dreams.listRuns(projectId);
        expect(whileBusy.some((r) => r.status === "queued" && r.trigger === "scheduled")).toBe(
          true,
        );

        yield* dreams.finishDream({ projectId, dreamRunId: manual.id, summary: "Done." });
        const drained = yield* dreams.processQueuedDreams("2020-01-01T00:06:00.000Z");
        expect(drained).toHaveLength(1);
        expect(drained[0]?.trigger).toBe("scheduled");
        expect(drained[0]?.status).toBe("running");
        expect(worker.started).toEqual([manual.id, drained[0]?.id]);
      }).pipe(Effect.provide(testLayer(yield* makeRootDir("durable-timer"), worker.executor)));

      // A run queued before a restart is drained when the runtime starts.
      const queuedStarted = yield* Deferred.make<string>();
      const restartWorker = recordingWorker((id) =>
        Deferred.succeed(queuedStarted, id).pipe(Effect.asVoid),
      );
      yield* Effect.gen(function* () {
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const timers = yield* ProjectTimerService.ProjectTimerService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const projectId = ProjectId.make("proj-restart-queued");
        yield* enableHub(projectId);
        yield* memory.write({
          projectId,
          relPath: "episodic/2026-11-29.md",
          content: "# Session\n- Survive restart.\n",
          actorKind: "worker",
        });
        yield* timers.create({
          projectId,
          kind: "dream",
          title: "Pre-restart scheduled dream",
          promptHint: "Survive restart",
          schedule: { type: "once", runAt: "2020-01-01T00:00:00.000Z" },
        });
        yield* timers.fireDueTimers("2020-01-01T00:01:00.000Z");
        const [queued] = yield* dreams.listRuns(projectId);
        expect(queued?.status).toBe("queued");

        yield* runtime.start();
        expect(yield* Deferred.await(queuedStarted)).toBe(queued?.id);
        const [run] = yield* dreams.listRuns(projectId);
        expect(run?.trigger).toBe("scheduled");
        expect(run?.status).toBe("running");
      }).pipe(
        Effect.provide(testLayer(yield* makeRootDir("restart-queued"), restartWorker.executor)),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("the dream drain never drops a wakeup that arrives as the previous drain exits", () =>
  Effect.gen(function* () {
    const rootDir = yield* makeRootDir("exit-race");
    const call2AboutToExit = yield* Deferred.make<void>();
    const releaseCall2Exit = yield* Deferred.make<void>();
    const dream2Started = yield* Deferred.make<void>();
    let processCalls = 0;
    const worker = recordingWorker(() =>
      worker.started.length === 2
        ? Deferred.succeed(dream2Started, undefined).pipe(Effect.asVoid)
        : Effect.void,
    );

    const dbLayer = ProjectHubDb.layerMemory(rootDir);
    const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
    const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
    const baseCore = Layer.mergeAll(
      dbLayer,
      configLayer,
      ProjectMemoryService.layer.pipe(Layer.provideMerge(configLayer)),
      ProjectArtifactService.layer.pipe(Layer.provideMerge(configLayer)),
      ProjectBoardService.layer.pipe(Layer.provideMerge(configLayer)),
      inboxLayer,
      ProjectHubEventFeeders.layer.pipe(Layer.provideMerge(inboxLayer)),
      ProjectOutboxService.layer.pipe(Layer.provideMerge(inboxLayer)),
      ProjectTimerService.layer.pipe(Layer.provideMerge(inboxLayer)),
    );
    const realDreamLayer = ProjectDreamService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          baseCore,
          Layer.succeed(ProjectDreamService.ProjectDreamExecutor, worker.executor),
        ),
      ),
    );
    // Call #2 of processQueuedDreamsForProject pauses just before returning [].
    const instrumentedDreamLayer = Layer.effect(
      ProjectDreamService.ProjectDreamService,
      Effect.gen(function* () {
        const real = yield* ProjectDreamService.ProjectDreamService;
        return ProjectDreamService.ProjectDreamService.of({
          ...real,
          processQueuedDreamsForProject: (projectId, overrideNowIso) =>
            Effect.gen(function* () {
              processCalls += 1;
              const callNum = processCalls;
              const result = yield* real.processQueuedDreamsForProject(projectId, overrideNowIso);
              if (callNum === 2) {
                expect(result).toHaveLength(0);
                yield* Deferred.succeed(call2AboutToExit, undefined);
                yield* Deferred.await(releaseCall2Exit);
              }
              return result;
            }),
        });
      }),
    ).pipe(Layer.provide(realDreamLayer));
    const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
      Layer.provide(ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort),
      Layer.provideMerge(baseCore),
    );
    const env = ProjectHubRuntime.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          rotationLayer,
          instrumentedDreamLayer,
          ProjectHubRuntime.layerDefaultCoordinatorDispatcher,
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    yield* Effect.gen(function* () {
      const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
      const timers = yield* ProjectTimerService.ProjectTimerService;
      const dreams = yield* ProjectDreamService.ProjectDreamService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const projectId = ProjectId.make("proj-exit-race");
      yield* configService.upsert({
        projectId,
        enabled: true,
        goal: "Exit race test",
        coordinatorModelSelection: null,
        dreamConfig: { enabled: true, modelSelection: MODEL },
      });
      // An unread note, so each scheduled run has work and starts a worker.
      yield* (yield* ProjectMemoryService.ProjectMemoryService).write({
        projectId,
        relPath: "episodic/2026-11-29.md",
        content: "# Session\n- A fact.\n",
        actorKind: "worker",
      });
      yield* runtime.start();
      yield* Effect.yieldNow;

      // Drain #1 starts dream 1, then pauses in call #2 before returning [].
      yield* timers.create({
        projectId,
        kind: "dream",
        title: "One-shot dream 1",
        promptHint: "first",
        schedule: { type: "once", runAt: "2020-01-01T00:00:00.000Z" },
      });
      yield* timers.fireDueTimers("2020-01-01T00:01:00.000Z");
      yield* Deferred.await(call2AboutToExit);

      // Dream 1 finishes and dream 2 is queued right as drain #1 is about to exit.
      const [first] = yield* dreams.listRuns(projectId);
      expect(first?.status).toBe("running");
      yield* dreams.finishDream({ projectId, dreamRunId: first!.id, summary: "Dream 1." });
      yield* timers.create({
        projectId,
        kind: "dream",
        title: "One-shot dream 2",
        promptHint: "second",
        schedule: { type: "once", runAt: "2020-01-01T00:02:00.000Z" },
      });
      yield* timers.fireDueTimers("2020-01-01T00:03:00.000Z");
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      yield* Deferred.succeed(releaseCall2Exit, undefined);
      yield* Deferred.await(dream2Started);
      const runs = yield* dreams.listRuns(projectId);
      expect(runs.map((run) => run.status).toSorted()).toEqual(["completed", "running"]);
    }).pipe(Effect.provide(env));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "failed runs redact secrets and carry a classified error read back through listRuns",
  () =>
    Effect.gen(function* () {
      const selection: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex",
      };
      const classify = (message: string) =>
        ProjectDreamService.classifyDreamErrorDiagnostic(message, selection)?.category;
      expect(classify("dream.executor.start: 401 Unauthorized invalid api_key")).toBe("auth");
      expect(classify("dream.executor.start: Request timed out after 30s")).toBe("timeout");
      expect(classify("dream.executor.start: 429 rate limit exceeded")).toBe("rate_limit");
      expect(classify("dream.executor.start: model 'gpt-legacy' not found (404)")).toBe(
        "model_unavailable",
      );
      expect(
        classify("dream.executor.start: OpenAI is off. Turn it on in Settings → Providers."),
      ).toBe("provider_unavailable");

      const executor = failingWorker(
        () =>
          "401 Unauthorized with Authorization: Bearer super_secret_token_999 and api_key=sk-proj-secretvalue1234567890",
      );
      yield* Effect.gen(function* () {
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const projectId = ProjectId.make("proj-dream-secret-redact");
        yield* enableHub(projectId);

        const failedRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(failedRun.status).toBe("failed");
        expect(failedRun.errorMessage).not.toContain("super_secret_token_999");
        expect(failedRun.errorMessage).not.toContain("sk-proj-secretvalue1234567890");
        expect(failedRun.errorMessage).toContain("[REDACTED]");
        const [listed] = yield* dreams.listRuns(projectId);
        expect(listed?.diagnostics?.error).toEqual({
          provider: "claude",
          model: "haiku",
          stage: "worker",
          category: "auth",
          hint: "Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.",
        });
      }).pipe(Effect.provide(testLayer(yield* makeRootDir("secret-redact"), executor)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "JSON-quoted credentials are redacted on write and unsanitized stored rows are sanitized on read",
  () =>
    Effect.gen(function* () {
      const executor = failingWorker(
        () =>
          '401 Unauthorized {"api_key": "json_secret_111", "apiKey": "camel_secret_222", "token": "tok_secret_333", "access_token": "acc_secret_444", "authorization": "Bearer bearer_secret_555", "password": "pw_secret_666", "secret": "raw_secret_777"}',
      );
      yield* Effect.gen(function* () {
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const projectId = ProjectId.make("proj-dream-json-secrets");
        yield* enableHub(projectId);

        const failedRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(failedRun.status).toBe("failed");
        for (const leaked of [
          "json_secret_111",
          "camel_secret_222",
          "tok_secret_333",
          "acc_secret_444",
          "bearer_secret_555",
          "pw_secret_666",
          "raw_secret_777",
        ]) {
          expect(failedRun.errorMessage).not.toContain(leaked);
        }
        expect(failedRun.errorMessage).toContain("[REDACTED]");

        yield* insertFailedRun(
          projectId,
          "dream-stored-secret-row",
          '401 failed {"apiKey": "legacy_leaked_key_999", "access_token": "legacy_acc_888"}',
          "2026-11-28T01:00:00.000Z",
        );
        const stored = (yield* dreams.listRuns(projectId, 10)).find(
          (run) => run.id === "dream-stored-secret-row",
        );
        expect(stored?.errorMessage).not.toContain("legacy_leaked_key_999");
        expect(stored?.errorMessage).not.toContain("legacy_acc_888");
        expect(stored?.errorMessage).toContain("[REDACTED]");
        expect(stored?.diagnostics?.error?.category).toBe("auth");
      }).pipe(Effect.provide(testLayer(yield* makeRootDir("json-secrets"), executor)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "multi-value credential arrays, HTTP headers, and nested credential objects are redacted on write and on read",
  () =>
    Effect.gen(function* () {
      const rawLiveError = [
        '401 Unauthorized {"set-cookie": ["sid=secret1; HttpOnly", "csrf=secret2"], "credential": {"clientId": "cid_live_1", "nested": {"raw": "nested_secret_live_2"}}, "session": {"id": "sess_live_3", "tokens": ["tok_live_a", "tok_live_b"]}, "status": 401}',
        "Set-Cookie: sid=hdr_secret_1; Path=/; HttpOnly, csrf=hdr_secret_2; Secure",
        "Cookie: sid=hdr_cookie_1; csrf=hdr_cookie_2",
        "Authorization: Bearer hdr_bearer_secret_3 extra_sig",
        "X-Api-Key: hdr_xapikey_secret_4",
      ].join("\n");
      const redact = ProjectDreamService.redactSecretsFromErrorText;

      // Flattened Authorization headers with trailing components redact in full.
      expect(
        redact(
          'HTTP 401 failed: Authorization: Digest username="alice", realm="api", nonce="nonce_secret_1", response="resp_secret_2"',
        ),
      ).toBe("HTTP 401 failed: Authorization: [REDACTED]");
      expect(
        redact(
          "HTTP 403 failed: Proxy-Authorization: AWS4-HMAC-SHA256 Credential=AKIA1234567890123456/20261128/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=sig_secret_3",
        ),
      ).toBe("HTTP 403 failed: Proxy-Authorization: [REDACTED]");
      for (const partial of [
        'HTTP 401 failed: Authorization: [REDACTED] realm="api", response="legacy_tail_secret_4"',
        'HTTP 401 failed: Authorization: Digest username="a]lice", realm="api", nonce="nonce_secret_5", response="resp_secret_6"',
        "HTTP 401 failed: Authorization: [REDACTED], nonce: tail_secret_7, response: tail_secret_8",
        'HTTP 401 failed: Authorization: [REDACTED], "response": "tail_secret_9"',
      ]) {
        expect(redact(partial)).toBe("HTTP 401 failed: Authorization: [REDACTED]");
      }
      expect(
        redact(
          'HTTP 401 failed: Authorization: Digest response="d]igest_secret_10" Cookie: sid=cookie_secret_11',
        ),
      ).toBe("HTTP 401 failed: Authorization: [REDACTED] Cookie: [REDACTED]");
      expect(
        redact(
          '{"detail": "Authorization: Digest username=\\"a]lice\\", response=\\"json_secret_12\\"", "status": 401}',
        ),
      ).toBe('{"detail": "Authorization: [REDACTED]');

      const executor = failingWorker(() => rawLiveError);
      yield* Effect.gen(function* () {
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const projectId = ProjectId.make("proj-dream-structured-secrets");
        yield* enableHub(projectId);

        const failedRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(failedRun.status).toBe("failed");
        for (const secret of [
          "secret1",
          "secret2",
          "cid_live_1",
          "nested_secret_live_2",
          "sess_live_3",
          "tok_live_a",
          "tok_live_b",
          "hdr_secret_1",
          "hdr_secret_2",
          "hdr_cookie_1",
          "hdr_cookie_2",
          "hdr_bearer_secret_3",
          "extra_sig",
          "hdr_xapikey_secret_4",
        ]) {
          expect(failedRun.errorMessage).not.toContain(secret);
        }
        for (const kept of [
          '"set-cookie": "[REDACTED]"',
          '"credential": "[REDACTED]"',
          '"session": "[REDACTED]"',
          '"status": 401',
          "Set-Cookie: [REDACTED]",
          "Cookie: [REDACTED]",
          "Authorization: [REDACTED]",
          "X-Api-Key: [REDACTED]",
        ]) {
          expect(failedRun.errorMessage).toContain(kept);
        }
        expect(failedRun.errorMessage).not.toContain("[REDACTED]]");
        expect(redact(failedRun.errorMessage!)).toBe(failedRun.errorMessage);

        yield* insertFailedRun(
          projectId,
          "dream-stored-structured-1",
          [
            '401 failed {"set-cookie": ["sid=hist_secret1; HttpOnly", "csrf=hist_secret2"], "credential": {"nested": {"raw": "hist_nested_secret3"}}}',
            "Set-Cookie: sid=hist_hdr1; Path=/; HttpOnly, csrf=hist_hdr2; Secure",
            'HTTP 401 flattened Authorization: Digest username="alice", response="hist_digest_secret4"',
            'HTTP 401 flattened Authorization: Digest username="a]lice", response="hist_digest_secret5"',
            "HTTP 401 flattened Authorization: [REDACTED], nonce: hist_tail_secret6",
          ].join("\n"),
          "2026-11-28T01:00:00.000Z",
        );
        yield* insertFailedRun(
          projectId,
          "dream-stored-structured-2",
          '401 failed {"body": "{\\"set-cookie\\": [\\"sid=esc_secret1; HttpOnly\\", \\"csrf=esc_secret2\\"], \\"credential\\": {\\"raw\\": \\"esc_nested3\\"}}", "status": 401}',
          "2026-11-28T01:05:00.000Z",
        );
        const listed = yield* dreams.listRuns(projectId, 10);
        const hist1 = listed.find((run) => run.id === "dream-stored-structured-1");
        for (const secret of [
          "hist_secret1",
          "hist_secret2",
          "hist_nested_secret3",
          "hist_hdr1",
          "hist_hdr2",
          "hist_digest_secret4",
          "hist_digest_secret5",
          "hist_tail_secret6",
        ]) {
          expect(hist1?.errorMessage).not.toContain(secret);
        }
        expect(hist1?.errorMessage).toContain('"set-cookie": "[REDACTED]"');
        expect(hist1?.errorMessage).toContain('"credential": "[REDACTED]"');
        expect(hist1?.errorMessage).toContain("Set-Cookie: [REDACTED]");
        expect(hist1?.errorMessage).toContain("Authorization: [REDACTED]");

        const hist2 = listed.find((run) => run.id === "dream-stored-structured-2");
        for (const secret of ["esc_secret1", "esc_secret2", "esc_nested3"]) {
          expect(hist2?.errorMessage).not.toContain(secret);
        }
        expect(hist2?.errorMessage).toContain('\\"set-cookie\\": \\"[REDACTED]\\"');
        expect(hist2?.errorMessage).toContain('\\"credential\\": \\"[REDACTED]\\"');
        expect(hist2?.errorMessage).toContain('"status": 401');
      }).pipe(Effect.provide(testLayer(yield* makeRootDir("structured-secrets"), executor)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "Authorization redaction fails closed on JSON-escaped and backslash-terminated quotes on write and on read",
  () =>
    Effect.gen(function* () {
      const repros = [
        JSON.stringify({
          detail: String.raw`Authorization: Digest username="a\"]b", response="SYNTH_DIGEST_TAIL"`,
          status: 401,
        }),
        "HTTP 401 source=" +
          JSON.stringify("C:\\") +
          ' Authorization: Digest username="alice", response="SYNTH_NEW_TAIL"',
        JSON.stringify({ log: 'x\nAuthorization: Digest response="SYNTH_ESCAPED_NEWLINE"' }),
      ];
      const expectNoSynth = (text: string | null | undefined) => {
        expect(text).toContain("Authorization: [REDACTED]");
        expect(text).not.toContain("SYNTH_");
        const twice = ProjectDreamService.redactSecretsFromErrorText(text!);
        expect(twice).not.toContain("SYNTH_");
        expect(twice).toBe(text);
      };
      for (const repro of repros) {
        expectNoSynth(ProjectDreamService.redactSecretsFromErrorText(repro));
      }

      let detail = repros[0]!;
      const executor = failingWorker(() => detail);
      yield* Effect.gen(function* () {
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const projectId = ProjectId.make("proj-dream-auth-fail-closed");
        yield* enableHub(projectId);

        for (const repro of repros) {
          detail = repro;
          const failedRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          expect(failedRun.status).toBe("failed");
          expectNoSynth(failedRun.errorMessage);
        }
        for (const [index, repro] of repros.entries()) {
          yield* insertFailedRun(
            projectId,
            `dream-stored-auth-${index}`,
            repro,
            `2026-11-28T02:0${index}:00.000Z`,
          );
        }
        const listed = yield* dreams.listRuns(projectId, 10);
        for (const index of repros.keys()) {
          const run = listed.find((candidate) => candidate.id === `dream-stored-auth-${index}`);
          expect(run).toBeDefined();
          expectNoSynth(run?.errorMessage);
        }
      }).pipe(Effect.provide(testLayer(yield* makeRootDir("auth-fail-closed"), executor)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "malformed stored runs decode to safe values so the snapshot still encodes, and a well-formed run reverts",
  () =>
    Effect.gen(function* () {
      const worker = recordingWorker();
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const projectId = ProjectId.make("proj-dream-decode");
        yield* enableHub(projectId);

        const before = yield* memory.read(projectId, "decisions.md");
        const run = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        yield* memory.append({
          projectId,
          relPath: "decisions.md",
          text: "- 2026-11-30: exports are CSV only.",
          actorKind: "dream",
          dreamRunId: run.id,
        });
        yield* dreams.finishDream({ projectId, dreamRunId: run.id, summary: "Done." });

        yield* db.sql`
          INSERT INTO hub_dream_runs (
            id, project_id, trigger, status, model_selection_json, summary,
            changed_paths_json, revisions_json, error_message, started_at, completed_at, reverted_at
          ) VALUES
            (
              'dream-malformed-entries', ${projectId}, 'idle', 'completed',
              ${JSON.stringify({ bogus: true })}, 'Malformed entries row',
              ${JSON.stringify(["MEMORY.md", "   ", 42])},
              ${JSON.stringify([
                { relPath: "MEMORY.md", beforeRevision: 1, afterRevision: 2 },
                { garbage: true },
              ])},
              NULL, '2026-11-27T01:30:00.000Z', '2026-11-27T01:31:00.000Z', NULL
            ),
            (
              'dream-corrupt-json', ${projectId}, 'invalid_trigger', 'completed',
              '{corrupt', 'Corrupt json row', '{corrupt', '{corrupt',
              NULL, '2026-11-27T01:00:00.000Z', '2026-11-27T01:01:00.000Z', NULL
            )
        `;

        const encoded = encodeProjectHubSnapshot(yield* hub.getSnapshot(projectId));
        const encodedRuns = encoded.recentDreamRuns ?? [];
        const malformed = encodedRuns.find((r) => r.id === "dream-malformed-entries");
        expect(malformed?.modelSelection).toBeNull();
        expect(malformed?.changedPaths).toEqual(["MEMORY.md"]);
        expect(malformed?.revisions).toEqual([]);
        const corrupt = encodedRuns.find((r) => r.id === "dream-corrupt-json");
        expect(corrupt?.trigger).toBe("manual");
        expect(corrupt?.modelSelection).toBeNull();
        expect(corrupt?.changedPaths).toEqual([]);
        expect(corrupt?.revisions).toEqual([]);
        const good = encodedRuns.find((r) => r.id === run.id);
        expect(good?.revisions).toEqual([
          expect.objectContaining({
            relPath: "decisions.md",
            beforeRevision: before.revision,
            afterRevision: before.revision + 1,
          }),
        ]);

        // A run that changed files but has no usable revision record fails closed.
        const memoryBefore = yield* memory.read(projectId, "MEMORY.md");
        const malformedRevert = yield* Effect.exit(
          dreams.revertDreamRun({ projectId, dreamRunId: "dream-malformed-entries" }),
        );
        expect(Exit.isFailure(malformedRevert)).toBe(true);
        if (Exit.isFailure(malformedRevert)) {
          const error = Cause.squash(malformedRevert.cause);
          expect(error).toBeInstanceOf(ProjectHubValidationError);
          expect(String(error)).toContain("has no usable revision record");
        }
        expect((yield* memory.read(projectId, "MEMORY.md")).revision).toBe(memoryBefore.revision);
        const malformedAfter = (yield* dreams.listRuns(projectId)).find(
          (r) => r.id === "dream-malformed-entries",
        );
        expect(malformedAfter?.status).toBe("completed");

        expect((yield* dreams.revertDreamRun({ projectId, dreamRunId: run.id })).status).toBe(
          "reverted",
        );
        expect((yield* memory.read(projectId, "decisions.md")).content).toBe(before.content);
      }).pipe(Effect.provide(testLayer(yield* makeRootDir("decode"), worker.executor)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a revert restores summary and pinned for files whose revision rows carry no metadata, as pre-v3 imports do",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worker = recordingWorker();
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const projectId = ProjectId.make("proj-null-revision-metadata");
        yield* enableHub(projectId);

        const decisions = yield* memory.write({
          projectId,
          relPath: "decisions.md",
          content: "# Original Pre-v3 Decisions\nKeep summary and pinned=true.\n",
          summary: "Original pre-v3 decision summary",
          pinned: true,
          actorKind: "user",
        });
        const topic = yield* memory.write({
          projectId,
          relPath: "topics/legacy-empty.md",
          content: "# Original Pre-v3 Empty Summary Topic\n",
          summary: "",
          pinned: false,
          actorKind: "user",
        });
        // Pre-v3 transfer bundles carry no summary or pinned on revisions.
        yield* db.sql`
          UPDATE hub_memory_revisions
          SET summary = NULL, pinned = NULL
          WHERE project_id = ${projectId}
            AND rel_path IN ('decisions.md', 'topics/legacy-empty.md')
        `;

        const run = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        yield* memory.write({
          projectId,
          relPath: "decisions.md",
          content: "# Dream Overwritten Decisions\n",
          summary: "Dream overwritten summary",
          pinned: false,
          expectedRevision: decisions.revision,
          actorKind: "dream",
          dreamRunId: run.id,
        });
        yield* memory.write({
          projectId,
          relPath: "topics/legacy-empty.md",
          content: "# Dream Overwritten Empty-Summary Topic\n",
          summary: "Dream added summary",
          pinned: true,
          expectedRevision: topic.revision,
          actorKind: "dream",
          dreamRunId: run.id,
        });
        const finished = yield* dreams.finishDream({
          projectId,
          dreamRunId: run.id,
          summary: "Flipped metadata.",
        });
        expect(finished.revisions).toHaveLength(2);
        const decEntry = finished.revisions.find((r) => r.relPath === "decisions.md");
        const topicEntry = finished.revisions.find((r) => r.relPath === "topics/legacy-empty.md");
        expect(decEntry?.beforeSummary).toBe("Original pre-v3 decision summary");
        expect(decEntry?.beforePinned).toBe(true);
        expect(topicEntry?.beforeSummary).toBe("");
        expect(topicEntry?.beforePinned).toBe(false);

        expect((yield* dreams.revertDreamRun({ projectId, dreamRunId: run.id })).status).toBe(
          "reverted",
        );
        const decAfter = yield* memory.read(projectId, "decisions.md");
        expect(decAfter.content).toBe(decisions.content);
        expect(decAfter.summary).toBe("Original pre-v3 decision summary");
        expect(decAfter.pinned).toBe(true);
        const topicAfter = yield* memory.read(projectId, "topics/legacy-empty.md");
        expect(topicAfter.content).toBe(topic.content);
        expect(topicAfter.summary).toBe("");
        expect(topicAfter.pinned).toBe(false);
        expect(
          yield* nodeFs.readFileString(path.join(db.memoryDir(projectId), "decisions.md")),
        ).toBe(decisions.content);
        expect(
          yield* nodeFs.readFileString(
            path.join(db.memoryDir(projectId), "topics/legacy-empty.md"),
          ),
        ).toBe(topic.content);
      }).pipe(Effect.provide(testLayer(yield* makeRootDir("null-metadata"), worker.executor)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
