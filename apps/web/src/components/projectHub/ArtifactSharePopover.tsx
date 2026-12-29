import { m as resolveHubMessage } from "../../i18n/messages";
import { useAtomValue } from "@effect/atom-react";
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
import { msg, T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LockIcon,
  PlusIcon,
  RefreshCwIcon,
  Share2Icon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

interface ArtifactSharePopoverProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly artifact: ProjectArtifactMeta;
  readonly share: ArtifactShareSummary | null;
  readonly relayConnected: boolean;
  readonly isStudioHtml?: boolean | undefined;
  readonly studioDeclaredSlugs?: ReadonlyArray<string> | undefined;
  readonly viewingVersion?: number | undefined;
  readonly autoOpen?: boolean | undefined;
  readonly onAutoOpenConsumed?: (() => void) | undefined;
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

export function ArtifactSharePopover(props: ArtifactSharePopoverProps) {
  return <ArtifactSharePopoverInner key={props.artifact.id} {...props} />;
}

function ArtifactSharePopoverInner({
  environmentId,
  projectId,
  artifact,
  share,
  relayConnected,
  isStudioHtml = false,
  studioDeclaredSlugs = [],
  viewingVersion,
  autoOpen = false,
  onAutoOpenConsumed,
  onShareChanged,
}: ArtifactSharePopoverProps) {
  const gt = useGT();
  const canReadShare = useAtomValue(
    serverEnvironment.projectHubArtifactShareGet.permissionAtom(environmentId),
  );
  const canManageShare = useAtomValue(
    serverEnvironment.projectHubArtifactSharePublish.permissionAtom(environmentId),
  );

  const getShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactShareGet, {
    reportFailure: false,
  });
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

  const [open, setOpen] = useState(autoOpen && (canReadShare || canManageShare));
  const [loadingStatus, setLoadingStatus] = useState(autoOpen && canReadShare);
  const [liveRelayConnected, setLiveRelayConnected] = useState<boolean | null>(null);
  const [draft, setDraft] = useState<ShareDraftState>({ kind: "clean" });
  const [grantInput, setGrantInput] = useState("");
  const [grantRole, setGrantRole] = useState<ShareRole>("viewer");
  const [grantError, setGrantError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingSecret, setPendingSecret] = useState<PendingSecretConfirmation | null>(null);

  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "share-link",
      unavailableMessage: msg("Clipboard API is unavailable while copying share link."),
      failureMessage: msg("Failed to copy share link to the clipboard."),
    },
  });

  const handleAutoOpen = useStableCallback(() => {
    onAutoOpenConsumed?.();
    if (!canReadShare && !canManageShare) return;
    setOpen(true);
    setDraft({ kind: "clean" });
    setGrantInput("");
    setGrantError(null);
    setActionError(null);
    if (canReadShare) setLoadingStatus(true);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Consumes one-shot command palette open requests.
  useEffect(() => {
    if (!autoOpen) return;
    handleAutoOpen();
  }, [autoOpen, handleAutoOpen]);

  const fetchShareStatus = useStableCallback(
    (envId: EnvironmentId, projId: ProjectId, artId: string) =>
      getShareCmd({
        environmentId: envId,
        input: { projectId: projId, artifactId: artId },
      }),
  );
  const handleShareLoaded = useStableCallback(
    (relayConnectedValue: boolean, nextShare: ArtifactShareSummary | null) => {
      setLiveRelayConnected(relayConnectedValue);
      onShareChanged(artifact.id, nextShare);
    },
  );
  const handleShareLoadError = useStableCallback(
    (cause: Parameters<typeof formatEnvironmentQueryError>[0]) => {
      setActionError(
        formatEnvironmentQueryError(cause, resolveHubMessage) || gt`Failed to load share status.`,
      );
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refreshes live share status from the server while the popover is open.
  useEffect(() => {
    if (!open || !canReadShare) return;
    let cancelled = false;
    void (async () => {
      const result = await fetchShareStatus(environmentId, projectId, artifact.id);
      if (cancelled) return;
      if (result._tag === "Success") {
        handleShareLoaded(result.value.relayConnected, result.value.share);
      } else {
        handleShareLoadError(result.cause);
      }
      setLoadingStatus(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    artifact.id,
    canReadShare,
    environmentId,
    fetchShareStatus,
    handleShareLoaded,
    handleShareLoadError,
    open,
    projectId,
  ]);

  if (!canReadShare && !canManageShare) {
    return null;
  }

  const roleLabel = (role: ShareRole): string => {
    switch (role) {
      case "editor":
        return gt`Editor`;
      case "commenter":
        return gt`Commenter`;
      case "viewer":
        return gt`Viewer`;
    }
  };
  const accessModeLabel = (mode: ActiveShareAccessMode): string =>
    mode === "public" ? gt`Anyone with link` : gt`Invited emails`;

  const values = draft.kind === "dirty" ? draft.values : draftValuesFromShare(share, artifact.kind);
  const canUseEditorRole = artifact.kind === "canvas" && values.accessMode === "email_list";
  const effectiveGrantRole = sanitizeShareRoleForContext(
    grantRole,
    artifact.kind,
    values.accessMode,
  );
  const effectiveRelayConnected = liveRelayConnected ?? relayConnected;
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
  const shareable = isShareableArtifactKind(artifact.kind);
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

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      resetDraft();
      setActionError(null);
      if (canReadShare) setLoadingStatus(true);
    } else {
      setLoadingStatus(false);
      setLiveRelayConnected(null);
      setPendingSecret(null);
      setActionError(null);
      setGrantError(null);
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

  const handleChangeGrantRole = (target: ArtifactShareGrant, role: ShareRole) => {
    const safeRole = sanitizeShareRoleForContext(role, artifact.kind, values.accessMode);
    updateDraft((current) => ({
      ...current,
      grants: current.grants.map((item) =>
        item.grantType === target.grantType && item.principal === target.principal
          ? { ...item, role: safeRole }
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
        formatEnvironmentQueryError(result.cause, resolveHubMessage) ||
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
    toastManager.add({
      type: "success",
      title: gt`Share link created`,
    });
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
        formatEnvironmentQueryError(result.cause, resolveHubMessage) || gt`Failed to update share.`,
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
    toastManager.add({
      type: "success",
      title: republishSnapshot ? gt`Shared snapshot updated` : gt`Share settings saved`,
    });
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
        formatEnvironmentQueryError(result.cause, resolveHubMessage) ||
          gt`Failed to rotate share link.`,
      );
      return;
    }
    onShareChanged(artifact.id, result.value.share);
    toastManager.add({
      type: "success",
      title: gt`Share link rotated`,
    });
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
        formatEnvironmentQueryError(result.cause, resolveHubMessage) ||
          gt`Failed to revoke share link.`,
      );
      return;
    }
    resetDraft();
    onShareChanged(artifact.id, null);
    toastManager.add({
      type: "success",
      title: gt`Share link revoked`,
    });
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant={share ? "secondary" : "outline"}
            disabled={!shareable && share === null}
            title={
              !shareable && share === null
                ? gt`File reference artifacts cannot be shared`
                : share
                  ? gt`Manage shared artifact link`
                  : gt`Share artifact`
            }
          />
        }
      >
        <Share2Icon />
        {share ? <T>Shared</T> : <T>Share</T>}
      </PopoverTrigger>
      <PopoverPopup width="lg" align="end" side="bottom">
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-foreground">
                <T>Share artifact</T>
              </span>
              {share ? (
                <Badge variant="secondary" size="sm">
                  {share.accessMode === "public" ? (
                    <>
                      <GlobeIcon className="size-3" />
                      <T>Public</T>
                    </>
                  ) : (
                    <>
                      <LockIcon className="size-3" />
                      <T>Email list</T>
                    </>
                  )}
                </Badge>
              ) : null}
            </div>
            {loadingStatus ? <Spinner size="sm" /> : null}
          </div>

          {!shareable && share === null ? (
            <p className="text-xs text-muted-foreground">
              <T>File reference artifacts cannot be published as shared snapshots.</T>
            </p>
          ) : !effectiveRelayConnected ? (
            <div className="rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
              <T>Link B3 Connect in Settings → Connections to share artifacts.</T>
            </div>
          ) : (
            <>
              {isViewingOlderVersion ? (
                <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground">
                  <T>
                    Viewing v<Var>{viewingVersion}</Var>; sharing publishes the latest version (v
                    <Var>{artifact.currentVersion}</Var>).
                  </T>
                </div>
              ) : null}
              {share ? (
                <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 p-2.5">
                  <div className="flex items-center gap-1.5">
                    <Input
                      readOnly
                      value={share.shareUrl}
                      aria-label={gt`Share link URL`}
                      size="sm"
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => copyToClipboard(share.shareUrl)}
                    >
                      {isCopied ? <CheckIcon /> : <CopyIcon />}
                      {isCopied ? <T>Copied</T> : <T>Copy</T>}
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="outline"
                      aria-label={gt`Open share link`}
                      render={<a href={share.shareUrl} target="_blank" rel="noopener noreferrer" />}
                    >
                      <ExternalLinkIcon />
                    </Button>
                  </div>
                  {!shareable ? (
                    <p className="text-xs text-muted-foreground">
                      <T>File reference artifacts cannot be published as shared snapshots.</T>
                    </p>
                  ) : isOutdated ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2 py-1.5 text-xs">
                      <span className="text-muted-foreground">
                        <T>
                          Outdated: v<Var>{share.publishedVersion}</Var> shared, v
                          <Var>{artifact.currentVersion}</Var> local
                        </T>
                      </span>
                      {canManageShare ? (
                        <Button
                          size="xs"
                          variant="default"
                          disabled={busy}
                          onClick={() => void runUpdate(true)}
                        >
                          <RefreshCwIcon />
                          <T>Update shared snapshot</T>
                        </Button>
                      ) : null}
                    </div>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      <T>
                        Published snapshot: v<Var>{share.publishedVersion}</Var>
                      </T>
                    </span>
                  )}
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-foreground">
                    <T>Access</T>
                  </span>
                  <Select
                    value={values.accessMode}
                    disabled={!canManageShare || busy}
                    onValueChange={(value) => {
                      if (value === "email_list" || value === "public") {
                        if (value === "public" && grantRole === "editor") {
                          setGrantRole("commenter");
                        }
                        updateDraft((current) => ({
                          ...current,
                          accessMode: value,
                          defaultRole: sanitizeShareRoleForContext(
                            current.defaultRole,
                            artifact.kind,
                            value,
                          ),
                          grants: current.grants.map((entry) => ({
                            ...entry,
                            role: sanitizeShareRoleForContext(entry.role, artifact.kind, value),
                          })),
                        }));
                      }
                    }}
                  >
                    <SelectTrigger size="xs" aria-label={gt`Share access mode`}>
                      <SelectValue>{accessModeLabel(values.accessMode)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="email_list">{gt`Invited emails`}</SelectItem>
                      <SelectItem value="public">{gt`Anyone with link`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-foreground">
                    <T>Default role</T>
                  </span>
                  <Select
                    key={canUseEditorRole ? "default-role-editor" : "default-role-standard"}
                    value={sanitizeShareRoleForContext(
                      values.defaultRole,
                      artifact.kind,
                      values.accessMode,
                    )}
                    disabled={!canManageShare || busy}
                    onValueChange={(value) => {
                      if (
                        value === "viewer" ||
                        value === "commenter" ||
                        (value === "editor" && canUseEditorRole)
                      ) {
                        updateDraft((current) => ({ ...current, defaultRole: value }));
                      }
                    }}
                  >
                    <SelectTrigger size="xs" aria-label={gt`Default share role`}>
                      <SelectValue>
                        {roleLabel(
                          sanitizeShareRoleForContext(
                            values.defaultRole,
                            artifact.kind,
                            values.accessMode,
                          ),
                        )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="viewer">{gt`Viewer`}</SelectItem>
                      <SelectItem value="commenter">{gt`Commenter`}</SelectItem>
                      {canUseEditorRole ? (
                        <SelectItem value="editor">{gt`Editor`}</SelectItem>
                      ) : null}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              {artifact.kind === "canvas" ? (
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  {canUseEditorRole ? (
                    <T>
                      External canvas editors can co-edit live and add draft stickies or proposals,
                      which stay marked external and never automatically wake the Coordinator.
                    </T>
                  ) : (
                    <T>
                      Public links allow viewing or signed-in commenting only. Switch to Invited
                      emails to grant live Editor access.
                    </T>
                  )}
                </p>
              ) : null}

              {values.accessMode === "email_list" ? (
                <div className="flex flex-col gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Invited emails or domains</T>
                  </span>
                  {canManageShare ? (
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={grantInput}
                        onChange={(event) => {
                          setGrantInput(event.target.value);
                          if (grantError) setGrantError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            handleAddGrant();
                          }
                        }}
                        placeholder={gt`alice@acme.com or @acme.com`}
                        aria-label={gt`Invite email or domain`}
                        size="sm"
                        disabled={busy}
                      />
                      <div className="w-28 shrink-0">
                        <Select
                          key={canUseEditorRole ? "invite-role-editor" : "invite-role-standard"}
                          value={effectiveGrantRole}
                          disabled={busy}
                          onValueChange={(value) => {
                            if (
                              value === "viewer" ||
                              value === "commenter" ||
                              (value === "editor" && canUseEditorRole)
                            ) {
                              setGrantRole(value);
                            }
                          }}
                        >
                          <SelectTrigger size="xs" aria-label={gt`Invite role`}>
                            <SelectValue>{roleLabel(effectiveGrantRole)}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="viewer">{gt`Viewer`}</SelectItem>
                            <SelectItem value="commenter">{gt`Commenter`}</SelectItem>
                            {canUseEditorRole ? (
                              <SelectItem value="editor">{gt`Editor`}</SelectItem>
                            ) : null}
                          </SelectPopup>
                        </Select>
                      </div>
                      <Button
                        size="icon-xs"
                        variant="outline"
                        aria-label={gt`Add invite`}
                        disabled={busy || grantInput.trim().length === 0}
                        onClick={handleAddGrant}
                      >
                        <PlusIcon />
                      </Button>
                    </div>
                  ) : null}
                  {grantError ? (
                    <p role="alert" className="text-xs text-destructive">
                      {grantError}
                    </p>
                  ) : null}
                  {values.grants.length > 0 ? (
                    <ul className="flex max-h-36 flex-col gap-1 overflow-y-auto rounded-md border border-border p-1.5">
                      {values.grants.map((entry) => (
                        <li
                          key={`${entry.grantType}:${entry.principal}`}
                          className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-xs"
                        >
                          <span className="min-w-0 truncate font-mono text-foreground">
                            {entry.grantType === "domain" ? `@${entry.principal}` : entry.principal}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            <div className="w-24">
                              <Select
                                key={
                                  canUseEditorRole
                                    ? `grant-role-editor:${entry.grantType}:${entry.principal}`
                                    : `grant-role-standard:${entry.grantType}:${entry.principal}`
                                }
                                value={sanitizeShareRoleForContext(
                                  entry.role,
                                  artifact.kind,
                                  values.accessMode,
                                )}
                                disabled={!canManageShare || busy}
                                onValueChange={(value) => {
                                  if (
                                    value === "viewer" ||
                                    value === "commenter" ||
                                    (value === "editor" && canUseEditorRole)
                                  ) {
                                    handleChangeGrantRole(entry, value);
                                  }
                                }}
                              >
                                <SelectTrigger size="xs" aria-label={gt`Grant role`}>
                                  <SelectValue>
                                    {roleLabel(
                                      sanitizeShareRoleForContext(
                                        entry.role,
                                        artifact.kind,
                                        values.accessMode,
                                      ),
                                    )}
                                  </SelectValue>
                                </SelectTrigger>
                                <SelectPopup>
                                  <SelectItem value="viewer">{gt`Viewer`}</SelectItem>
                                  <SelectItem value="commenter">{gt`Commenter`}</SelectItem>
                                  {canUseEditorRole ? (
                                    <SelectItem value="editor">{gt`Editor`}</SelectItem>
                                  ) : null}
                                </SelectPopup>
                              </Select>
                            </div>
                            {canManageShare ? (
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label={gt`Remove invite`}
                                disabled={busy}
                                onClick={() => handleRemoveGrant(entry)}
                              >
                                <XIcon />
                              </Button>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      <T>Only you can view until you invite an email or company domain.</T>
                    </p>
                  )}
                </div>
              ) : null}

              <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">
                  <T>Show owner name on shared page</T>
                </span>
                <Switch
                  size="sm"
                  checked={values.showOwnerName}
                  disabled={!canManageShare || busy}
                  onCheckedChange={(checked) => {
                    updateDraft((current) => ({ ...current, showOwnerName: checked }));
                  }}
                />
              </label>

              {isStudioHtml ? (
                <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/20 px-2.5 py-2">
                  <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">
                      <T>Freeze declared JSON datasets</T>
                    </span>
                    <Switch
                      size="sm"
                      checked={freezeStudioDatasets}
                      disabled={!canManageShare || busy || !canFreezeStudioDatasets}
                      onCheckedChange={(checked) => {
                        if (!canFreezeStudioDatasets) return;
                        updateDraft((current) => ({
                          ...current,
                          freezeToggled: { version: artifact.currentVersion, enabled: checked },
                        }));
                      }}
                    />
                  </label>
                  <p className="text-2xs text-muted-foreground">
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
                  </p>
                </div>
              ) : null}

              {pendingSecret !== null && pendingSecret.warnings.length > 0 ? (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs"
                >
                  <div className="flex items-center gap-1.5 font-medium text-destructive">
                    <AlertTriangleIcon className="size-3.5 shrink-0" />
                    <T>Potential secrets detected in artifact</T>
                  </div>
                  <ul className="flex max-h-28 flex-col gap-1 overflow-y-auto text-muted-foreground">
                    {pendingSecret.warnings.map((warning) => (
                      <li key={`${warning.ruleId}:${warning.line}`} className="font-mono">
                        <T>
                          Line <Var>{warning.line}</Var>: <Var>{warning.label}</Var> (
                          <Var>{warning.snippet}</Var>)
                        </T>
                      </li>
                    ))}
                  </ul>
                  <div className="flex items-center justify-end gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setPendingSecret(null)}
                    >
                      <T>Cancel</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => {
                        if (pendingSecret.kind === "publish") {
                          void runPublish(pendingSecret.snapshotSha256);
                        } else {
                          void runUpdate(
                            pendingSecret.republishSnapshot,
                            pendingSecret.snapshotSha256,
                          );
                        }
                      }}
                    >
                      <T>Publish anyway</T>
                    </Button>
                  </div>
                </div>
              ) : null}

              {actionError ? (
                <p role="alert" className="text-xs text-destructive">
                  {actionError}
                </p>
              ) : null}

              {canManageShare ? (
                <>
                  <Separator />
                  {share === null ? (
                    <Button size="xs" disabled={busy} onClick={() => void runPublish()}>
                      <Share2Icon />
                      {busy ? <T>Publishing...</T> : <T>Create share link</T>}
                    </Button>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void handleRotate()}
                        >
                          <RefreshCwIcon />
                          <T>Rotate link</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="destructive"
                          disabled={busy}
                          onClick={() => void handleRevoke()}
                        >
                          <Trash2Icon />
                          <T>Revoke</T>
                        </Button>
                      </div>
                      {hasConfigChanges ? (
                        <Button
                          size="xs"
                          disabled={busy}
                          onClick={() => void runUpdate(freezeStudioToggled)}
                        >
                          <T>Save changes</T>
                        </Button>
                      ) : null}
                    </div>
                  )}
                </>
              ) : null}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
