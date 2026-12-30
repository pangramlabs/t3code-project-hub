import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkRequestFailureMessage,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import {
  peerLinkGuidance,
  type PeerLinkGuidance,
} from "@t3tools/client-runtime/peer-link-guidance";
import {
  peerLinkHealth,
  peerLinkTestErrorMessage,
  type PeerLinkHealth,
  type PeerLinkTestState,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { useFocusEffect } from "@react-navigation/native";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useCallback, useContext, useRef, useState } from "react";
import { AppState, Modal, Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { MessageResolver } from "../../i18n/messages";
import { useEnvironmentServerConfig } from "../../state/entities";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { LINK_ACCESS_CHOICES } from "../threads/LinkRequestCard";

type MobileRelinkState =
  | { readonly status: "idle" }
  | { readonly status: "relinking" }
  | { readonly status: "done"; readonly message: string }
  | { readonly status: "error"; readonly message: string };

const IDLE_RELINK_STATE: MobileRelinkState = { status: "idle" };

function accessLabel(access: AuthMcpClientAccess, resolve: MessageResolver): string {
  const label = LINK_ACCESS_CHOICES.find((choice) => choice.access === access)?.label;
  return label === undefined ? access : resolve(label);
}

function formatLinkTimestamp(value: DateTime.Utc): string {
  return new Date(DateTime.toEpochMillis(value)).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function peerLinkStatusText(health: PeerLinkHealth, gt: ReturnType<typeof useGT>): string {
  return health.kind === "expired"
    ? gt`Expired. Link it again with a new pairing code.`
    : health.kind === "unreachable"
      ? (health.detail ?? gt`Not answering right now.`)
      : health.kind === "failing"
        ? health.detail
        : health.expiresInDays !== null
          ? gt`${plural(
              { count: health.expiresInDays },
              {
                one: part`Expires in ${{ count: health.expiresInDays }} day`,
                other: part`Expires in ${{ count: health.expiresInDays }} days`,
              },
            )}`
          : gt`Reachable`;
}

function statusBadgeLabel(guidance: PeerLinkGuidance, gt: ReturnType<typeof useGT>): string | null {
  switch (guidance.kind) {
    case "ok":
      return null;
    case "expiring_soon":
      return gt({ context: "short badge for a link expiring soon" })`Expiring soon`;
    case "expired":
      return gt({ context: "status of a link between two machines" })`Expired`;
    case "unreachable":
      return gt`Not answering`;
    case "legacy_unbound_link":
    case "revoked":
    case "linked_environments_off":
    case "proxy_forbidden":
    case "incompatible":
    case "unknown":
      return gt({ context: "status of a link between two machines" })`Needs attention`;
  }
}

function PeerLinkStatusBadge(props: { readonly guidance: PeerLinkGuidance }) {
  const gt = useGT();
  const label = statusBadgeLabel(props.guidance, gt);
  if (label === null) return null;
  const isError = props.guidance.tone === "error";
  return (
    <View
      className={
        isError ? "rounded-full bg-danger px-2 py-0.5" : "rounded-full bg-warning px-2 py-0.5"
      }
    >
      <Text
        className={
          isError
            ? "text-xs font-t3-medium text-danger-foreground"
            : "text-xs font-t3-medium text-warning-foreground"
        }
      >
        {label}
      </Text>
    </View>
  );
}

export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const supported = canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const registry = useContext(RegistryContext);
  // Links change outside this client, and the shared list only revalidates when built, so
  // showing the screen and bringing the app back ask again.
  useFocusEffect(
    useCallback(() => {
      if (listAtom === null) return;
      const askAgain = () => {
        if (!registry.get(listAtom).waiting) registry.refresh(listAtom);
      };
      askAgain();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askAgain();
      });
      return () => subscription.remove();
    }, [listAtom, registry]),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const linkRows = supported ? (links.data?.links ?? []) : [];
  const hasLinks = linkRows.length > 0;
  useFocusEffect(
    useCallback(() => {
      if (!hasLinks) return;
      const updateNow = () => setNowMs(Date.now());
      updateNow();
      const timer = setInterval(updateNow, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") updateNow();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [hasLinks]),
  );

  const canRelink = useAtomValue(peerLinkEnvironment.link.permissionAtom(props.environmentId));
  const canTest = useAtomValue(
    peerLinkEnvironment.testPeerLink.permissionAtom(props.environmentId),
  );
  const machines = useLinkableMachines(props.environmentId, hasLinks && canRelink);
  const targetRefs = linkRows.map((link) => ({ environmentId: link.environmentId }));
  const writableTargets = useEnvironmentsWithScope(targetRefs, AuthAccessWriteScope);
  const linkCommand = useAtomCommand(peerLinkEnvironment.link, {
    label: "re-link environment",
    reportFailure: false,
    reportDefect: false,
  });
  const testCommand = useAtomCommand(peerLinkEnvironment.testPeerLink, {
    label: "test peer link",
    reportFailure: false,
    reportDefect: false,
  });

  const [selectedLinkId, setSelectedLinkId] = useState<EnvironmentId | null>(null);
  const [manualCodeRequestedId, setManualCodeRequestedId] = useState<EnvironmentId | null>(null);
  const [relinkStates, setRelinkStates] = useState<
    Readonly<Partial<Record<EnvironmentId, MobileRelinkState>>>
  >({});
  const relinkingIds = useRef<Set<EnvironmentId>>(new Set());

  if (!supported || links.error || !links.data || linkRows.length === 0) return null;

  const now = DateTime.makeUnsafe(nowMs);
  const machineById = new Map(machines.map((machine) => [machine.environmentId, machine]));

  const resolveCandidateUrls = (link: PeerLinkSummary): ReadonlyArray<string> => {
    const machineUrls = machineById.get(link.environmentId)?.urls ?? [];
    return [...new Set([...link.urls, ...machineUrls].filter((url) => url.trim().length > 0))];
  };

  const canAutoMint = (link: PeerLinkSummary): boolean => {
    const machine = machineById.get(link.environmentId);
    return (
      machine?.connected === true &&
      writableTargets.has(link.environmentId) &&
      resolveCandidateUrls(link).length > 0
    );
  };

  const setRelinkState = (targetId: EnvironmentId, next: MobileRelinkState) => {
    setRelinkStates((current) => ({ ...current, [targetId]: next }));
  };

  const runTest = (targetId: EnvironmentId) => {
    setRelinkState(targetId, IDLE_RELINK_STATE);
    void testCommand({ environmentId: props.environmentId, input: { environmentId: targetId } });
  };

  const runRelink = async (link: PeerLinkSummary, manualPairingCode?: string) => {
    if (relinkingIds.current.has(link.environmentId)) return;
    const urls = resolveCandidateUrls(link);
    const [url, ...alternateUrls] = urls;
    const trimmedCode = manualPairingCode?.trim() ?? "";

    if (url === undefined) {
      setSelectedLinkId(link.environmentId);
      setManualCodeRequestedId(link.environmentId);
      setRelinkState(link.environmentId, {
        status: "error",
        message: gt`No saved address is available for ${{ label: link.label }}. Re-link from Settings on the host machine.`,
      });
      return;
    }

    if (trimmedCode.length === 0 && !canAutoMint(link)) {
      setSelectedLinkId(link.environmentId);
      setManualCodeRequestedId(link.environmentId);
      return;
    }

    relinkingIds.current.add(link.environmentId);
    setRelinkState(link.environmentId, { status: "relinking" });

    let pairingCode = trimmedCode;
    if (pairingCode.length === 0) {
      const minted = await mintPairingCodeOn(link.environmentId, link.access);
      if (Result.isFailure(minted)) {
        relinkingIds.current.delete(link.environmentId);
        setSelectedLinkId(link.environmentId);
        setManualCodeRequestedId(link.environmentId);
        setRelinkState(link.environmentId, {
          status: "error",
          message: linkRequestFailureMessage(minted.failure, m),
        });
        return;
      }
      pairingCode = minted.success;
    }

    const result = await linkCommand({
      environmentId: props.environmentId,
      input: {
        url,
        ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
        pairingCode,
        access: link.access,
        expectedEnvironmentId: link.environmentId,
        expectedLabel: link.label,
      },
    });
    relinkingIds.current.delete(link.environmentId);

    if (result._tag === "Success") {
      setManualCodeRequestedId((current) => (current === link.environmentId ? null : current));
      setRelinkState(link.environmentId, {
        status: "done",
        message: gt`Re-linked ${{ label: result.value.label }}`,
      });
    } else if (isAtomCommandInterrupted(result)) {
      setRelinkState(link.environmentId, IDLE_RELINK_STATE);
    } else {
      setRelinkState(link.environmentId, {
        status: "error",
        message: atomCommandFailureMessage(result, m),
      });
    }
  };

  const selectedLink =
    selectedLinkId === null
      ? null
      : (linkRows.find((link) => link.environmentId === selectedLinkId) ?? null);

  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={gt`Linked from ${{ environment: props.environmentLabel }}`}>
        {linkRows.map((link, index) => (
          <LinkedEnvironmentMobileRow
            key={link.environmentId}
            environmentId={props.environmentId}
            link={link}
            now={now}
            separated={index > 0}
            canTest={canTest}
            canRelink={canRelink}
            relinkState={relinkStates[link.environmentId] ?? IDLE_RELINK_STATE}
            onOpenDetail={() => setSelectedLinkId(link.environmentId)}
            onTest={() => runTest(link.environmentId)}
            onRelink={() => void runRelink(link)}
          />
        ))}
      </SettingsSection>
      {selectedLink !== null ? (
        <LinkedEnvironmentDetailModal
          environmentId={props.environmentId}
          link={selectedLink}
          now={now}
          canTest={canTest}
          canRelink={canRelink}
          canAutoMint={canAutoMint(selectedLink)}
          showManualCodeInitially={manualCodeRequestedId === selectedLink.environmentId}
          relinkState={relinkStates[selectedLink.environmentId] ?? IDLE_RELINK_STATE}
          onClose={() => {
            setSelectedLinkId(null);
            setManualCodeRequestedId(null);
          }}
          onTest={() => runTest(selectedLink.environmentId)}
          onRelink={(code) => void runRelink(selectedLink, code)}
        />
      ) : null}
    </View>
  );
}

function LinkedEnvironmentMobileRow(props: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
  readonly now: DateTime.Utc;
  readonly separated: boolean;
  readonly canTest: boolean;
  readonly canRelink: boolean;
  readonly relinkState: MobileRelinkState;
  readonly onOpenDetail: () => void;
  readonly onTest: () => void;
  readonly onRelink: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { link, relinkState } = props;
  const health = peerLinkHealth(link, props.now);
  const testState = useAtomValue(
    peerLinkEnvironment.testState({
      environmentId: props.environmentId,
      targetEnvironmentId: link.environmentId,
    }),
  );
  const testResult = testState.status === "done" ? testState.result : null;
  const guidance = peerLinkGuidance(link, health, testResult, m);
  const testError = testState.status === "error" ? peerLinkTestErrorMessage(testState, m) : null;
  const status =
    testState.status === "done" && !testState.result.ok
      ? guidance.summary
      : testState.status === "done" && testState.result.ok && health.kind === "failing"
        ? gt`Reachable`
        : peerLinkStatusText(health, gt);
  const statusToneClassName =
    guidance.tone === "error"
      ? "text-xs leading-4 text-danger-foreground"
      : guidance.tone === "warning"
        ? "text-xs leading-4 text-warning-foreground"
        : "text-xs text-foreground-muted";
  const testing = testState.status === "testing";
  const relinking = relinkState.status === "relinking";
  const hasActions = props.canRelink || props.canTest;
  const needsAttention = guidance.tone !== "healthy";

  return (
    <View className={props.separated ? "gap-2.5 border-t border-border-subtle p-4" : "gap-2.5 p-4"}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Inspect link to ${{ label: link.label }}`}
        className="gap-1 active:opacity-70"
        onPress={props.onOpenDetail}
      >
        <View className="flex-row items-center justify-between gap-2">
          <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
            <Text className="text-base font-t3-bold text-foreground">{link.label}</Text>
            <PeerLinkStatusBadge guidance={guidance} />
          </View>
          <SymbolView
            name="chevron.right"
            size={13}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
        </View>
        <Text className="text-xs text-foreground-muted">{accessLabel(link.access, m)}</Text>
        <Text className={statusToneClassName}>{status}</Text>
        {needsAttention ? (
          <Text className="text-xs leading-4 text-foreground-muted">{guidance.nextStep}</Text>
        ) : null}
        {testError !== null ? (
          <Text className="text-xs leading-4 text-danger-foreground">{testError}</Text>
        ) : testState.status === "done" && testState.result.ok && !needsAttention ? (
          <Text className="text-xs leading-4 text-foreground-muted">
            {testState.result.message}
          </Text>
        ) : null}
        {relinkState.status === "error" ? (
          <Text className="text-xs leading-4 text-danger-foreground">{relinkState.message}</Text>
        ) : relinkState.status === "done" ? (
          <Text className="text-xs leading-4 text-foreground-muted">{relinkState.message}</Text>
        ) : null}
      </Pressable>
      {hasActions ? (
        <View className="flex-row flex-wrap items-center gap-2">
          {props.canRelink ? (
            <Button
              label={
                relinking
                  ? gt`Re-linking…`
                  : gt({ context: "verb, refreshes a linked environment credential" })`Re-link`
              }
              size="compact"
              tone={guidance.primaryAction === "relink" ? "primary" : "secondary"}
              loading={relinking}
              disabled={testing}
              onPress={props.onRelink}
            />
          ) : null}
          {props.canTest ? (
            <Button
              label={
                testing
                  ? gt`Testing…`
                  : gt({ context: "verb, tests a linked environment connection" })`Test`
              }
              size="compact"
              tone={guidance.primaryAction === "test" ? "primary" : "secondary"}
              loading={testing}
              disabled={relinking}
              onPress={props.onTest}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function LinkedEnvironmentDetailModal(props: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
  readonly now: DateTime.Utc;
  readonly canTest: boolean;
  readonly canRelink: boolean;
  readonly canAutoMint: boolean;
  readonly showManualCodeInitially: boolean;
  readonly relinkState: MobileRelinkState;
  readonly onClose: () => void;
  readonly onTest: () => void;
  readonly onRelink: (manualPairingCode?: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { link, relinkState } = props;
  const health = peerLinkHealth(link, props.now);
  const testState: PeerLinkTestState = useAtomValue(
    peerLinkEnvironment.testState({
      environmentId: props.environmentId,
      targetEnvironmentId: link.environmentId,
    }),
  );
  const testResult = testState.status === "done" ? testState.result : null;
  const guidance = peerLinkGuidance(link, health, testResult, m);
  const testError = testState.status === "error" ? peerLinkTestErrorMessage(testState, m) : null;
  const status =
    testState.status === "done" && !testState.result.ok
      ? guidance.summary
      : testState.status === "done" && testState.result.ok && health.kind === "failing"
        ? gt`Reachable`
        : peerLinkStatusText(health, gt);
  const detailStatusToneClassName =
    guidance.tone === "error"
      ? "text-sm leading-5 text-danger-foreground"
      : guidance.tone === "warning"
        ? "text-sm leading-5 text-warning-foreground"
        : "text-sm leading-5 text-foreground";
  const [pairingCode, setPairingCode] = useState("");
  const testing = testState.status === "testing";
  const relinking = relinkState.status === "relinking";
  const showManualCodeInput =
    props.canRelink && (!props.canAutoMint || props.showManualCodeInitially);
  const needsAttention = guidance.tone !== "healthy";
  const actionButtons =
    props.canRelink || props.canTest ? (
      <View className="gap-2.5">
        {props.canRelink ? (
          <Button
            label={
              relinking
                ? gt`Re-linking…`
                : gt({ context: "verb, refreshes a linked environment credential" })`Re-link`
            }
            tone={guidance.primaryAction === "relink" ? "primary" : "secondary"}
            loading={relinking}
            disabled={
              testing ||
              (showManualCodeInput && !props.canAutoMint && pairingCode.trim().length === 0)
            }
            fullWidth
            onPress={() => props.onRelink(pairingCode)}
          />
        ) : null}
        {props.canTest ? (
          <Button
            label={
              testing
                ? gt`Testing…`
                : gt({ context: "verb, tests a linked environment connection" })`Test`
            }
            tone={guidance.primaryAction === "test" ? "primary" : "secondary"}
            loading={testing}
            disabled={relinking}
            fullWidth
            onPress={props.onTest}
          />
        ) : null}
      </View>
    ) : null;

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      <View
        className="flex-1 bg-sheet"
        style={{ paddingTop: Platform.OS === "ios" ? 0 : insets.top, paddingBottom: insets.bottom }}
      >
        <View className="flex-row items-center justify-between gap-3 border-b border-border-subtle px-5 py-4">
          <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
            <Text className="text-lg font-t3-bold text-foreground">{link.label}</Text>
            <PeerLinkStatusBadge guidance={guidance} />
          </View>
          <Button label={gt`Done`} size="compact" tone="text" onPress={props.onClose} />
        </View>
        <ScrollView
          className="flex-1"
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 p-5"
        >
          {needsAttention ? (
            <View
              className={
                guidance.tone === "error"
                  ? "gap-1.5 rounded-2xl border border-danger-border bg-danger/10 p-4"
                  : "gap-1.5 rounded-2xl border border-warning-border bg-warning/15 p-4"
              }
            >
              <Text className="text-sm font-t3-bold text-foreground">{guidance.summary}</Text>
              <Text className="text-sm leading-5 text-foreground-muted">{guidance.nextStep}</Text>
            </View>
          ) : null}
          {testError !== null ? (
            <View className="gap-1 rounded-2xl border border-danger-border bg-danger/10 p-4">
              <Text className="text-sm leading-5 text-danger-foreground">{testError}</Text>
            </View>
          ) : testState.status === "done" && testState.result.ok && !needsAttention ? (
            <View className="gap-1 rounded-2xl border border-border-subtle bg-grouped-card p-4">
              <Text className="text-sm leading-5 text-foreground">{testState.result.message}</Text>
            </View>
          ) : null}
          {relinkState.status === "error" ? (
            <View className="gap-1 rounded-2xl border border-danger-border bg-danger/10 p-4">
              <Text className="text-sm leading-5 text-danger-foreground">
                {relinkState.message}
              </Text>
            </View>
          ) : relinkState.status === "done" ? (
            <View className="gap-1 rounded-2xl border border-border-subtle bg-grouped-card p-4">
              <Text className="text-sm leading-5 text-foreground">{relinkState.message}</Text>
            </View>
          ) : null}

          {showManualCodeInput ? (
            <>
              <SettingsSection title={gt`Pairing code`}>
                <View className="gap-2 p-4">
                  <Text className="text-xs leading-4 text-foreground-muted">
                    {gt`Create a link code on ${{ label: link.label }} (Settings → Sharing & access → Clients → Create link) and paste it below to refresh credentials while keeping ${{ access: accessLabel(link.access, m) }}.`}
                  </Text>
                  <TextInput
                    accessibilityLabel={gt`Pairing code`}
                    value={pairingCode}
                    onChangeText={setPairingCode}
                    placeholder={gt`Paste the code`}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!relinking}
                    className="rounded-xl border border-border-subtle bg-sheet-solid px-3 py-2.5 text-sm text-foreground"
                  />
                </View>
              </SettingsSection>
              {actionButtons}
            </>
          ) : null}

          <SettingsSection title={gt`Link details`}>
            <View className="gap-1 p-4">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt({ context: "state of a link between two machines" })`Status`}
              </Text>
              <Text className={detailStatusToneClassName}>{status}</Text>
            </View>
            <View className="gap-1 border-t border-border-subtle p-4">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt({ context: "access level" })`Access`}
              </Text>
              <Text className="text-sm text-foreground">{accessLabel(link.access, m)}</Text>
            </View>
            <View className="gap-1 border-t border-border-subtle p-4">
              <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Addresses`}</Text>
              {link.urls.map((url) => (
                <Text key={url} selectable className="font-mono text-xs leading-5 text-foreground">
                  {url}
                </Text>
              ))}
            </View>
            <View className="gap-1 border-t border-border-subtle p-4">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt({ context: "label before the date a link expires" })`Expires`}
              </Text>
              <Text className="text-sm text-foreground">{formatLinkTimestamp(link.expiresAt)}</Text>
            </View>
            <View className="gap-1 border-t border-border-subtle p-4">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt({ context: "label before the date a link was made" })`Linked`}
              </Text>
              <Text className="text-sm text-foreground">{formatLinkTimestamp(link.linkedAt)}</Text>
            </View>
            {link.lastReachedAt !== null ? (
              <View className="gap-1 border-t border-border-subtle p-4">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {gt`Last reached`}
                </Text>
                <Text className="text-sm text-foreground">
                  {formatLinkTimestamp(link.lastReachedAt)}
                </Text>
              </View>
            ) : null}
          </SettingsSection>

          {showManualCodeInput ? null : actionButtons}
        </ScrollView>
      </View>
    </Modal>
  );
}
