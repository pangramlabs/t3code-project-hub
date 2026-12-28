import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  ApnsDeliveryJobPayload,
  ApnsNotificationPayload,
  makeApnsDeliveryJobPayload,
  SignedApnsDeliveryJob,
  signApnsDeliveryJob,
  verifySignedApnsDeliveryJob,
} from "./apnsDeliveryJobs.ts";

const secret = Redacted.make("queue-signing-secret");

describe("apnsDeliveryJobs", () => {
  it.effect("rejects tampered signed queue jobs", () =>
    Effect.gen(function* () {
      const payload = makeApnsDeliveryJobPayload({
        kind: "live_activity_end",
        userId: "user-1",
        deviceId: "device-1",
        token: "token-1",
        aggregate: null,
        createdAt: "2026-05-25T00:00:00.000Z",
        expiresAt: "2026-05-25T00:05:00.000Z",
        jobId: "job-1",
      });
      const signed = yield* signApnsDeliveryJob({ secret, payload });
      expect(yield* verifySignedApnsDeliveryJob({ secret, job: signed, nowMs: 0 })).toEqual(
        payload,
      );
      const tampered = {
        ...signed,
        payload: {
          ...signed.payload,
          target: {
            ...signed.payload.target,
            token: "attacker-token",
          },
        },
      };

      const result = yield* Effect.flip(
        verifySignedApnsDeliveryJob({
          secret,
          job: tampered,
          nowMs: 0,
        }),
      );

      expect(result).toMatchObject({
        _tag: "ApnsDeliveryJobSignatureInvalid",
        jobId: "job-1",
        kind: "live_activity_end",
        userId: "user-1",
        deviceId: "device-1",
        message: "Invalid signature for APNs delivery job job-1.",
      });
    }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
  );

  describe("choice pushes", () => {
    const {
      actionIds: _actionIds,
      actionTarget: _actionTarget,
      ...legacyNotificationFields
    } = ApnsNotificationPayload.fields;
    // The queue job schema of a relay build that predates choice pushes.
    const LegacySignedApnsDeliveryJob = Schema.Struct({
      algorithm: Schema.Literal("hmac-sha256"),
      payload: Schema.Struct({
        ...ApnsDeliveryJobPayload.fields,
        notification: Schema.NullOr(Schema.Struct(legacyNotificationFields)),
      }),
      signature: Schema.String,
    });
    const throughQueue = <S extends Schema.Top>(schema: S, job: unknown) =>
      Schema.decodeUnknownEffect(schema)(JSON.parse(JSON.stringify(job))).pipe(Effect.orDie);
    const choicePayload = makeApnsDeliveryJobPayload({
      kind: "push_notification",
      userId: "user-1",
      deviceId: "device-1",
      token: "token-1",
      aggregate: null,
      notification: {
        title: "Coordinator · Project",
        body: "Ship?\nA. Yes\nB. No",
        environmentId: "env-1",
        threadId: "thread-1",
        deepLink: "/project-hub/env-1/project-1/overview",
        actionIds: ["yes", "no"],
        actionTarget: {
          environmentId: "env-1",
          projectId: ProjectId.make("project-1"),
          outboxId: "outbox-1",
          revision: 0,
        },
      },
      createdAt: "2026-05-25T00:00:00.000Z",
      expiresAt: "2026-05-25T00:05:00.000Z",
      jobId: "job-choice",
    });

    it.effect("verifies a choice job, and an older consumer still delivers its plain alert", () =>
      Effect.gen(function* () {
        const signed = yield* signApnsDeliveryJob({ secret, payload: choicePayload });

        const current = yield* throughQueue(SignedApnsDeliveryJob, signed);
        expect(yield* verifySignedApnsDeliveryJob({ secret, job: current, nowMs: 0 })).toEqual(
          choicePayload,
        );

        // A rollback consumer drops the choice fields while decoding, then checks `signature`.
        const legacy = yield* throughQueue(LegacySignedApnsDeliveryJob, signed);
        expect(legacy.payload.notification).not.toHaveProperty("actionIds");
        const delivered = yield* verifySignedApnsDeliveryJob({ secret, job: legacy, nowMs: 0 });
        expect(delivered.notification).toMatchObject({ body: "Ship?\nA. Yes\nB. No" });
        expect(delivered.notification).not.toHaveProperty("actionTarget");
      }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
    );

    it.effect("rejects choice fields the full-payload signature does not cover", () =>
      Effect.gen(function* () {
        const signed = yield* signApnsDeliveryJob({ secret, payload: choicePayload });
        const { choiceSignature: _choiceSignature, ...withoutChoiceSignature } = signed;
        const retargeted = {
          ...signed,
          payload: {
            ...signed.payload,
            notification: {
              ...signed.payload.notification!,
              actionTarget: {
                ...signed.payload.notification!.actionTarget!,
                environmentId: "env-2",
              },
            },
          },
        };
        const {
          actionIds: _ids,
          actionTarget: _target,
          ...plainNotification
        } = choicePayload.notification!;
        const plainSigned = yield* signApnsDeliveryJob({
          secret,
          payload: { ...choicePayload, notification: plainNotification },
        });
        const injected = { ...plainSigned, payload: choicePayload };

        expect(signed.choiceSignature).toBeDefined();
        expect(plainSigned).not.toHaveProperty("choiceSignature");
        for (const job of [withoutChoiceSignature, retargeted, injected]) {
          const error = yield* Effect.flip(verifySignedApnsDeliveryJob({ secret, job, nowMs: 0 }));
          expect(error._tag).toBe("ApnsDeliveryJobSignatureInvalid");
        }
      }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
    );
  });

  describe("children summaries on Live Activity jobs", () => {
    const { children: _children, ...legacyRowFields } = RelayAgentActivityAggregateRow.fields;
    const LegacyAggregate = Schema.Struct({
      ...RelayAgentActivityAggregateState.fields,
      activities: Schema.Array(Schema.Struct(legacyRowFields)),
    });
    const LegacySignedApnsDeliveryJob = Schema.Struct({
      algorithm: Schema.Literal("hmac-sha256"),
      payload: Schema.Struct({
        ...ApnsDeliveryJobPayload.fields,
        aggregate: Schema.NullOr(LegacyAggregate),
      }),
      signature: Schema.String,
    });
    const throughQueue = <S extends Schema.Top>(schema: S, job: unknown) =>
      Schema.decodeUnknownEffect(schema)(JSON.parse(JSON.stringify(job))).pipe(Effect.orDie);
    const childrenPayload = makeApnsDeliveryJobPayload({
      kind: "live_activity_update",
      userId: "user-1",
      deviceId: "device-1",
      token: "token-1",
      aggregate: {
        title: "T3 Code",
        subtitle: "Agent work in progress",
        activeCount: 1,
        updatedAt: "2026-05-25T00:00:00.000Z",
        activities: [
          {
            environmentId: EnvironmentId.make("env-1"),
            threadId: ThreadId.make("thread-1"),
            projectTitle: "Project",
            threadTitle: "Coordinator · Project",
            modelTitle: "model",
            phase: "running",
            status: "Working",
            updatedAt: "2026-05-25T00:00:00.000Z",
            deepLink: "/project-hub/env-1/project-1/overview",
            children: {
              activeCount: 2,
              titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
              waitingCount: 0,
            },
          },
        ],
      },
      createdAt: "2026-05-25T00:00:00.000Z",
      expiresAt: "2026-05-25T00:05:00.000Z",
      jobId: "job-children",
    });

    it.effect("verifies children summaries and remains rollback-safe for older consumers", () =>
      Effect.gen(function* () {
        const signed = yield* signApnsDeliveryJob({ secret, payload: childrenPayload });
        expect(signed.childrenSignature).toBeDefined();

        const current = yield* throughQueue(SignedApnsDeliveryJob, signed);
        expect(yield* verifySignedApnsDeliveryJob({ secret, job: current, nowMs: 0 })).toEqual(
          childrenPayload,
        );

        const legacy = yield* throughQueue(LegacySignedApnsDeliveryJob, signed);
        expect(legacy.payload.aggregate?.activities[0]).not.toHaveProperty("children");
        const delivered = yield* verifySignedApnsDeliveryJob({ secret, job: legacy, nowMs: 0 });
        expect(delivered.aggregate?.activities[0]?.threadTitle).toBe("Coordinator · Project");

        // Aggregates without children still carry childrenSignature from new producers so consumers
        // can distinguish them from legacy producers that never serialized children.
        const plainPayload = makeApnsDeliveryJobPayload({
          kind: "live_activity_update",
          userId: "user-1",
          deviceId: "device-1",
          token: "token-1",
          aggregate: {
            ...childrenPayload.aggregate!,
            activities: childrenPayload.aggregate!.activities.map(
              ({ children: _ignored, ...row }) => row,
            ),
          },
          createdAt: "2026-05-25T00:00:00.000Z",
          expiresAt: "2026-05-25T00:05:00.000Z",
          jobId: "job-plain-aggregate",
        });
        const plainSigned = yield* signApnsDeliveryJob({ secret, payload: plainPayload });
        expect(plainSigned.childrenSignature).toBeDefined();
        expect(yield* verifySignedApnsDeliveryJob({ secret, job: plainSigned, nowMs: 0 })).toEqual(
          plainPayload,
        );
      }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
    );

    it.effect("rejects missing or tampered childrenSignature", () =>
      Effect.gen(function* () {
        const signed = yield* signApnsDeliveryJob({ secret, payload: childrenPayload });
        const { childrenSignature: _missing, ...withoutChildrenSignature } = signed;
        const tampered = {
          ...signed,
          payload: {
            ...signed.payload,
            aggregate: {
              ...signed.payload.aggregate!,
              activities: [
                {
                  ...signed.payload.aggregate!.activities[0]!,
                  children: { activeCount: 99, titles: ["spoofed"], waitingCount: 0 },
                },
              ],
            },
          },
        };
        for (const job of [withoutChildrenSignature, tampered]) {
          const error = yield* Effect.flip(verifySignedApnsDeliveryJob({ secret, job, nowMs: 0 }));
          expect(error._tag).toBe("ApnsDeliveryJobSignatureInvalid");
        }
      }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
    );
  });
});
