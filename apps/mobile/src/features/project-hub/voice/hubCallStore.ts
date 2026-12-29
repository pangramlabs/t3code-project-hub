import { createLockedMedia } from "./lockedMedia";
import { getProjectHubVoiceMediaUrl } from "@t3tools/client-runtime/project-hub-call";
import { getProjectHubCanvasRoomUrl } from "@t3tools/client-runtime/project-hub-canvas-live";
import {
  getCloudSpeechKeys,
  getEnvironmentSpeechStatus,
  getSpeechSynthesisModels,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { AppState } from "react-native";

import {
  registerMobileCanvasRelayUrlResolver,
  registerMobileCanvasRoomUrlResolver,
} from "../../../components/projectHub/projectHubCanvasLiveBinding";
import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { createHubVoiceController } from "../../../../modules/t3-hub-voice";
import { uuidv4 } from "../../../lib/uuid";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentSession } from "../../../state/session";
import { runSpeech } from "../../voice-input/voiceDestination";
import { createVoiceRecordingPermission } from "../../voice-input/voiceRecordingPermission";
import {
  EMPTY_HUB_CALL_SPEECH_READINESS,
  getHubCallTestAdapters,
  registerHubCallPlatformBindings,
  type HubCallMicPermissionResult,
  type HubCallSpeechReadiness,
} from "./hubCallRuntime";

export {
  clearHubCallError,
  confirmHubCallAction,
  dismissHubCallAction,
  EMPTY_HUB_CALL_SPEECH_READINESS,
  endHubCall,
  getHubCallSnapshot,
  interruptHubCallSpeaking,
  isHubCallActive,
  repeatHubCallLastClause,
  resumeHubCall,
  setHubCallOnScreen,
  setHubCallPreferSpeaker,
  startConsentedHubCall,
  subscribeHubCall,
  toggleHubCallMute,
  undoDismissHubCallAction,
  type HubCallError,
  type HubCallSnapshot,
  type HubCallSpeechReadiness,
  type HubCallTarget,
} from "./hubCallRuntime";

async function requestDefaultMicPermission(): Promise<HubCallMicPermissionResult> {
  const helper = createVoiceRecordingPermission(() => {});
  try {
    const result = await helper.requestPermission();
    return {
      granted: result.granted,
      canAskAgain: result.canAskAgain,
    };
  } finally {
    helper.dispose();
  }
}

async function resolveDefaultMediaUrl(environmentId: EnvironmentId): Promise<string> {
  const prepared = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  if (prepared === null) {
    throw new Error("environment_not_ready");
  }
  return runSpeech(getProjectHubVoiceMediaUrl(prepared));
}

registerHubCallPlatformBindings({
  createLockedMedia,
  createVoiceController: () => createHubVoiceController(),
  requestMicPermission: requestDefaultMicPermission,
  getMediaUrl: resolveDefaultMediaUrl,
  getAppState: () => AppState.currentState,
  subscribeAppState: (listener) => AppState.addEventListener("change", listener),
  generateId: uuidv4,
});

registerMobileCanvasRoomUrlResolver((prepared, params) =>
  runSpeech(getProjectHubCanvasRoomUrl(prepared, params)),
);
registerMobileCanvasRelayUrlResolver(() => resolveCloudPublicConfig().relay.url);

export async function probeMobileEnvironmentSpeechReadiness(
  environmentId: EnvironmentId,
  localSupported: boolean,
  cloudSupported: boolean,
): Promise<HubCallSpeechReadiness> {
  const override = getHubCallTestAdapters()?.probeSpeechReadiness;
  if (override !== undefined) {
    return override(environmentId);
  }
  const prepared = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  if (prepared === null) {
    return EMPTY_HUB_CALL_SPEECH_READINESS;
  }
  const [sttStatus, localCatalog, cloudKeys] = await Promise.all([
    localSupported
      ? runSpeech(getEnvironmentSpeechStatus(prepared)).catch(() => null)
      : Promise.resolve(null),
    localSupported
      ? runSpeech(getSpeechSynthesisModels(prepared, "local")).catch(() => null)
      : Promise.resolve(null),
    cloudSupported
      ? runSpeech(getCloudSpeechKeys(prepared)).catch(() => null)
      : Promise.resolve(null),
  ]);
  return {
    localSttReady: sttStatus?.supported === true && sttStatus.state !== "missing-model",
    localTtsInstalledModels:
      localCatalog && !localCatalog.error
        ? localCatalog.models
            .filter((model) => model.install?.state === "installed")
            .map((model) => model.id)
        : [],
    localTtsDefaultModel: localCatalog?.defaultModel ?? "",
    cloudKeys,
  };
}
