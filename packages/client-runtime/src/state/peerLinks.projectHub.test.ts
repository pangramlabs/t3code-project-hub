import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PeerLinkError,
  type PeerLink,
  type PeerLinkSummary,
  type PeerLinkTestResult,
} from "@t3tools/contracts/peerLink";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createPeerLinkEnvironmentAtoms,
  isPeerLinkTestUnsupportedCause,
  peerLinkTestErrorMessage,
} from "./peerLinks.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const sourceId = EnvironmentId.make("devbox");
const targetId = EnvironmentId.make("macbook");
const now = DateTime.makeUnsafe("2026-12-30T12:00:00.000Z");

const makeLink = (overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: targetId,
  label: "MacBook Air",
  urls: ["https://macbook.tail.ts.net"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-01-25T00:00:00.000Z"),
  lastReachedAt: now,
  lastError: null,
  status: "reachable",
  ...overrides,
});

function makeHarness(handlers: {
  readonly list: () => Effect.Effect<{ readonly links: ReadonlyArray<PeerLinkSummary> }>;
  readonly test: (input: {
    readonly environmentId: EnvironmentId;
  }) => Effect.Effect<PeerLinkTestResult, PeerLinkError | RpcClientError.RpcClientError>;
  readonly link?: () => Effect.Effect<PeerLink, PeerLinkError>;
}) {
  return Effect.gen(function* () {
    const client = {
      [WS_METHODS.peerLinksList]: () => handlers.list(),
      [WS_METHODS.peerLinksNames]: () => Effect.succeed({ links: [] }),
      [WS_METHODS.peerLinksTest]: (input: { readonly environmentId: EnvironmentId }) =>
        handlers.test(input),
      [WS_METHODS.peerLinksLink]: () => handlers.link?.() ?? Effect.succeed(makeLink()),
    } as unknown as RpcSession["client"];

    const sessionRef = yield* SubscriptionRef.make(Option.some({ client } as RpcSession));
    const stateRef = yield* SubscriptionRef.make({
      phase: "connected" as const,
      lastFailure: null,
      confirmedResumes: 0,
    });
    const supervisor = EnvironmentSupervisor.of({
      target: { environmentId: sourceId, label: "devbox" },
      session: sessionRef,
      state: stateRef,
    } as unknown as EnvironmentSupervisor["Service"]);

    const run: EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry["Service"]["followStream"] = (_id, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor, supervisor);

    const envRegistry = EnvironmentRegistry.of({
      run,
      followStream,
      changes: () =>
        Stream.make([
          { phase: "connected", lastFailure: null, confirmedResumes: 0 },
          Option.some({ client } as RpcSession),
        ]),
    } as unknown as EnvironmentRegistry["Service"]);

    const runtime = Atom.runtime(Layer.succeed(EnvironmentRegistry, envRegistry));
    const peerLinks = createPeerLinkEnvironmentAtoms(runtime);
    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => AtomRegistry.make()),
      (r) => Effect.sync(() => r.dispose()),
    );
    const sessionAtom = createEnvironmentSessionAtoms(runtime).sessionStateAtom(sourceId);
    yield* AtomRegistry.mount(registry, sessionAtom);
    registry.ensureNode(sessionAtom).setInitialValue(
      AsyncResult.success({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: [],
          sessionMethods: [],
          sessionCookieName: "test",
        },
        scopes: [AuthAccessWriteScope],
      }),
    );
    return { peerLinks, registry };
  });
}

