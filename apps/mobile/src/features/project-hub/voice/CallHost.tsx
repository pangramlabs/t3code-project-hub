import { useGT } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { rootNavigationRef, whenRootNavigationReady } from "../../../lib/rootNavigation";
import { useEnvironments } from "../../../state/environments";
import {
  endHubCall,
  getHubCallSnapshot,
  isHubCallActive,
  subscribeHubCall,
  toggleHubCallMute,
} from "./hubCallStore";

const IOS_BOTTOM_CHROME_CLEARANCE = 64;

/**
 * Persistent foreground voice-call host mounted once beside `<Navigation>` in `App.tsx`.
 * Keeps an active call alive across screen transitions, cleans up if the host environment
 * disappears, and renders a slim active-call return pill when off `ProjectHubVoiceCall`.
 */
export function HubVoiceCallHost() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { fabClearance } = useAndroidControlSizing();
  const { environments, isReady } = useEnvironments();
  const snapshot = useSyncExternalStore(subscribeHubCall, getHubCallSnapshot, getHubCallSnapshot);

  const activeTarget = snapshot.target;
  const active = isHubCallActive(snapshot.call);
  const activeEnvId = activeTarget?.hubRef.environmentId ?? null;
  const hostPresent =
    activeEnvId === null || environments.some((entry) => entry.environmentId === activeEnvId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- End an active call cleanly if its paired host environment is removed from the catalog.
  useEffect(() => {
    if (!active || !isReady || hostPresent) return;
    void endHubCall("disconnected");
  }, [active, isReady, hostPresent]);

  if (!active || snapshot.onCallScreen || activeTarget === null) {
    return null;
  }

  const isMuted = snapshot.call.localMuted;
  const isSuspended = snapshot.call.lifecycle.kind === "suspended";
  const hasStagedAction = snapshot.action.kind === "staged";
  const statusLabel = isSuspended
    ? gt`Paused`
    : hasStagedAction
      ? gt`Review action`
      : isMuted
        ? gt`Muted`
        : snapshot.call.playback.kind === "playing"
          ? gt`Speaking`
          : gt`Live`;

  const bottom =
    Platform.OS === "android"
      ? insets.bottom + fabClearance + 16
      : Math.max(insets.bottom, 12) + IOS_BOTTOM_CHROME_CLEARANCE;

  const handleReturnToCall = () => {
    whenRootNavigationReady(() => {
      rootNavigationRef.navigate("ProjectHubVoiceCall", {
        environmentId: String(activeTarget.hubRef.environmentId),
        projectId: String(activeTarget.hubRef.projectId),
        coordinatorThreadId: String(activeTarget.hubRef.coordinatorThreadId),
        projectName: activeTarget.hubName,
      });
    });
  };

  const pill = (
    <View pointerEvents="box-none" className="absolute inset-0">
      <View
        testID="mobile-call-return-pill"
        className="absolute flex-row items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5"
        style={{
          bottom,
          left: Math.max(insets.left, 12),
          right: Math.max(insets.right, 12),
        }}
      >
        <Pressable
          testID="mobile-call-return-pill-open"
          accessibilityRole="button"
          accessibilityLabel={gt`Return to call with ${{ hub: activeTarget.hubName }}`}
          onPress={handleReturnToCall}
          className="min-w-0 flex-1 flex-row items-center gap-2 py-1 active:opacity-70"
        >
          <SymbolView name="phone" size={14} tintColorClassName="accent-primary-text" />
          <Text
            textRole="caption"
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-semibold text-foreground"
          >
            {activeTarget.hubName}
          </Text>
          <View className="rounded-full border border-border-subtle bg-subtle px-2 py-0.5">
            <Text textRole="micro" className="font-t3-medium text-foreground-muted">
              {statusLabel}
            </Text>
          </View>
        </Pressable>

        <Pressable
          testID="mobile-call-return-pill-mute"
          accessibilityRole="button"
          accessibilityLabel={isMuted ? gt`Unmute microphone` : gt`Mute microphone`}
          accessibilityState={{ selected: isMuted }}
          hitSlop={6}
          onPress={toggleHubCallMute}
          className="size-8 items-center justify-center rounded-full border border-border-subtle bg-subtle active:opacity-70"
        >
          <SymbolView
            name={isMuted ? "mic.slash" : "mic"}
            size={14}
            tintColorClassName={isMuted ? "accent-foreground" : "accent-icon-muted"}
          />
        </Pressable>

        <Pressable
          testID="mobile-call-return-pill-end"
          accessibilityRole="button"
          accessibilityLabel={gt`End voice call`}
          hitSlop={6}
          onPress={() => void endHubCall("user_ended")}
          className="size-8 items-center justify-center rounded-full bg-danger active:opacity-70"
        >
          <SymbolView
            name="phone.down.fill"
            size={14}
            tintColorClassName="accent-danger-foreground"
          />
        </Pressable>
      </View>
    </View>
  );

  return Platform.OS === "ios" ? <FullWindowOverlay>{pill}</FullWindowOverlay> : pill;
}
