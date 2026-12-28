import * as DesktopState from "./DesktopState.ts";
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- Hosted handoff test uses a real localhost listener without an OpenAI account.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import { codexAuthHandoffUrl, readCodexAuthDelivery } from "@t3tools/shared/codexAuthHandoff";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterAll, beforeEach, vi } from "vite-plus/test";

const clerkStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-clerk-"));
afterAll(() => {
  NodeFS.rmSync(clerkStateDir, { recursive: true, force: true });
});

const {
  createClerkBridgeMock,
  registerSchemesAsPrivilegedMock,
  requestSingleInstanceLockMock,
  storageAdapter,
  storageMock,
} = vi.hoisted(() => ({
  createClerkBridgeMock: vi.fn(),
  registerSchemesAsPrivilegedMock: vi.fn(),
  requestSingleInstanceLockMock: vi.fn(() => true),
  storageAdapter: {
    getItem: vi.fn(),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  },
  storageMock: vi.fn(),
}));

vi.mock("electron", () => ({
  protocol: {
    registerSchemesAsPrivileged: registerSchemesAsPrivilegedMock,
  },
}));

vi.mock("@clerk/electron", () => ({
  createClerkBridge: createClerkBridgeMock,
}));

vi.mock("@clerk/electron/storage", () => ({
  storage: storageMock,
}));
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopClerk from "./DesktopClerk.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { DesktopUserDataInitializationError } from "./DesktopUserData.ts";

const ignoreDialog = {
  showMessageBox: () => Effect.succeed({ response: 0 }),
} as unknown as ElectronDialog.ElectronDialog["Service"];

const ignoreWebLinks = DesktopWebLinks.DesktopWebLinks.of({
  receive: () => Effect.void,
  setRendererReady: () => Effect.void,
});

const layerDesktopClerk = (
  isDevelopment = true,
  events: string[] = [],
  platform: NodeJS.Platform = "darwin",
  fileSystemLayer: Layer.Layer<FileSystem.FileSystem> = FileSystem.layerNoop({
    exists: () => Effect.succeed(false),
  }),
  shell: ElectronShell.ElectronShell["Service"] = {
    openExternal: () => Effect.succeed(true),
    openSystemSettings: () => Effect.succeed(false),
    copyText: () => Effect.void,
    showItemInFolder: () => Effect.succeed(false),
  },
  listeners = new Map<string, (...args: unknown[]) => void>(),
  stateDir = clerkStateDir,
  personalOverlayUrlScheme: Option.Option<string> = Option.none(),
  personalOverlayExtraUrlSchemes: ReadonlyArray<string> = [],
) => {
  const branding = DesktopEnvironment.resolveDesktopAppBranding({
    isDevelopment,
    appVersion: "0.1.15",
  });
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir,
    isDevelopment,
    appVersion: "0.1.15",
    branding,
    displayName: branding.displayName,
    appDataDirectory: "/tmp/app-data",
    platform,
    personalOverlayUrlScheme,
    personalOverlayExtraUrlSchemes,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  const electronApp = {
    setPath: (name: string, value: string) =>
      Effect.sync(() => {
        events.push(`setPath:${name}:${value}`);
      }),
    requestSingleInstanceLock: () =>
      Effect.sync(() => {
        events.push("requestSingleInstanceLock");
        return requestSingleInstanceLockMock();
      }),
    quit: Effect.sync(() => {
      events.push("quit");
    }),
    on: (name: string, listener: (...args: unknown[]) => void) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push(`on:${name}`);
          listeners.set(name, listener);
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(name);
          }),
      ).pipe(Effect.asVoid),
  } as unknown as ElectronApp.ElectronApp["Service"];

  return DesktopClerk.layer.pipe(
    Layer.provide(DesktopState.layer),
    Layer.provide(
      Layer.mergeAll(
        NodePathLayer.layerPosix,
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
        Layer.succeed(ElectronApp.ElectronApp, electronApp),
        Layer.succeed(ElectronShell.ElectronShell, shell),
        fileSystemLayer,
      ),
    ),
  );
};

