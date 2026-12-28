import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import * as ApnsClient from "./ApnsClient.ts";
import { sanitizeApnsNotificationPayload, withActivityActions } from "./agentActivityPayloads.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";

const layerTest = ApnsClient.layer.pipe(
  Layer.provide(ApnsProviderTokens.layer),
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unexpected APNs HTTP request")),
    ),
  ),
);

describe("ApnsClient", () => {
  const now = DateTime.makeUnsafe(0);
  const state: RelayAgentActivityAggregateState = {
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: 1,
    updatedAt: DateTime.formatIso(now),
    activities: [
      {
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("thread"),
        projectTitle: "Project",
        threadTitle: "Thread",
        modelTitle: "gpt-5.4",
        phase: "running" as const,
        status: "Working",
        updatedAt: DateTime.formatIso(now),
        deepLink: "/",
      },
    ],
  };

  it.effect("names the lettered category and the answer target on a choice push", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const actionTarget = {
        environmentId: "env",
        projectId: ProjectId.make("project-1"),
        outboxId: "outbox-1",
        revision: 2,
      };
      const request = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "Coordinator · Project",
          body: "Ship?\nA. Yes\nB. No",
          environmentId: "env",
          threadId: "thread",
          deepLink: "/project-hub/env/project-1/overview",
          actionIds: ["yes", "no"],
          actionTarget,
        },
      });

      expect(request.payload).toMatchObject({
        aps: { category: "hub-choice-2", alert: { body: "Ship?\nA. Yes\nB. No" } },
        body: {
          environmentId: "env",
          deepLink: "/project-hub/env/project-1/overview",
          outboxEnvironmentId: "env",
          projectId: "project-1",
          outboxId: "outbox-1",
          outboxRevision: 2,
          actionIds: ["yes", "no"],
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fits a choice push with long multibyte options within the APNs 4096-byte limit", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const notification = withActivityActions(
        sanitizeApnsNotificationPayload({
          title: "😀".repeat(120),
          body: "Input: Project",
          environmentId: "11111111-2222-3333-4444-555555555555",
          threadId: "11111111-2222-3333-4444-555555555555",
          deepLink: "/project-hub/11111111-2222-3333-4444-555555555555/project/overview",
        }),
        {
          environmentId: EnvironmentId.make("11111111-2222-3333-4444-555555555555"),
          threadId: ThreadId.make("11111111-2222-3333-4444-555555555555"),
          projectTitle: "Project",
          threadTitle: "Coordinator · Project",
          phase: "waiting_for_input",
          headline: "界".repeat(200),
          modelTitle: "model",
          updatedAt: DateTime.formatIso(now),
          deepLink: "/",
          actions: [0, 1, 2, 3].map((index) => ({
            id: `${index}`.repeat(64),
            label: `${index}${"界".repeat(199)}`,
          })),
          actionTarget: {
            projectId: ProjectId.make("p".repeat(64)),
            outboxId: "o".repeat(128),
            revision: 0,
          },
        },
        "11111111-2222-3333-4444-555555555555",
      );
      const request = apns.makePushNotificationRequest({ token: "push-token", notification });

      expect(notification.body.split("\n")).toHaveLength(5);
      expect(
        new TextEncoder().encode(JSON.stringify(request.payload)).byteLength,
      ).toBeLessThanOrEqual(4096);
      expect(ApnsClient.fitsPushNotificationLimit(notification)).toBe(true);
      expect(
        ApnsClient.fitsPushNotificationLimit({
          ...notification,
          body: "\u0001".repeat(700),
        }),
      ).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("sends a plain push when the row has no actions or is not waiting", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const notification = {
        title: "Thread",
        body: "Done: Project",
        environmentId: "env",
        threadId: "thread",
        deepLink: "/",
      };
      const completed = withActivityActions(
        notification,
        {
          environmentId: EnvironmentId.make("env"),
          threadId: ThreadId.make("thread"),
          projectTitle: "Project",
          threadTitle: "Thread",
          phase: "completed",
          headline: "Done",
          modelTitle: "model",
          updatedAt: DateTime.formatIso(now),
          deepLink: "/",
          actions: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          actionTarget: { projectId: ProjectId.make("p"), outboxId: "o", revision: 0 },
        },
        "env",
      );
      expect(completed).toBe(notification);
      const request = apns.makePushNotificationRequest({ token: "push-token", notification });
      expect(request.payload).not.toHaveProperty("aps.category");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fits Live Activity updates with multibyte children summaries within 4096 bytes", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const denseState: RelayAgentActivityAggregateState = {
        ...state,
        activeCount: 5,
        activities: Array.from({ length: 5 }, (_, index) => ({
          environmentId: EnvironmentId.make(`11111111-2222-3333-4444-55555555555${index}`),
          threadId: ThreadId.make(`aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee${index}`),
          projectTitle: "😀".repeat(60),
          threadTitle: "界".repeat(60),
          modelTitle: "gpt-5.4",
          phase: "running" as const,
          status: "Working",
          updatedAt: DateTime.formatIso(now),
          deepLink: `/project-hub/11111111-2222-3333-4444-55555555555${index}/project-${index}/overview`,
          children: {
            activeCount: 4,
            titles: ["🚀".repeat(24), "界".repeat(48), "✨".repeat(24)],
            waitingCount: 1,
            waitingRequestIds: ["req-internal-1"],
          },
        })),
      };
      const request = apns.makeLiveActivityRequest({
        event: "update",
        token: "token",
        state: denseState,
        nowEpochSeconds: 0,
        nowIso: DateTime.formatIso(now),
      });
      const encoded = JSON.stringify(request.payload);
      expect(new TextEncoder().encode(encoded).byteLength).toBeLessThanOrEqual(4096);
      expect(encoded).not.toContain("req-internal-1");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "drops optional row summaries before titles or rows when a Live Activity nears APNs' 4 KB limit",
    () =>
      Effect.gen(function* () {
        const apns = yield* ApnsClient.ApnsClient;
        const summaryHeavyState: RelayAgentActivityAggregateState = {
          ...state,
          activeCount: 5,
          activities: Array.from({ length: 5 }, (_, index) => ({
            environmentId: EnvironmentId.make(`11111111-2222-3333-4444-55555555555${index}`),
            threadId: ThreadId.make(`aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee${index}`),
            projectTitle: "T3 Code",
            threadTitle: `Task ${index} ${"界".repeat(60)}`,
            modelTitle: "gpt-5.4",
            phase: "completed" as const,
            status: "Done",
            summary: "🚀".repeat(60),
            updatedAt: DateTime.formatIso(now),
            deepLink: `/threads/11111111-2222-3333-4444-55555555555${index}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee${index}`,
          })),
        };
        const request = apns.makeLiveActivityRequest({
          event: "update",
          token: "token",
          state: summaryHeavyState,
          nowEpochSeconds: 0,
          nowIso: DateTime.formatIso(now),
        });
        const encoded = JSON.stringify(request.payload);
        expect(new TextEncoder().encode(encoded).byteLength).toBeLessThanOrEqual(4096);
        const contentProps = JSON.parse(
          (request.payload as { aps: { "content-state": { props: string } } }).aps["content-state"]
            .props,
        ) as RelayAgentActivityAggregateState;
        expect(contentProps.activities).toHaveLength(5);
        expect(contentProps.activities.every((row) => row.summary === undefined)).toBe(true);
        expect(contentProps.activities[0]?.threadTitle).toBe(`Task 0 ${"界".repeat(60)}`);
      }).pipe(Effect.provide(layerTest)),
  );
});
