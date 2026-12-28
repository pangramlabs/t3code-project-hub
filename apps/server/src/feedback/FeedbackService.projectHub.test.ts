import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import * as Analytics from "../telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import { FEEDBACK_NO_DESTINATION_MESSAGE, FeedbackInput } from "./FeedbackReport.ts";
import { listFeedbackReports } from "./FeedbackList.ts";
import * as Feedback from "./FeedbackService.ts";
import * as Store from "./FeedbackStore.ts";

const threadId = ThreadId.make("thread:feedback-hub");
const instanceId = ProviderInstanceId.make("work-codex");

const decodeFeedbackInput = Schema.decodeSync(FeedbackInput);

const makeInput = (userRequested: boolean) =>
  decodeFeedbackInput({
    kind: "bug",
    subject: "t3_thread_read",
    expected: "Returns the thread activity cleanly.",
    actual: "Returned an error.",
    workaround: "",
    userRequested,
  });

it.effect("refuses every report and stores nothing without an ingest destination", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<readonly [string, unknown]>>([]);
    const cards = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const shell: OrchestrationV2ThreadShell = {
      ...liveThreadShell(threadId),
      providerInstanceId: instanceId,
    };
    const unused = () => Effect.die("unused");
    const layer = Feedback.layer(() => ["t3_thread_read", "t3_feedback"]).pipe(
      Layer.provideMerge(Store.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(Threads.ThreadManagementService, {
            getThreadShell: () => Effect.succeed(shell),
            dispatch: (command: unknown) =>
              Ref.update(cards, (rows) => [...rows, command]).pipe(
                Effect.as({ sequence: 1, storedEvents: [] }),
              ),
          } as unknown as Threads.ThreadManagementService["Service"]),
          Settings.layerTest({
            agentFeedback: { mode: "auto" as AgentFeedbackMode },
          }),
          Layer.succeed(
            Analytics.AnalyticsService,
            makeTestAnalytics((event, properties) =>
              Ref.update(events, (rows) => [...rows, [event, properties] as const]).pipe(
                Effect.as(true),
              ),
            ),
          ),
          Layer.succeed(Projects.ProjectService, {
            getById: () =>
              Effect.succeedSome({
                title: "Acme Payments",
                workspaceRoot: "/srv/acme-app",
              } as unknown as Project),
            create: unused,
          } as unknown as Projects.ProjectService["Service"]),
          Layer.succeed(Providers.ProviderRegistry, {
            getProviders: Effect.succeed([
              {
                instanceId,
                driver: "codex",
                auth: { status: "authenticated" },
                models: [{ slug: "gpt-5.5", isCustom: false }],
              } as unknown as ServerProvider,
            ]),
          } as unknown as Providers.ProviderRegistry["Service"]),
          NodeCrypto.layerSecureRandom,
          ToolFailures.layer,
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );

    yield* Effect.gen(function* () {
      const feedback = yield* Feedback.FeedbackService;
      for (const report of [makeInput(false), makeInput(true)]) {
        const error = yield* Effect.flip(feedback.submit(report, { source: "mcp", threadId }));
        expect(error._tag).toBe("FeedbackNoDestinationError");
        expect(error.message).toBe(FEEDBACK_NO_DESTINATION_MESSAGE);
      }
      expect(yield* listFeedbackReports).toEqual([]);
    }).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      Effect.provide(layer),
    );

    expect(yield* Ref.get(events)).toEqual([]);
    expect(yield* Ref.get(cards)).toEqual([]);
  }),
);