describe("DesktopClerk", () => {
  beforeEach(() => {
    createClerkBridgeMock.mockReset();
    registerSchemesAsPrivilegedMock.mockReset();
    requestSingleInstanceLockMock.mockReset().mockReturnValue(true);
    storageMock.mockReset();
  });

  it.each([
    {
      name: "packaged macOS",
      isDevelopment: false,
      platform: "darwin" as const,
      userData: "/tmp/app-data/t3code-v2",
    },
    {
      name: "packaged Linux",
      isDevelopment: false,
      platform: "linux" as const,
      userData: "/tmp/app-data/t3code-v2",
    },
    {
      name: "packaged Windows",
      isDevelopment: false,
      platform: "win32" as const,
      userData: "/tmp/app-data/t3code-v2",
    },
    {
      name: "development",
      isDevelopment: true,
      platform: "win32" as const,
      userData: "/tmp/app-data/t3code-dev",
    },
  ])(
    "creates the bridge before startup can yield to the event loop ($name)",
    ({ isDevelopment, platform, userData }) => {
      const events: string[] = [];
      storageMock.mockReturnValue(storageAdapter);
      createClerkBridgeMock.mockImplementation(() => {
        events.push("createClerkBridge");
        return { cleanup: vi.fn(), isPrimaryInstance: true };
      });
      registerSchemesAsPrivilegedMock.mockImplementation(() => {
        events.push("registerSchemesAsPrivileged");
      });
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The assertion IS that the layer builds synchronously; it.effect would mask a regression to async.
      Effect.runSync(
        Effect.scoped(
          Layer.build(
            layerDesktopClerk(isDevelopment, events, platform, DesktopPreReadyFileSystem.layer),
          ),
        ),
      );

      assert.deepEqual(events, [
        `setPath:userData:${userData}`,
        "requestSingleInstanceLock",
        "on:second-instance",
        "on:open-url",
        "on:open-file",
        "createClerkBridge",
        "registerSchemesAsPrivileged",
      ]);
      assert.deepEqual(storageMock.mock.calls, [
        [{ path: NodePath.join(NodePath.resolve(clerkStateDir), "clerk") }],
      ]);
      assert.strictEqual(createClerkBridgeMock.mock.calls[0]?.[0]?.storage, storageAdapter);
    },
  );

  it.effect.each([
    {
      name: "branded production overlay",
      isDevelopment: false,
      personalOverlayUrlScheme: Option.some("projecthub"),
      expectedScheme: "projecthub",
      expectedRegisteredSchemes: ["t3code", "t3code-dev", "projecthub"],
    },
    {
      name: "unbranded production",
      isDevelopment: false,
      personalOverlayUrlScheme: Option.none(),
      expectedScheme: "t3code",
      expectedRegisteredSchemes: ["t3code", "t3code-dev"],
    },
    {
      name: "development with overlay scheme",
      isDevelopment: true,
      personalOverlayUrlScheme: Option.some("projecthub"),
      expectedScheme: "t3code-dev",
      expectedRegisteredSchemes: ["t3code", "t3code-dev"],
    },
    {
      name: "unbranded development",
      isDevelopment: true,
      personalOverlayUrlScheme: Option.none(),
      expectedScheme: "t3code-dev",
      expectedRegisteredSchemes: ["t3code", "t3code-dev"],
    },
  ])(
    "passes the Clerk OAuth callback scheme and preserves desktop scheme privileges for $name",
    ({ isDevelopment, personalOverlayUrlScheme, expectedScheme, expectedRegisteredSchemes }) => {
      storageMock.mockReturnValue(storageAdapter);
      // Mirror @clerk/electron's internal registerSchemesAsPrivileged([scheme]) call.
      createClerkBridgeMock.mockImplementation((options: { renderer: { scheme: string } }) => {
        registerSchemesAsPrivilegedMock([
          {
            scheme: options.renderer.scheme,
            privileges: {
              standard: true,
              secure: true,
              supportFetchAPI: true,
              corsEnabled: true,
              stream: true,
            },
          },
        ]);
        return { cleanup: vi.fn(), isPrimaryInstance: true };
      });

      return Effect.sync(() => {
        assert.deepEqual(createClerkBridgeMock.mock.calls[0]?.[0]?.renderer, {
          scheme: expectedScheme,
          host: "app",
        });
        const finalCall = registerSchemesAsPrivilegedMock.mock.calls.at(-1)?.[0] as
          | ReadonlyArray<{
              readonly scheme: string;
              readonly privileges?: Readonly<Record<string, boolean>>;
            }>
          | undefined;
        assert.deepEqual(
          finalCall?.map((entry) => entry.scheme),
          expectedRegisteredSchemes,
        );
        const prodScheme = finalCall?.find((entry) => entry.scheme === "t3code");
        assert.deepEqual(prodScheme?.privileges, {
          standard: true,
          secure: true,
          supportFetchAPI: true,
          corsEnabled: true,
          stream: true,
          codeCache: true,
        });
      }).pipe(
        Effect.provide(
          layerDesktopClerk(
            isDevelopment,
            [],
            "darwin",
            undefined,
            undefined,
            undefined,
            clerkStateDir,
            personalOverlayUrlScheme,
          ),
        ),
      );
    },
  );
});

