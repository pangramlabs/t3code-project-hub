import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CoordinatorAwarenessPublisher from "./CoordinatorAwarenessPublisher.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as VoiceCallService from "./voice/CallService.ts";
import * as VoiceSessionEngine from "./voice/VoiceSessionEngine.ts";

it.effect.each([
  ["owned", null],
  ["copied", EnvironmentId.make("environment:original")],
] as const)("starts the Hub runtime only on state this server owns: %s", ([, copiedFrom]) =>
  Effect.gen(function* () {
    const started: string[] = [];
    const attached: Array<ProjectContextBuilder.ProjectContextBuilderRuntimeDeps> = [];
    yield* Effect.scoped(ProjectHubLayer.startRuntime).pipe(
      Effect.provide(
        Layer.mergeAll(
          StateOwnership.layerCopiedFrom(copiedFrom),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:local")),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(PeerLinks.PeerLinks)({}),
          Layer.mock(PeerMcpClient.PeerMcpClient)({}),
          Layer.mock(ProjectContextBuilder.ProjectContextBuilder)({
            hasEnabledHub: () => false,
            attachRuntimeDeps: (deps) => Effect.sync(() => void attached.push(deps)),
          }),
          Layer.mock(ProjectHubRuntime.ProjectHubRuntime)({
            start: () => Effect.sync(() => started.push("runtime")),
          }),
          Layer.mock(CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher)({
            start: () => Effect.sync(() => started.push("awareness")),
          }),
        ),
      ),
    );
    assert.deepEqual(started, copiedFrom === null ? ["runtime", "awareness"] : []);
    assert.equal(attached.length, 1);
    assert.isDefined(attached[0]?.serverEnvironment);
    assert.isDefined(attached[0]?.threadManagement);
    assert.isDefined(attached[0]?.peerLinks);
    assert.isDefined(attached[0]?.peerMcpClient);
  }),
);

it.effect(
  "does not advertise projectHubVoiceV1 in ServerEnvironment until a VoiceSessionEngine is installed",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-project-hub-voice-cap-",
      });
      const envLayer = ServerEnvironment.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
      );
      const configLayer = ProjectHubConfigService.layer.pipe(
        Layer.provide(ProjectHubDb.layerMemory(baseDir)),
      );

      // Type-level check: production ProjectHubLayer.layer does not provide VoiceSessionEngine.
      type ProdServices = Layer.Success<typeof ProjectHubLayer.layer>;
      type VoiceEnginePresent = Extract<ProdServices, VoiceSessionEngine.VoiceSessionEngine>;
      const assertNoProdVoiceEngine: [VoiceEnginePresent] extends [never] ? true : false = true;
      assert.isTrue(assertNoProdVoiceEngine);

      const descriptor = yield* Effect.gen(function* () {
        const env = yield* ServerEnvironment.ServerEnvironment;
        const engineOpt = yield* Effect.serviceOption(VoiceSessionEngine.VoiceSessionEngine);
        assert.isTrue(Option.isNone(engineOpt));
        return yield* env.getDescriptor;
      }).pipe(
        Effect.provide(
          VoiceCallService.layer.pipe(
            Layer.provideMerge(envLayer),
            Layer.provideMerge(configLayer),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
      assert.isUndefined(descriptor.capabilities.projectHubVoiceV1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
