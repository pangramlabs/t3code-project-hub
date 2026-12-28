import { it } from "@effect/vitest";
import {
  PrimaryConnectionTarget,
  resetClientAnalyticsStateForTest,
  runConnectedClientAnalytics,
} from "@t3tools/client-runtime/connection";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type { ClientAnalyticsEventInput } from "@t3tools/contracts/analytics";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import { markPendingRedirectSignIn } from "../components/clerk/authRedirect";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  activateManagedRelayAuthentication,
  createManagedRelayAccountService,
  deactivateManagedRelayAuthentication,
} from "./managedAuth";

vi.mock("@clerk/react", () => ({
  useClerk: vi.fn(),
}));

vi.mock("../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(),
  },
}));

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

afterEach(() => {
  deactivateManagedRelayAuthentication();
  resetClientAnalyticsStateForTest();
  vi.unstubAllGlobals();
});

const drainQueuedAnalytics = Effect.gen(function* () {
  const recorded: Array<ClientAnalyticsEventInput> = [];
  const envId = EnvironmentId.make("env:managed-auth-test");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const fiber = yield* runConnectedClientAnalytics({
        prepared: {
          environmentId: envId,
          socketUrl: "ws://127.0.0.1:3773/ws?connectionMethod=direct",
          target: new PrimaryConnectionTarget({
            environmentId: envId,
            label: "Local",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773/ws",
          }),
        },
        client: {
          [WS_METHODS.serverRecordClientAnalytics]: (event: ClientAnalyticsEventInput) =>
            Effect.sync(() => {
              recorded.push(event);
              return { recorded: true };
            }),
        } as never,
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
    }),
  );
  return recorded.filter((entry) => entry.event !== "client.session.started");
});

const flushMicrotasks = Effect.promise(async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
});

function makeFakeClerk(userId: string) {
  return {
    clerk: {
      session: { getToken: vi.fn().mockResolvedValue("token") },
      addListener: (
        fn: (resources: {
          readonly client?: { readonly id?: string | null };
          readonly user?: { readonly id: string } | null;
        }) => void,
      ) => {
        fn({ client: { id: "client_1" }, user: { id: userId } });
        return () => undefined;
      },
    } as never,
  };
}

describe("managed relay authentication", () => {
  it.effect("clears all token access synchronously before account cleanup can fail", () =>
    Effect.gen(function* () {
      activateManagedRelayAuthentication("account-1", async () => "account-1-token");
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");
      const token = yield* Effect.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((session) => session.readClerkToken()),
      );
      expect(token).toBe("account-1-token");

      deactivateManagedRelayAuthentication();
      const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(
        () => undefined,
      );

      expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
      yield* Effect.promise(() => cleanup);
    }),
  );

  it.effect(
    "emits onboarding.signed_in once after a redirect sign-in and not on normal reloads",
    () =>
      Effect.gen(function* () {
        const entries = new Map<string, string>();
        vi.stubGlobal("window", {
          sessionStorage: {
            getItem: (key: string) => entries.get(key) ?? null,
            setItem: (key: string, value: string) => {
              entries.set(key, value);
            },
            removeItem: (key: string) => {
              entries.delete(key);
            },
          },
        });

        // Normal page reload already signed in (no pending redirect marker): emits nothing.
        const reloadService = createManagedRelayAccountService();
        const detachReload = reloadService.attach(makeFakeClerk("user-1").clerk);
        yield* flushMicrotasks;
        detachReload();
        expect(yield* drainQueuedAnalytics).toEqual([]);

        // Redirect-based sign-in returning to a fresh page already signed in: emits once.
        markPendingRedirectSignIn();
        const redirectService = createManagedRelayAccountService();
        const detachRedirect = redirectService.attach(makeFakeClerk("user-1").clerk);
        yield* flushMicrotasks;
        detachRedirect();
        expect(yield* drainQueuedAnalytics).toEqual([
          {
            event: "onboarding.signed_in",
            isAccountSwitch: false,
          },
        ]);

        // Subsequent reload after the redirect marker was consumed: emits nothing.
        const secondReloadService = createManagedRelayAccountService();
        const detachSecondReload = secondReloadService.attach(makeFakeClerk("user-1").clerk);
        yield* flushMicrotasks;
        detachSecondReload();
        expect(yield* drainQueuedAnalytics).toEqual([]);
      }),
  );
});