it.effect.each(["startup", "open-url", "early-second-instance"] as const)(
  "receives hosted web sign-in through the desktop %s handler",
  (entry) =>
    Effect.gen(function* () {
      storageMock.mockReturnValue(storageAdapter);
      createClerkBridgeMock.mockReturnValue({ cleanup: vi.fn(), isPrimaryInstance: true });
      const port = yield* Effect.promise(async () => {
        const server = NodeHttp.createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("address");
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return address.port;
      });
      const authorize = new URL("https://auth.openai.com/api/accounts/authorize");
      authorize.search = new URLSearchParams({
        client_id: "dynamic_agent_client",
        response_type: "code",
        redirect_uri: `http://127.0.0.1:${port}/auth/callback`,
        state: "a".repeat(43),
        code_challenge_method: "S256",
        code_challenge: "b".repeat(43),
      }).toString();
      const request = {
        authorizationUrl: authorize.toString(),
        returnUrl: "https://app.b3hub.dev/welcome#agents:remote-one",
        environmentId: EnvironmentId.make("remote-one"),
        instanceId: ProviderInstanceId.make("work"),
        flowId: "flow-one",
      };
      const link = codexAuthHandoffUrl(request, true);
      const delivered = Promise.withResolvers<string>();
      const shell = ElectronShell.ElectronShell.of({
        openExternal: (value) =>
          Effect.promise(async () => {
            const url = new URL(String(value));
            const callback = new URL(url.searchParams.get("redirect_uri")!);
            callback.search = new URLSearchParams({
              state: url.searchParams.get("state")!,
              code: "test-code",
              client_id: "oaiapp_test",
            }).toString();
            const response = await fetch(callback, { redirect: "manual" });
            delivered.resolve(response.headers.get("location")!);
            return true;
          }),
        openSystemSettings: () => Effect.succeed(false),
        copyText: () => Effect.void,
        showItemInFolder: () => Effect.succeed(false),
      });
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const electronApp = {
        whenReady: Effect.void,
        on: (name: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(name, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      yield* Effect.gen(function* () {
        const clerk = yield* DesktopClerk.DesktopClerk;
        if (entry === "early-second-instance") {
          listeners.get("second-instance")?.({}, ["t3", link]);
        }
        yield* clerk.configure();
        if (entry === "open-url") {
          const event = { preventDefault: vi.fn() };
          listeners.get("open-url")!(event, link);
          assert.strictEqual(event.preventDefault.mock.calls.length, 1);
        }
        const delivery = readCodexAuthDelivery(yield* Effect.promise(() => delivered.promise));
        assert.strictEqual(delivery?.environmentId, request.environmentId);
        assert.strictEqual(delivery?.instanceId, request.instanceId);
        assert.strictEqual(delivery?.flowId, request.flowId);
        assert.strictEqual(delivery?.returnUrl, request.returnUrl);
      }).pipe(
        Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, shell, listeners)),
        Effect.provideService(HostProcess.Arguments, entry === "startup" ? ["t3", link] : ["t3"]),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(
          ElectronWindow.ElectronWindow,
          {} as ElectronWindow.ElectronWindow["Service"],
        ),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
        Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
        Effect.provide(DesktopState.layer),
      );
    }),
);

it.effect("hands web and app links to the renderer and leaves other links alone", () =>
  Effect.gen(function* () {
    storageMock.mockReturnValue(storageAdapter);
    createClerkBridgeMock.mockReturnValue({ cleanup: vi.fn(), isPrimaryInstance: true });
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const electronApp = {
      whenReady: Effect.void,
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const received: Array<string> = [];
    const pairLink = "t3code://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dabc";
    const coexistPairLink =
      "t3code-hub://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Ddef";
    yield* Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      yield* clerk.configure();
      const open = (url: string) => {
        const event = { preventDefault: vi.fn() };
        listeners.get("open-url")!(event, url);
        return event.preventDefault.mock.calls.length;
      };
      assert.strictEqual(open("https://example.com/page"), 1);
      assert.strictEqual(open("http://localhost:3000/"), 1);
      assert.strictEqual(open("t3code://new?prompt=hi"), 1);
      assert.strictEqual(open("t3code://threads/env-1/thread-1"), 1);
      assert.strictEqual(open("t3code://project-hub/env-1/proj-1?tab=overview"), 1);
      assert.strictEqual(open("t3code-hub://project-hub/env-1/proj-1?tab=overview"), 1);
      assert.strictEqual(open(pairLink), 1);
      assert.strictEqual(open(coexistPairLink), 1);
      assert.strictEqual(open("t3code://pair"), 0);
      assert.strictEqual(open("mailto:hello@example.com"), 0);
      assert.strictEqual(open("t3code://somewhere-else"), 0);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(received, [
        "https://example.com/page",
        "http://localhost:3000/",
        "t3code://new?prompt=hi",
        "t3code://threads/env-1/thread-1",
        "t3code://project-hub/env-1/proj-1?tab=overview",
        "t3code-hub://project-hub/env-1/proj-1?tab=overview",
        pairLink,
        coexistPairLink,
      ]);
    }).pipe(
      Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(HostProcess.Arguments, ["t3"]),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provideService(
        DesktopWebLinks.DesktopWebLinks,
        DesktopWebLinks.DesktopWebLinks.of({
          receive: (url) => Effect.sync(() => void received.push(url)),
          setRendererReady: () => Effect.void,
        }),
      ),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provide(DesktopState.layer),
    );
  }),
);

