import * as NodeAssert from "node:assert/strict";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerConfig } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { npmReleaseAtom, releaseLookupRepositoryAtom } from "./npmRelease";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";

vi.mock("./server", () => ({
  serverEnvironment: { npmRelease: vi.fn(), configValueAtom: vi.fn() },
}));
vi.mock("./presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: Atom.make(["first", "second"]) },
}));
vi.mock("./primaryEnvironment", () => ({
  primaryEnvironmentIdAtom: Atom.make<EnvironmentId | null>(null),
}));

const version = "0.0.46-nightly.20261012.3021";
const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);

const configFor = (
  environmentId: EnvironmentId | null,
  supported = true,
  releaseRepository?: string,
) =>
  decodeServerConfig({
    environment: {
      environmentId,
      label: environmentId,
      platform: { os: "linux", arch: "x64" },
      serverVersion: version,
      ...(releaseRepository === undefined ? {} : { releaseRepository }),
      capabilities: {
        repositoryIdentity: true,
        ...(supported ? { npmReleaseLookup: true } : {}),
      },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    cwd: "/test",
    keybindingsConfigPath: "/test/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/test/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
  });

function setup(supported = true) {
  vi.mocked(serverEnvironment.configValueAtom)
    .mockReset()
    .mockImplementation((environmentId) => Atom.make(configFor(environmentId, supported)));
  return vi.mocked(serverEnvironment.npmRelease).mockReset();
}

it.effect("labels the release with the repository the answering server installs from", () =>
  Effect.gen(function* () {
    const query = setup();
    vi.mocked(serverEnvironment.configValueAtom).mockImplementation((environmentId) =>
      Atom.make(configFor(environmentId, true, "pangramlabs/t3code-project-hub")),
    );
    query.mockReturnValue(Atom.make(AsyncResult.success({ version, databaseMigration: 42 })));
    const registry = AtomRegistry.make();
    const release = npmReleaseAtom("nightly");
    const unmount = registry.mount(release);
    try {
      expect(yield* AtomRegistry.getResult(registry, release, { suspendOnWaiting: true })).toEqual({
        version,
        databaseMigration: 42,
        releaseRepository: "pangramlabs/t3code-project-hub",
      });
    } finally {
      unmount();
      registry.dispose();
    }
  }),
);

it("names the GitHub repository a fork server looks up, and none for npm", () => {
  setup();
  vi.mocked(serverEnvironment.configValueAtom).mockImplementation((environmentId) =>
    Atom.make(
      configFor(
        environmentId,
        true,
        environmentId === second ? "pangramlabs/t3code-project-hub" : undefined,
      ),
    ),
  );
  NodeAssert.ok(
    Atom.isWritable<EnvironmentId | null, EnvironmentId | null>(primaryEnvironmentIdAtom),
    "Expected the mocked primary environment atom to be writable.",
  );
  const registry = AtomRegistry.make();
  try {
    registry.set(primaryEnvironmentIdAtom, first);
    expect(registry.get(releaseLookupRepositoryAtom)).toBeUndefined();
    registry.set(primaryEnvironmentIdAtom, second);
    expect(registry.get(releaseLookupRepositoryAtom)).toBe("pangramlabs/t3code-project-hub");
  } finally {
    registry.dispose();
  }
});
