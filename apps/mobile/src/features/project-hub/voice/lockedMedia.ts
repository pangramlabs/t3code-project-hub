import * as Effect from "effect/Effect";
import { loadStoredDpopProofKeyPair } from "../../cloud/dpop";
import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";
import { msg } from "gt-react-native";
import { Platform } from "react-native";
import { m } from "../../../i18n/messages";
import { hubCallActivitySnapshot } from "../../../widgets/hubCallActivitySnapshot";
import { uuidv4 } from "../../../lib/uuid";
import type { HubCallSocketLike, NativeCallEvent } from "./hubCallRuntime";

interface MediaEvent {
  id: string;
  type: "open" | "closed" | "message" | NativeCallEvent;
  data: string;
}

interface LockedBridge {
  canLock(): boolean;
  openMedia(
    id: string,
    url: string,
    labels: Record<string, string>,
    activity: string,
    proofKey: Record<string, string>,
  ): void;
  mediaCommand(id: string, command: string): void;
  addListener(event: "media", listener: (event: MediaEvent) => void): { remove(): void };
}

export async function createLockedMedia(
  url: string,
  hubName: string,
  isCurrent: () => boolean,
): Promise<HubCallSocketLike | null> {
  const extra = Constants.expoConfig?.extra;
  if (
    extra?.hubLockedCalls !== true ||
    (Platform.OS === "ios" && extra.iosPersonalTeamBuild === true)
  )
    return null;
  const bridge = requireOptionalNativeModule<LockedBridge>("T3HubVoice");
  if (!bridge?.canLock?.()) return null;
  const pair = await Effect.runPromise(
    loadStoredDpopProofKeyPair().pipe(Effect.orElseSucceed(() => null)),
  );
  if (!isCurrent()) return null;
  const id = uuidv4();
  const labels = {
    channel: m(msg("Coordinator call")),
    listening: m(msg("Listening")),
    speaking: m(msg("Speaking")),
    muted: m(msg("Muted")),
    waiting: m(msg("Waiting")),
    mute: m(msg("Mute")),
    unmute: m(msg("Unmute")),
    skip: m(msg("Skip")),
    end: m(msg("End")),
    reconnecting: m(msg("Reconnecting")),
  };
  const initial = hubCallActivitySnapshot(
    labels,
    extra.hubLockedCallName === true ? hubName : undefined,
  );
  const activity = Platform.OS === "ios" ? startActivity(initial) : null;
  if (Platform.OS === "ios" && !activity) return null;
  const command = (value: string) => bridge.mediaCommand(id, value);
  const socket: HubCallSocketLike = {
    binaryType: "arraybuffer",
    readyState: 0,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    native: { arm: () => command("arm"), onState: null },
    send(data) {
      if (typeof data === "string") command(data);
    },
    close() {
      sub.remove();
      command("close");
      void activity?.end("immediate").catch(() => {});
    },
  };
  const sub = bridge.addListener("media", (event) => {
    if (event.id !== id) return;
    switch (event.type) {
      case "open":
        Object.assign(socket, { readyState: 1 });
        socket.onopen?.({});
        break;
      case "message":
        socket.onmessage?.({ data: event.data });
        break;
      case "closed":
        Object.assign(socket, { readyState: 3 });
        socket.onclose?.({});
        break;
      default:
        socket.native?.onState?.(event.type, event.data);
    }
  });
  bridge.openMedia(
    id,
    url,
    { ...labels, title: initial.title },
    activity?.getId() ?? "",
    pair?.privateJwk ?? {},
  );
  return socket;
}

function startActivity(initial: ReturnType<typeof hubCallActivitySnapshot>) {
  try {
    const factory = (
      require("../../../widgets/HubCallActivity") as typeof import("../../../widgets/HubCallActivity")
    ).default;
    return factory.start(initial);
  } catch {
    return null;
  }
}