it.effect.each([
  {
    name: "coexistence",
    scheme: "t3code-hub",
    extraSchemes: [],
    accepted: "t3code-hub",
    ignored: undefined,
  },
  // The personal build replaces Nightly, so upstream's hosted page still sends it t3code:// handoffs.
  {
    name: "rebranded replace",
    scheme: "projecthub",
    extraSchemes: ["t3code"],
    accepted: undefined,
    ignored: "t3code-hub",
  },
] as const)(
  "accepts the $name build's registered URL schemes for ChatGPT Codex auth handoff alongside Hub and pairing links",
  (flavor) =>
    Effect.gen(function* () {
      storageMock.mockReturnValue(storageAdapter);
      createClerkBridgeMock.mockReturnValue({ cleanup: vi.fn(), isPrimaryInstance: true });
      const port = yield* Effect.promise(async () => {
        const server = NodeHttp.createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("address");
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return address.port;
      });
      const authorize = new URL("https://auth.openai.com/api/accounts/authorize");
      authorize.search = new URLSearchParams({
        client_id: "dynamic_agent_client",
        response_type: "code",
        redirect_uri: `http://127.0.0.1:${port}/auth/callback`,
        state: "c".repeat(43),
        code_challenge_method: "S256",
        code_challenge: "d".repeat(43),
      }).toString();
      const request = {
        authorizationUrl: authorize.toString(),
        returnUrl: "https://app.b3hub.dev/welcome#agents:devbox-one",
        environmentId: EnvironmentId.make("devbox-one"),
        instanceId: ProviderInstanceId.make("personal"),
        flowId: "flow-coexist",
      };
      const coexistAuthLink = codexAuthHandoffUrl(request, false, flavor.accepted);
      const officialAuthLink = codexAuthHandoffUrl(request, false, flavor.ignored);
      const delivered = Promise.withResolvers<string>();
      const shell = ElectronShell.ElectronShell.of({
        openExternal: (value) =>
          Effect.promise(async () => {
            const url = new URL(String(value));
            const callback = new URL(url.searchParams.get("redirect_uri")!);
            callback.search = new URLSearchParams({
              state: url.searchParams.get("state")!,
              code: "coexist-code",
              client_id: "oaiapp_test",
            }).toString();
            const response = await fetch(callback, { redirect: "manual" });
            delivered.resolve(response.headers.get("location")!);
            return true;
          }),
        openSystemSettings: () => Effect.succeed(false),
        copyText: () => Effect.void,
        showItemInFolder: () => Effect.succeed(false),
      });
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const electronApp = {
        whenReady: Effect.void,
        on: (name: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(name, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      const received: Array<string> = [];
      const hubLink = `${flavor.scheme}://project-hub/devbox-one/proj-1?tab=overview`;
      const pairLink = `${flavor.scheme}://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dxyz`;

      yield* Effect.gen(function* () {
        const clerk = yield* DesktopClerk.DesktopClerk;
        yield* clerk.configure();

        // A scheme the build did not register is ignored.
        const ignoredEvent = { preventDefault: vi.fn() };
        listeners.get("open-url")!(ignoredEvent, officialAuthLink);
        assert.strictEqual(ignoredEvent.preventDefault.mock.calls.length, 0);

        // A registered scheme's auth handoff delivers the callback to the hosted returnUrl.
        const authEvent = { preventDefault: vi.fn() };
        listeners.get("open-url")!(authEvent, coexistAuthLink);
        assert.strictEqual(authEvent.preventDefault.mock.calls.length, 1);

        const delivery = readCodexAuthDelivery(yield* Effect.promise(() => delivered.promise));
        assert.strictEqual(delivery?.environmentId, request.environmentId);
        assert.strictEqual(delivery?.instanceId, request.instanceId);
        assert.strictEqual(delivery?.flowId, request.flowId);

        // Coexistence Hub and pairing links continue to flow cleanly alongside auth handoff.
        const hubEvent = { preventDefault: vi.fn() };
        listeners.get("open-url")!(hubEvent, hubLink);
        assert.strictEqual(hubEvent.preventDefault.mock.calls.length, 1);
        const pairEvent = { preventDefault: vi.fn() };
        listeners.get("open-url")!(pairEvent, pairLink);
        assert.strictEqual(pairEvent.preventDefault.mock.calls.length, 1);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(received, [hubLink, pairLink]);
      }).pipe(
        Effect.provide(
          layerDesktopClerk(
            false,
            [],
            "darwin",
            undefined,
            shell,
            listeners,
            clerkStateDir,
            Option.some(flavor.scheme),
            flavor.extraSchemes,
          ),
        ),
        Effect.provideService(HostProcess.Arguments, ["t3"]),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(
          ElectronWindow.ElectronWindow,
          {} as ElectronWindow.ElectronWindow["Service"],
        ),
        Effect.provideService(
          DesktopWebLinks.DesktopWebLinks,
          DesktopWebLinks.DesktopWebLinks.of({
            receive: (url) => Effect.sync(() => void received.push(url)),
            setRendererReady: () => Effect.void,
          }),
        ),
        Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
        Effect.provide(DesktopState.layer),
      );
    }),
);

it("fails closed before opening Clerk storage when coexistence baseDir or userdata symlinks to official ~/.t3", () => {
  storageMock.mockReturnValue(storageAdapter);
  createClerkBridgeMock.mockReturnValue({ cleanup: vi.fn(), isPrimaryInstance: true });

  const sandbox = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-clerk-symlink-guard-"));
  try {
    const officialBase = NodePath.join(sandbox, ".t3");
    const officialUserdata = NodePath.join(officialBase, "userdata");
    NodeFS.mkdirSync(officialUserdata, { recursive: true });
    const appDataDirectory = NodePath.join(sandbox, "Library", "Application Support");
    NodeFS.mkdirSync(appDataDirectory, { recursive: true });

    // Case 1: baked baseDir itself is a symlink to official ~/.t3
    const symlinkedBase = NodePath.join(sandbox, ".t3-project-hub-link");
    NodeFS.symlinkSync(officialBase, symlinkedBase);

    // Case 2: baked baseDir is real, but <bakedBaseDir>/userdata is a symlink to official ~/.t3/userdata
    const poisonedBase = NodePath.join(sandbox, ".t3-project-hub-userdata-link");
    NodeFS.mkdirSync(poisonedBase, { recursive: true });
    NodeFS.symlinkSync(officialUserdata, NodePath.join(poisonedBase, "userdata"));

    for (const scenario of [
      {
        label: "symlinked baked home",
        baseDir: symlinkedBase,
        defaultBaseDir: "~/.t3-project-hub-link",
      },
      {
        label: "symlinked baked userdata",
        baseDir: poisonedBase,
        defaultBaseDir: "~/.t3-project-hub-userdata-link",
      },
    ]) {
      storageMock.mockClear();
      createClerkBridgeMock.mockClear();
      const events: string[] = [];
      const environment = DesktopEnvironment.DesktopEnvironment.of({
        homeDirectory: sandbox,
        appDataDirectory,
        platform: "darwin",
        isDevelopment: false,
        baseDir: scenario.baseDir,
        stateDir: NodePath.join(scenario.baseDir, "userdata"),
        userDataDirOverride: Option.some("t3code-project-hub"),
        personalOverlayUserDataDir: Option.some("t3code-project-hub"),
        personalOverlayDefaultBaseDir: Option.some(scenario.defaultBaseDir),
        personalOverlayUrlScheme: Option.some("t3code-hub"),
        personalOverlayExtraUrlSchemes: [],
        personalOverlayError: Option.none(),
        personalOverlayBaseDirError: Option.none(),
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

      const electronApp = {
        setPath: (name: string, value: string) =>
          Effect.sync(() => {
            events.push(`setPath:${name}:${value}`);
          }),
        requestSingleInstanceLock: Effect.succeed(true),
        quit: Effect.void,
        on: () => Effect.void,
      } as unknown as ElectronApp.ElectronApp["Service"];

      const layer = DesktopClerk.layer.pipe(
        Layer.provide(DesktopState.layer),
        Layer.provide(
          Layer.mergeAll(
            NodePathLayer.layerPosix,
            DesktopPreReadyFileSystem.layer,
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
            Layer.succeed(ElectronApp.ElectronApp, electronApp),
            Layer.succeed(ElectronShell.ElectronShell, {
              openExternal: () => Effect.succeed(true),
              openSystemSettings: () => Effect.succeed(false),
              copyText: () => Effect.void,
              showItemInFolder: () => Effect.succeed(false),
            }),
          ),
        ),
      );

      // Must fail synchronously via DesktopPreReadyFileSystem BEFORE setPath or Clerk storage opens.
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Verifies pre-ready synchronous fail-closed behavior before Clerk storage opens.
      const exit = Effect.runSyncExit(Effect.scoped(Layer.build(layer)));
      assert.isTrue(Exit.isFailure(exit), `expected ${scenario.label} to fail closed`);
      if (Exit.isFailure(exit)) {
        const reason = exit.cause.reasons[0];
        assert.equal(reason?._tag, "Fail");
        if (reason?._tag === "Fail") {
          assert.instanceOf(reason.error, DesktopUserDataInitializationError);
          assert.equal(reason.error.category, "OfficialStateDirCollision");
        }
      }
      assert.equal(events.length, 0, `expected no setPath call for ${scenario.label}`);
      assert.equal(
        storageMock.mock.calls.length,
        0,
        `expected Clerk storage never to open for ${scenario.label}`,
      );
      assert.equal(
        createClerkBridgeMock.mock.calls.length,
        0,
        `expected createClerkBridge never to run for ${scenario.label}`,
      );
    }
  } finally {
    NodeFS.rmSync(sandbox, { recursive: true, force: true });
  }
});
