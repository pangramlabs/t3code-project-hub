import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  isShareableArtifactKind,
  parseShareGrantInput,
  validateShareRoleForArtifact,
  type ActiveShareAccessMode,
  type ArtifactShareGrant,
  type ArtifactShareSecretWarning,
  type ArtifactShareSummary,
  type ShareRole,
} from "@t3tools/contracts/artifactShares";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactMeta } from "@t3tools/contracts/projectHub";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useContext, useEffect, useState } from "react";
import { Modal, Platform, ScrollView, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { m } from "../../i18n/messages";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { ThemedSwitch } from "../ui/ThemedSwitch";

export interface ArtifactShareModalProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly artifact: ProjectArtifactMeta;
  readonly share: ArtifactShareSummary | null;
  readonly relayConnected: boolean;
  readonly isStudioHtml?: boolean | undefined;
  readonly studioDeclaredSlugs?: ReadonlyArray<string> | undefined;
  readonly viewingVersion?: number | undefined;
  readonly onShareChanged: (artifactId: string, share: ArtifactShareSummary | null) => void;
}

interface ShareDraftValues {
  readonly accessMode: ActiveShareAccessMode;
  readonly defaultRole: ShareRole;
  readonly grants: ReadonlyArray<ArtifactShareGrant>;
  readonly showOwnerName: boolean;
  readonly freezeToggled: { readonly version: number; readonly enabled: boolean } | null;
}

type ShareDraftState =
  | { readonly kind: "clean" }
  | { readonly kind: "dirty"; readonly values: ShareDraftValues };

type PendingSecretConfirmation = (
  | { readonly kind: "publish" }
  | { readonly kind: "update"; readonly republishSnapshot: boolean }
) & {
  readonly snapshotSha256: string;
  readonly warnings: ReadonlyArray<ArtifactShareSecretWarning>;
};

function sanitizeShareRoleForContext(
  role: ShareRole,
  kind: ProjectArtifactMeta["kind"],
  accessMode: ActiveShareAccessMode,
): ShareRole {
  if (validateShareRoleForArtifact({ kind, accessMode, role }).ok) {
    return role;
  }
  return "commenter";
}

function draftValuesFromShare(
  share: ArtifactShareSummary | null,
  kind: ProjectArtifactMeta["kind"],
): ShareDraftValues {
  const accessMode = share?.accessMode ?? "email_list";
  return {
    accessMode,
    defaultRole: sanitizeShareRoleForContext(share?.defaultRole ?? "viewer", kind, accessMode),
    grants: (share?.grants ?? []).map((entry) => ({
      ...entry,
      role: sanitizeShareRoleForContext(entry.role, kind, accessMode),
    })),
    showOwnerName: share?.showOwnerName ?? false,
    freezeToggled: null,
  };
}

function grantsEqual(
  a: ReadonlyArray<ArtifactShareGrant>,
  b: ReadonlyArray<ArtifactShareGrant>,
): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (entry, index) =>
      entry.grantType === b[index]?.grantType &&
      entry.principal === b[index]?.principal &&
      entry.role === b[index]?.role,
  );
}

export function ArtifactShareModal(props: ArtifactShareModalProps) {
  return <ArtifactShareModalInner key={props.artifact.id} {...props} />;
}

