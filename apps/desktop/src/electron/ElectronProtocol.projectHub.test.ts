import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_PATH } from "@t3tools/shared/artifactFrame";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const { handleMock, netFetchMock, registerSchemesAsPrivilegedMock, unhandleMock } = vi.hoisted(
  () => ({
    handleMock: vi.fn(),
    netFetchMock: vi.fn(),
    registerSchemesAsPrivilegedMock: vi.fn(),
    unhandleMock: vi.fn(),
  }),
);

vi.mock("electron", () => ({
  net: { fetch: netFetchMock },
  protocol: {
    handle: handleMock,
    registerSchemesAsPrivileged: registerSchemesAsPrivilegedMock,
    unhandle: unhandleMock,
  },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";

const layerProtocol = ElectronProtocol.layer.pipe(Layer.provide(NodeServices.layer));

describe("ElectronProtocol (Project Hub)", () => {
  beforeEach(() => {
    handleMock.mockReset();
    netFetchMock.mockReset();
    registerSchemesAsPrivilegedMock.mockReset();
    unhandleMock.mockReset();
  });

  it("registers privileged desktop schemes with codeCache on t3code plus deduplicated extra schemes", () => {
    ElectronProtocol.registerDesktopSchemePrivilegesSync(["projecthub", "t3code", "PROJECTHUB"]);

    assert.deepEqual(registerSchemesAsPrivilegedMock.mock.calls, [
      [
        [
          {
            scheme: "t3code",
            privileges: {
              standard: true,
              secure: true,
              supportFetchAPI: true,
              corsEnabled: true,
              stream: true,
              codeCache: true,
            },
          },
          {
            scheme: "t3code-dev",
            privileges: {
              standard: true,
              secure: true,
              supportFetchAPI: true,
              corsEnabled: true,
              stream: true,
            },
          },
          {
            scheme: "projecthub",
            privileges: {
              standard: true,
              secure: true,
              supportFetchAPI: true,
              corsEnabled: true,
              stream: true,
            },
          },
        ],
      ],
    ]);
  });

  it.effect("serves the sandboxed artifact frame with restrictive headers", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${directory}/index.html`, "<html>app</html>");
      yield* fileSystem.writeFileString(`${directory}/artifact-frame.html`, "<html>shell</html>");

      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      const protocol = yield* ElectronProtocol.ElectronProtocol;
      yield* protocol.registerDesktopProtocol({
        scheme: "t3code",
        custom: () => undefined,
        assetDirectory: directory,
        clerkFrontendApiHostname: undefined,
      });

      assert.isDefined(handler);
      const shell = yield* Effect.promise(() =>
        handler!(new Request(`t3code://app${ARTIFACT_FRAME_PATH}`)),
      );
      assert.equal(shell.headers.get("connection-allowlist"), "()");
      assert.equal(
        shell.headers.get("content-security-policy"),
        ARTIFACT_FRAME_HEADERS["Content-Security-Policy"],
      );
      assert.include(shell.headers.get("content-security-policy") ?? "", "media-src data: blob:");
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, layerProtocol))),
  );
});