describe("peerLinks client-runtime testPeerLink & testState", () => {
  it("guards testPeerLink with AuthAccessWriteScope", () => {
    const peerLinks = createPeerLinkEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry, {} as EnvironmentRegistry["Service"])),
    );
    expect(peerLinks.testPeerLink.requiredScopes()).toEqual([AuthAccessWriteScope]);
  });

  it("classifies older-server unsupported RPC failures separately from PeerLinkError", () => {
    const unsupportedDefect = Cause.fail(
      new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: 'Unknown request tag: "peerLinks.test"',
          cause: undefined,
        }),
      }),
    );
    expect(isPeerLinkTestUnsupportedCause(unsupportedDefect)).toBe(true);
    expect(
      peerLinkTestErrorMessage({
        status: "error",
        unsupported: true,
        error: new Error("Unknown request tag: peerLinks.test"),
      }),
    ).toContain("older version of T3 Code");

    const unexpectedDefect = Cause.fail(
      new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "An unexpected internal failure occurred",
          cause: undefined,
        }),
      }),
    );
    expect(isPeerLinkTestUnsupportedCause(unexpectedDefect)).toBe(false);

    const realPeerError = Cause.fail(
      new PeerLinkError({ reason: "unknown_link", message: "No link to that environment." }),
    );
    expect(isPeerLinkTestUnsupportedCause(realPeerError)).toBe(false);
    expect(
      peerLinkTestErrorMessage({
        status: "error",
        unsupported: false,
        error: new PeerLinkError({
          reason: "unknown_link",
          message: "No link to that environment.",
        }),
      }),
    ).toBe("No link to that environment.");
  });

  it.effect(
    "transitions idle -> testing -> done, refreshes peer links, and resets after re-link or newer list failure",
    () =>
      Effect.gen(function* () {
        let currentLinks: ReadonlyArray<PeerLinkSummary> = [
          makeLink({ lastError: "Stale failure before test" }),
        ];
        const gate = yield* Deferred.make<PeerLinkTestResult>();
        let testCalls = 0;

        const { peerLinks, registry } = yield* makeHarness({
          list: () => Effect.sync(() => ({ links: currentLinks })),
          test: () =>
            Effect.gen(function* () {
              testCalls += 1;
              return yield* Deferred.await(gate);
            }),
        });

        const listAtom = peerLinks.list({ environmentId: sourceId, input: {} });
        const stateAtom = peerLinks.testState({
          environmentId: sourceId,
          targetEnvironmentId: targetId,
        });
        yield* AtomRegistry.mount(registry, listAtom);
        yield* AtomRegistry.mount(registry, stateAtom);

        const initialList = yield* AtomRegistry.getResult(registry, listAtom, {
          suspendOnWaiting: true,
        });
        expect(initialList.links[0]?.lastError).toBe("Stale failure before test");
        expect(registry.get(stateAtom)).toEqual({ status: "idle" });

        // Start two concurrent test runs — singleFlight deduplicates to 1 RPC.
        const firstRun = yield* peerLinks.testPeerLink
          .run(registry, { environmentId: sourceId, input: { environmentId: targetId } })
          .pipe(Effect.forkChild);
        const secondRun = yield* peerLinks.testPeerLink
          .run(registry, { environmentId: sourceId, input: { environmentId: targetId } })
          .pipe(Effect.forkChild);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(stateAtom)).toMatchObject({ status: "testing" });

        currentLinks = [makeLink({ lastError: null })];
        const okResult: PeerLinkTestResult = {
          ok: true,
          kind: "ok",
          message: "Connected to MacBook Air and verified authenticated MCP access.",
          nextStep: "This link is healthy and ready to use.",
        };
        yield* Deferred.succeed(gate, okResult);

        expect(yield* Fiber.join(firstRun)).toEqual(okResult);
        expect(yield* Fiber.join(secondRun)).toEqual(okResult);
        expect(testCalls).toBe(1);
        expect(registry.get(stateAtom)).toEqual({ status: "done", result: okResult });

        const refreshed = yield* AtomRegistry.getResult(registry, listAtom, {
          suspendOnWaiting: true,
        });
        expect(refreshed.links[0]?.lastError).toBeNull();

        // A later list refresh reporting a fresh error clears the stale `ok: true` test state.
        currentLinks = [
          makeLink({ lastError: "The linked environment no longer accepts this link." }),
        ];
        registry.refresh(listAtom);
        const afterFailure = yield* AtomRegistry.getResult(registry, listAtom, {
          suspendOnWaiting: true,
        });
        expect(afterFailure.links[0]?.lastError).toContain("no longer accepts");
        expect(registry.get(stateAtom)).toEqual({ status: "idle" });
      }).pipe(Effect.scoped),
  );

  it.effect("records graceful unsupported state when an older server rejects peerLinks.test", () =>
    Effect.gen(function* () {
      const { peerLinks, registry } = yield* makeHarness({
        list: () => Effect.succeed({ links: [makeLink()] }),
        test: () =>
          Effect.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: 'Method not found: "peerLinks.test"',
                cause: undefined,
              }),
            }),
          ),
      });

      const stateAtom = peerLinks.testState({
        environmentId: sourceId,
        targetEnvironmentId: targetId,
      });
      yield* AtomRegistry.mount(registry, stateAtom);

      const exit = yield* peerLinks.testPeerLink
        .run(registry, { environmentId: sourceId, input: { environmentId: targetId } })
        .pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");

      const state = registry.get(stateAtom);
      expect(state.status).toBe("error");
      if (state.status === "error") {
        expect(state.unsupported).toBe(true);
        expect(peerLinkTestErrorMessage(state)).toContain("older version of T3 Code");
      }

      // Re-linking resets the error test state back to idle.
      const linked = yield* peerLinks.link.run(registry, {
        environmentId: sourceId,
        input: {
          url: "https://macbook.tail.ts.net",
          pairingCode: "CODE",
          access: "full-access",
        },
      });
      expect(linked.environmentId).toBe(targetId);
      expect(registry.get(stateAtom)).toEqual({ status: "idle" });
    }).pipe(Effect.scoped),
  );

  it.effect("does not let an in-flight slow Test overwrite a newer Re-link reset", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<PeerLinkTestResult>();
      const { peerLinks, registry } = yield* makeHarness({
        list: () => Effect.succeed({ links: [makeLink()] }),
        test: () => Deferred.await(gate),
      });

      const stateAtom = peerLinks.testState({
        environmentId: sourceId,
        targetEnvironmentId: targetId,
      });
      yield* AtomRegistry.mount(registry, stateAtom);

      const slowProbe = yield* peerLinks.testPeerLink
        .run(registry, { environmentId: sourceId, input: { environmentId: targetId } })
        .pipe(Effect.forkChild);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(registry.get(stateAtom)).toMatchObject({ status: "testing" });

      // Re-link succeeds while the older probe is still in flight, resetting state to idle.
      yield* peerLinks.link.run(registry, {
        environmentId: sourceId,
        input: {
          url: "https://macbook.tail.ts.net",
          pairingCode: "CODE",
          access: "full-access",
        },
      });
      expect(registry.get(stateAtom)).toEqual({ status: "idle" });

      // Late probe resolves as revoked; it must not clobber the newer re-link state.
      const revokedResult: PeerLinkTestResult = {
        ok: false,
        kind: "revoked",
        message: "MacBook Air no longer accepts this link.",
        nextStep: "Click Re-link to issue a fresh credential without forgetting this link.",
      };
      yield* Deferred.succeed(gate, revokedResult);
      yield* Fiber.join(slowProbe);
      expect(registry.get(stateAtom)).toEqual({ status: "idle" });
    }).pipe(Effect.scoped),
  );
});