function ArtifactShareModalInner({
  visible,
  onClose,
  environmentId,
  projectId,
  artifact,
  share,
  relayConnected,
  isStudioHtml = false,
  studioDeclaredSlugs = [],
  viewingVersion,
  onShareChanged,
}: ArtifactShareModalProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const insets = useSafeAreaInsets();

  const canReadShare = useAtomValue(
    serverEnvironment.projectHubArtifactShareGet.permissionAtom(environmentId),
  );
  const canManageShare = useAtomValue(
    serverEnvironment.projectHubArtifactSharePublish.permissionAtom(environmentId),
  );

  const publishShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactSharePublish, {
    reportFailure: false,
  });
  const updateShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactShareUpdate, {
    reportFailure: false,
  });
  const rotateShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactShareRotate, {
    reportFailure: false,
  });
  const revokeShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactShareRevoke, {
    reportFailure: false,
  });

  const [syncedVisible, setSyncedVisible] = useState(visible);
  const [loadingStatus, setLoadingStatus] = useState(visible && canReadShare);
  const [liveRelayConnected, setLiveRelayConnected] = useState<boolean | null>(null);
  const [draft, setDraft] = useState<ShareDraftState>({ kind: "clean" });
  const [grantInput, setGrantInput] = useState("");
  const [grantRole, setGrantRole] = useState<ShareRole>("viewer");
  const [grantError, setGrantError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [pendingSecret, setPendingSecret] = useState<PendingSecretConfirmation | null>(null);

  if (syncedVisible !== visible) {
    setSyncedVisible(visible);
    setDraft({ kind: "clean" });
    setGrantInput("");
    setGrantError(null);
    setActionError(null);
    setPendingSecret(null);
    if (visible) {
      setLoadingStatus(canReadShare);
    } else {
      setLoadingStatus(false);
      setLiveRelayConnected(null);
      setCopiedLink(false);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads fresh share status from the server whenever the modal opens.
  useEffect(() => {
    if (!visible || !canReadShare) return;
    let cancelled = false;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubArtifactShareGet,
        {
          environmentId,
          input: { projectId, artifactId: artifact.id },
        },
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        setLiveRelayConnected(result.value.relayConnected);
        onShareChanged(artifact.id, result.value.share);
      } else {
        setActionError(
          formatEnvironmentQueryError(result.cause, m) || m(msg("Failed to load share status.")),
        );
      }
      setLoadingStatus(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [artifact.id, canReadShare, environmentId, onShareChanged, projectId, registry, visible]);

  if (!canReadShare && !canManageShare) {
    return null;
  }

  const values = draft.kind === "dirty" ? draft.values : draftValuesFromShare(share, artifact.kind);
  const canUseEditorRole = artifact.kind === "canvas" && values.accessMode === "email_list";
  const effectiveGrantRole = sanitizeShareRoleForContext(
    grantRole,
    artifact.kind,
    values.accessMode,
  );
  const effectiveRelayConnected = liveRelayConnected ?? relayConnected;
  const shareable = isShareableArtifactKind(artifact.kind);
  const isViewingOlderVersion =
    viewingVersion !== undefined && viewingVersion !== artifact.currentVersion;
  const canFreezeStudioDatasets =
    isStudioHtml && !isViewingOlderVersion && studioDeclaredSlugs.length > 0;
  const activeFreeze =
    canFreezeStudioDatasets && values.freezeToggled?.version === artifact.currentVersion
      ? values.freezeToggled
      : null;
  const freezeStudioDatasets = activeFreeze?.enabled ?? false;
  const freezeStudioToggled = activeFreeze !== null;
  const isOutdated = share !== null && artifact.currentVersion > share.publishedVersion;
  const hasConfigChanges =
    share !== null &&
    (values.accessMode !== share.accessMode ||
      values.defaultRole !== share.defaultRole ||
      values.showOwnerName !== share.showOwnerName ||
      freezeStudioToggled ||
      !grantsEqual(values.grants, share.grants));

  const updateDraft = (updater: (current: ShareDraftValues) => ShareDraftValues) => {
    setDraft((prev) => ({
      kind: "dirty",
      values: updater(
        prev.kind === "dirty" ? prev.values : draftValuesFromShare(share, artifact.kind),
      ),
    }));
  };

  const resetDraft = () => {
    setDraft({ kind: "clean" });
    setGrantInput("");
    setGrantError(null);
  };

  const handleCopyUrl = async (url: string) => {
    const ok = await tryCopyTextWithHaptic(url, { target: "share-link" });
    if (ok) {
      setCopiedLink(true);
    } else {
      Dialog.alert(gt`Copy failed`, gt`Failed to copy share link to the clipboard.`);
    }
  };

  const handleNativeShare = async (url: string) => {
    try {
      await Share.share({
        title: artifact.title,
        message: url,
        url,
      });
    } catch {
      Dialog.alert(gt`Share failed`, gt`Unable to open the system share sheet.`);
    }
  };

  const handleAddGrant = () => {
    setGrantError(null);
    const parsed = parseShareGrantInput(grantInput, effectiveGrantRole);
    if (!parsed.ok) {
      setGrantError(
        parsed.reason === "consumer_webmail_domain"
          ? gt`Consumer webmail domains cannot be added as @domain wildcards. Invite exact email addresses instead.`
          : gt`Enter an email address (alice@acme.com) or company domain (@acme.com).`,
      );
      return;
    }
    const nextGrant = parsed.grant;
    updateDraft((current) => {
      const exists = current.grants.some(
        (item) => item.grantType === nextGrant.grantType && item.principal === nextGrant.principal,
      );
      return {
        ...current,
        grants: exists
          ? current.grants.map((item) =>
              item.grantType === nextGrant.grantType && item.principal === nextGrant.principal
                ? nextGrant
                : item,
            )
          : [...current.grants, nextGrant],
      };
    });
    setGrantInput("");
  };

  const handleRemoveGrant = (target: ArtifactShareGrant) => {
    updateDraft((current) => ({
      ...current,
      grants: current.grants.filter(
        (item) => !(item.grantType === target.grantType && item.principal === target.principal),
      ),
    }));
  };

  const handleToggleGrantRole = (target: ArtifactShareGrant) => {
    const nextRole: ShareRole = canUseEditorRole
      ? target.role === "viewer"
        ? "commenter"
        : target.role === "commenter"
          ? "editor"
          : "viewer"
      : target.role === "commenter"
        ? "viewer"
        : "commenter";
    updateDraft((current) => ({
      ...current,
      grants: current.grants.map((item) =>
        item.grantType === target.grantType && item.principal === target.principal
          ? { ...item, role: nextRole }
          : item,
      ),
    }));
  };

  const runPublish = async (acknowledgedSnapshotSha256?: string) => {
    setBusy(true);
    setActionError(null);
    const safeDefaultRole = sanitizeShareRoleForContext(
      values.defaultRole,
      artifact.kind,
      values.accessMode,
    );
    const safeGrants = values.grants.map((entry) => ({
      ...entry,
      role: sanitizeShareRoleForContext(entry.role, artifact.kind, values.accessMode),
    }));
    const result = await publishShareCmd({
      environmentId,
      input: {
        projectId,
        artifactId: artifact.id,
        accessMode: values.accessMode,
        defaultRole: safeDefaultRole,
        grants: safeGrants,
        showOwnerName: values.showOwnerName,
        expectedArtifactVersion: artifact.currentVersion,
        ...(freezeStudioDatasets ? { freezeStudioDatasets: true } : {}),
        ...(acknowledgedSnapshotSha256 ? { acknowledgedSnapshotSha256 } : {}),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setActionError(
        formatEnvironmentQueryError(result.cause, resolveMessage) ||
          gt`Failed to create share link.`,
      );
      return;
    }
    if (result.value.status === "secret_warning") {
      setPendingSecret({
        kind: "publish",
        snapshotSha256: result.value.snapshotSha256,
        warnings: result.value.warnings,
      });
      return;
    }
    setPendingSecret(null);
    resetDraft();
    onShareChanged(artifact.id, result.value.share);
  };

  const runUpdate = async (republishSnapshot: boolean, acknowledgedSnapshotSha256?: string) => {
    setBusy(true);
    setActionError(null);
    const safeDefaultRole = sanitizeShareRoleForContext(
      values.defaultRole,
      artifact.kind,
      values.accessMode,
    );
    const safeGrants = values.grants.map((entry) => ({
      ...entry,
      role: sanitizeShareRoleForContext(entry.role, artifact.kind, values.accessMode),
    }));
    const result = await updateShareCmd({
      environmentId,
      input: {
        projectId,
        artifactId: artifact.id,
        accessMode: values.accessMode,
        defaultRole: safeDefaultRole,
        grants: safeGrants,
        showOwnerName: values.showOwnerName,
        republishSnapshot,
        ...(republishSnapshot ? { expectedArtifactVersion: artifact.currentVersion } : {}),
        ...(republishSnapshot && canFreezeStudioDatasets ? { freezeStudioDatasets } : {}),
        ...(acknowledgedSnapshotSha256 ? { acknowledgedSnapshotSha256 } : {}),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setActionError(
        formatEnvironmentQueryError(result.cause, resolveMessage) || gt`Failed to update share.`,
      );
      return;
    }
    if (result.value.status === "secret_warning") {
      setPendingSecret({
        kind: "update",
        republishSnapshot,
        snapshotSha256: result.value.snapshotSha256,
        warnings: result.value.warnings,
      });
      return;
    }
    setPendingSecret(null);
    resetDraft();
    onShareChanged(artifact.id, result.value.share);
  };

  const handleRotate = async () => {
    setBusy(true);
    setActionError(null);
    const result = await rotateShareCmd({
      environmentId,
      input: { projectId, artifactId: artifact.id },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setActionError(
        formatEnvironmentQueryError(result.cause, resolveMessage) ||
          gt`Failed to rotate share link.`,
      );
      return;
    }
    setCopiedLink(false);
    onShareChanged(artifact.id, result.value.share);
  };

  const handleRevoke = async () => {
    setBusy(true);
    setActionError(null);
    const result = await revokeShareCmd({
      environmentId,
      input: { projectId, artifactId: artifact.id },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setActionError(
        formatEnvironmentQueryError(result.cause, resolveMessage) ||
          gt`Failed to revoke share link.`,
      );
      return;
    }
    setCopiedLink(false);
    resetDraft();
    onShareChanged(artifact.id, null);
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        className="flex-1 bg-screen"
        style={{ paddingTop: Platform.OS === "ios" ? 0 : insets.top, paddingBottom: insets.bottom }}
      >
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <Text textRole="headline" className="font-t3-semibold text-foreground">
              <T>Share artifact</T>
            </Text>
            {share ? (
              <View className="rounded-full bg-update px-2 py-0.5">
                <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                  {share.accessMode === "public" ? <T>Public</T> : <T>Email list</T>}
                </Text>
              </View>
            ) : null}
            {loadingStatus ? <AppActivityIndicator colorClassName="accent-icon-muted" /> : null}
          </View>
          <Chip label={gt`Close`} icon="xmark" size="small" onPress={onClose} />
        </View>

        <ScrollView
          className="flex-1"
          contentContainerClassName="gap-4 px-4 py-4 pb-10"
          keyboardShouldPersistTaps="handled"
        >
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            {artifact.title}
          </Text>

          {!shareable && share === null ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>File reference artifacts cannot be published as shared snapshots.</T>
              </Text>
            </View>
          ) : !effectiveRelayConnected ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Link B3 Connect in Settings → Connections to share artifacts.</T>
              </Text>
            </View>
          ) : (
            <>
              {isViewingOlderVersion ? (
                <View className="rounded-xl border border-border-subtle bg-card px-3 py-2">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>
                      Viewing v<Var>{viewingVersion}</Var>; sharing publishes the latest version (v
                      <Var>{artifact.currentVersion}</Var>).
                    </T>
                  </Text>
                </View>
              ) : null}
              {share ? (
                <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
                  <Text textRole="caption" selectable className="font-mono text-foreground">
                    {share.shareUrl}
                  </Text>
                  <View className="flex-row flex-wrap items-center gap-2">
                    <Button
                      label={copiedLink ? gt`Copied` : gt`Copy link`}
                      icon={copiedLink ? "checkmark" : "doc.on.doc"}
                      tone="secondary"
                      size="compact"
                      onPress={() => void handleCopyUrl(share.shareUrl)}
                    />
                    <Button
                      label={gt`Share`}
                      icon="square.and.arrow.up"
                      tone="primary"
                      size="compact"
                      onPress={() => void handleNativeShare(share.shareUrl)}
                    />
                  </View>

                  {!shareable ? (
                    <Text textRole="caption" className="text-foreground-muted">
                      <T>File reference artifacts cannot be published as shared snapshots.</T>
                    </Text>
                  ) : isOutdated ? (
                    <View className="gap-2 rounded-xl border border-border-subtle bg-screen p-3">
                      <Text textRole="caption" className="text-foreground-muted">
                        <T>
                          Outdated: v<Var>{share.publishedVersion}</Var> shared, v
                          <Var>{artifact.currentVersion}</Var> local
                        </T>
                      </Text>
                      {canManageShare ? (
                        <Button
                          label={gt`Update shared snapshot`}
                          icon="arrow.clockwise"
                          tone="primary"
                          size="compact"
                          disabled={busy}
                          onPress={() => void runUpdate(true)}
                        />
                      ) : null}
                    </View>
                  ) : (
                    <Text textRole="caption" className="text-foreground-muted">
                      <T>
                        Published snapshot: v<Var>{share.publishedVersion}</Var>
                      </T>
                    </Text>
                  )}
                </View>
              ) : null}

              <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
                <View className="gap-1.5">
                  <Text textRole="label" className="font-t3-semibold text-foreground">
                    <T>Access</T>
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <Chip
                      label={gt`Invited emails`}
                      icon="envelope.badge"
                      size="small"
                      selected={values.accessMode === "email_list"}
                      disabled={!canManageShare || busy}
                      onPress={() => {
                        updateDraft((current) => ({ ...current, accessMode: "email_list" }));
                      }}
                    />
                    <Chip
                      label={gt`Anyone with link`}
                      icon="globe"
                      size="small"
                      selected={values.accessMode === "public"}
                      disabled={!canManageShare || busy}
                      onPress={() => {
                        if (grantRole === "editor") {
                          setGrantRole("commenter");
                        }
                        updateDraft((current) => ({
                          ...current,
                          accessMode: "public",
                          defaultRole: sanitizeShareRoleForContext(
                            current.defaultRole,
                            artifact.kind,
                            "public",
                          ),
                          grants: current.grants.map((entry) => ({
                            ...entry,
                            role: sanitizeShareRoleForContext(entry.role, artifact.kind, "public"),
                          })),
                        }));
                      }}
                    />
                  </View>
                </View>

                <View className="gap-1.5">
                  <Text textRole="label" className="font-t3-semibold text-foreground">
                    <T>Default role</T>
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <Chip
                      label={gt`Viewer`}
                      size="small"
                      selected={values.defaultRole === "viewer"}
                      disabled={!canManageShare || busy}
                      onPress={() => {
                        updateDraft((current) => ({ ...current, defaultRole: "viewer" }));
                      }}
                    />
                    <Chip
                      label={gt`Commenter`}
                      size="small"
                      selected={values.defaultRole === "commenter"}
                      disabled={!canManageShare || busy}
                      onPress={() => {
                        updateDraft((current) => ({ ...current, defaultRole: "commenter" }));
                      }}
                    />
                    {canUseEditorRole ? (
                      <Chip
                        label={gt`Editor`}
                        size="small"
                        selected={values.defaultRole === "editor"}
                        disabled={!canManageShare || busy}
                        onPress={() => {
                          updateDraft((current) => ({ ...current, defaultRole: "editor" }));
                        }}
                      />
                    ) : null}
                  </View>
                  {artifact.kind === "canvas" ? (
                    <Text textRole="caption" className="text-foreground-muted">
                      {canUseEditorRole ? (
                        <T>
                          External canvas editors can co-edit live and add draft stickies or
                          proposals, which stay marked external and never automatically wake the
                          Coordinator.
                        </T>
                      ) : (
                        <T>
                          Public links allow viewing or signed-in commenting only. Switch to Invited
                          emails to grant live Editor access.
                        </T>
                      )}
                    </Text>
                  ) : null}
                </View>

                {values.accessMode === "email_list" ? (
                  <View className="gap-2 border-t border-border-subtle pt-3">
                    <Text textRole="label" className="font-t3-semibold text-foreground">
                      <T>Invited emails or domains</T>
                    </Text>
                    {canManageShare ? (
                      <View className="gap-2">
                        <AppTextInput
                          accessibilityLabel={gt`Invite email or domain`}
                          value={grantInput}
                          onChangeText={(value) => {
                            setGrantInput(value);
                            if (grantError) setGrantError(null);
                          }}
                          placeholder={gt`alice@acme.com or @acme.com`}
                          autoCapitalize="none"
                          autoCorrect={false}
                          keyboardType="email-address"
                          editable={!busy}
                          className="min-h-11 py-2"
                        />
                        <View className="flex-row flex-wrap items-center justify-between gap-2">
                          <View className="flex-row items-center gap-1.5">
                            <Chip
                              label={gt`Viewer`}
                              size="small"
                              selected={effectiveGrantRole === "viewer"}
                              disabled={busy}
                              onPress={() => setGrantRole("viewer")}
                            />
                            <Chip
                              label={gt`Commenter`}
                              size="small"
                              selected={effectiveGrantRole === "commenter"}
                              disabled={busy}
                              onPress={() => setGrantRole("commenter")}
                            />
                            {canUseEditorRole ? (
                              <Chip
                                label={gt`Editor`}
                                size="small"
                                selected={effectiveGrantRole === "editor"}
                                disabled={busy}
                                onPress={() => setGrantRole("editor")}
                              />
                            ) : null}
                          </View>
                          <Button
                            label={gt`Add invite`}
                            icon="plus"
                            tone="secondary"
                            size="compact"
                            disabled={busy || grantInput.trim().length === 0}
                            onPress={handleAddGrant}
                          />
                        </View>
                      </View>
                    ) : null}

                    {grantError ? (
                      <Text textRole="caption" className="text-danger-foreground">
                        {grantError}
                      </Text>
                    ) : null}

                    {values.grants.length > 0 ? (
                      <View className="gap-2">
                        {values.grants.map((entry) => (
                          <View
                            key={`${entry.grantType}:${entry.principal}`}
                            className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-screen px-3 py-2"
                          >
                            <Text
                              textRole="caption"
                              numberOfLines={1}
                              className="min-w-0 flex-1 font-mono text-foreground"
                            >
                              {entry.grantType === "domain"
                                ? `@${entry.principal}`
                                : entry.principal}
                            </Text>
                            <View className="flex-row items-center gap-1.5">
                              <Chip
                                label={
                                  entry.role === "editor" && canUseEditorRole
                                    ? gt`Editor`
                                    : entry.role === "commenter"
                                      ? gt`Commenter`
                                      : gt`Viewer`
                                }
                                size="small"
                                disabled={!canManageShare || busy}
                                onPress={() => handleToggleGrantRole(entry)}
                              />
                              {canManageShare ? (
                                <Chip
                                  label={gt`Remove`}
                                  icon="xmark"
                                  size="small"
                                  disabled={busy}
                                  onPress={() => handleRemoveGrant(entry)}
                                />
                              ) : null}
                            </View>
                          </View>
                        ))}
                      </View>
                    ) : (
                      <Text textRole="caption" className="text-foreground-muted">
                        <T>Only you can view until you invite an email or company domain.</T>
                      </Text>
                    )}
                  </View>
                ) : null}

                <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle pt-3">
                  <Text textRole="footnote" className="flex-1 text-foreground">
                    <T>Show owner name on shared page</T>
                  </Text>
                  <ThemedSwitch
                    value={values.showOwnerName}
                    disabled={!canManageShare || busy}
                    onValueChange={(checked) => {
                      updateDraft((current) => ({ ...current, showOwnerName: checked }));
                    }}
                  />
                </View>

                {isStudioHtml ? (
                  <View className="gap-1.5 border-t border-border-subtle pt-3">
                    <View className="flex-row items-center justify-between gap-3">
                      <Text textRole="footnote" className="flex-1 font-t3-semibold text-foreground">
                        <T>Freeze declared JSON datasets</T>
                      </Text>
                      <ThemedSwitch
                        value={freezeStudioDatasets}
                        disabled={!canManageShare || busy || !canFreezeStudioDatasets}
                        onValueChange={(checked) => {
                          if (!canFreezeStudioDatasets) return;
                          updateDraft((current) => ({
                            ...current,
                            freezeToggled: { version: artifact.currentVersion, enabled: checked },
                          }));
                        }}
                      />
                    </View>
                    <Text textRole="caption" className="text-foreground-muted">
                      {canFreezeStudioDatasets ? (
                        <T>
                          Embeds read-only snapshots of declared JSON datasets (
                          <Var>{studioDeclaredSlugs.join(", ")}</Var>). Board tasks and project
                          metadata are never included.
                        </T>
                      ) : isViewingOlderVersion ? (
                        <T>
                          Switch to the latest version (v<Var>{artifact.currentVersion}</Var>) to
                          freeze declared JSON datasets.
                        </T>
                      ) : (
                        <T>
                          Studio HTML shares publish data-free. Declare JSON sources with
                          t3-studio-sources to freeze read-only datasets.
                        </T>
                      )}
                    </Text>
                  </View>
                ) : null}
              </View>

              {pendingSecret !== null && pendingSecret.warnings.length > 0 ? (
                <View className="gap-2 rounded-2xl border border-danger-border bg-danger/10 p-4">
                  <Text textRole="label" className="font-t3-semibold text-danger-foreground">
                    <T>Potential secrets detected in artifact</T>
                  </Text>
                  {pendingSecret.warnings.map((warning) => (
                    <Text
                      key={`${warning.ruleId}:${warning.line}`}
                      textRole="caption"
                      className="font-mono text-foreground-muted"
                    >
                      <T>
                        Line <Var>{warning.line}</Var>: <Var>{warning.label}</Var> (
                        <Var>{warning.snippet}</Var>)
                      </T>
                    </Text>
                  ))}
                  <View className="flex-row flex-wrap items-center justify-end gap-2 pt-1">
                    <Button
                      label={gt`Cancel`}
                      tone="secondary"
                      size="compact"
                      disabled={busy}
                      onPress={() => setPendingSecret(null)}
                    />
                    <Button
                      label={gt`Publish anyway`}
                      tone="danger"
                      size="compact"
                      disabled={busy}
                      onPress={() => {
                        if (pendingSecret.kind === "publish") {
                          void runPublish(pendingSecret.snapshotSha256);
                        } else {
                          void runUpdate(
                            pendingSecret.republishSnapshot,
                            pendingSecret.snapshotSha256,
                          );
                        }
                      }}
                    />
                  </View>
                </View>
              ) : null}

              {actionError ? (
                <Text textRole="caption" className="text-danger-foreground">
                  {actionError}
                </Text>
              ) : null}

              {canManageShare ? (
                <View className="gap-2">
                  {share === null ? (
                    <Button
                      label={busy ? gt`Publishing...` : gt`Create share link`}
                      icon="square.and.arrow.up"
                      tone="primary"
                      fullWidth
                      disabled={busy}
                      onPress={() => void runPublish()}
                    />
                  ) : (
                    <>
                      {hasConfigChanges ? (
                        <Button
                          label={gt`Save changes`}
                          tone="primary"
                          fullWidth
                          disabled={busy}
                          onPress={() => void runUpdate(freezeStudioToggled)}
                        />
                      ) : null}
                      <View className="flex-row flex-wrap items-center gap-2">
                        <Button
                          label={gt`Rotate link`}
                          icon="arrow.clockwise"
                          tone="secondary"
                          size="compact"
                          disabled={busy}
                          onPress={() => void handleRotate()}
                        />
                        <Button
                          label={gt`Revoke`}
                          icon="trash"
                          tone="danger"
                          size="compact"
                          disabled={busy}
                          onPress={() => void handleRevoke()}
                        />
                      </View>
                    </>
                  )}
                </View>
              ) : null}
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}
