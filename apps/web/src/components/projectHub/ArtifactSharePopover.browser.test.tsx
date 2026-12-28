import type { ArtifactShareSummary } from "@t3tools/contracts/artifactShares";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectArtifactMeta } from "@t3tools/contracts/projectHub";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-share-ui");
const PROJECT_ID = ProjectId.make("proj-share-ui");
const now = "2026-12-08T01:00:00.000Z";

const baseArtifact: ProjectArtifactMeta = {
  id: "art-1",
  projectId: PROJECT_ID,
  slug: "design-spec",
  title: "Design Spec",
  kind: "markdown",
  mimeType: "text/markdown",
  summary: "Spec",
  tags: [],
  pinned: false,
  currentVersion: 3,
  sourceThreadId: null,
  sourceRunId: null,
  sourcePath: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
};

const publishCalls: Array<Record<string, unknown>> = [];
const updateCalls: Array<Record<string, unknown>> = [];
const rotateCalls: Array<Record<string, unknown>> = [];
const revokeCalls: Array<Record<string, unknown>> = [];
const MOCK_WARNING_SHA256 = "e".repeat(64);
let nextPublishReturnsWarning = false;
let currentMockShare: ArtifactShareSummary | null = null;

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: (async (
      _registry: unknown,
      command: { readonly label?: string },
      payload: { readonly input?: Record<string, unknown> },
    ) => {
      const label = command?.label ?? "";
      const input = payload?.input ?? {};
      if (label.endsWith("artifact-share-get")) {
        return {
          _tag: "Success",
          value: { share: currentMockShare, relayConnected: true },
        };
      }
      if (label.endsWith("artifact-share-publish")) {
        publishCalls.push(input);
        if (nextPublishReturnsWarning && input.acknowledgedSnapshotSha256 !== MOCK_WARNING_SHA256) {
          return {
            _tag: "Success",
            value: {
              status: "secret_warning",
              snapshotSha256: MOCK_WARNING_SHA256,
              warnings: [
                {
                  ruleId: "aws_access_key",
                  label: "AWS Access Key ID",
                  line: 4,
                  snippet: "AKIAIO…MPLE",
                },
              ],
            },
          };
        }
        currentMockShare = {
          shareId: "share-1",
          artifactId: baseArtifact.id,
          shareUrl: "https://app.b3hub.dev/s/tok-initial",
          accessMode: (input.accessMode as "email_list" | "public") ?? "email_list",
          defaultRole: (input.defaultRole as "viewer" | "commenter") ?? "viewer",
          grants: (input.grants as ArtifactShareSummary["grants"]) ?? [],
          publishedVersion: baseArtifact.currentVersion,
          snapshotSeq: 1,
          notifyMode: "digest",
          showOwnerName: Boolean(input.showOwnerName),
          createdAt: now,
          updatedAt: now,
        };
        return {
          _tag: "Success",
          value: { status: "published", share: currentMockShare },
        };
      }
      if (label.endsWith("artifact-share-update")) {
        updateCalls.push(input);
        if (currentMockShare) {
          currentMockShare = {
            ...currentMockShare,
            publishedVersion: input.republishSnapshot
              ? baseArtifact.currentVersion
              : currentMockShare.publishedVersion,
            snapshotSeq: input.republishSnapshot
              ? currentMockShare.snapshotSeq + 1
              : currentMockShare.snapshotSeq,
          };
        }
        return {
          _tag: "Success",
          value: { status: "updated", share: currentMockShare },
        };
      }
      if (label.endsWith("artifact-share-rotate")) {
        rotateCalls.push(input);
        if (currentMockShare) {
          currentMockShare = {
            ...currentMockShare,
            shareUrl: "https://app.b3hub.dev/s/tok-rotated",
          };
        }
        return { _tag: "Success", value: { share: currentMockShare } };
      }
      if (label.endsWith("artifact-share-revoke")) {
        revokeCalls.push(input);
        currentMockShare = null;
        return { _tag: "Success", value: { revoked: true } };
      }
      return { _tag: "Success", value: {} };
    }) as unknown as typeof actual.runAtomCommand,
  };
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const allowAtom = () => ({}) as never;
  const wrap = <T extends { readonly label: string }>(cmd: T) => ({
    ...cmd,
    permissionAtom: allowAtom,
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubArtifactShareGet: wrap(actual.serverEnvironment.projectHubArtifactShareGet),
      projectHubArtifactSharePublish: wrap(actual.serverEnvironment.projectHubArtifactSharePublish),
      projectHubArtifactShareUpdate: wrap(actual.serverEnvironment.projectHubArtifactShareUpdate),
      projectHubArtifactShareRotate: wrap(actual.serverEnvironment.projectHubArtifactShareRotate),
      projectHubArtifactShareRevoke: wrap(actual.serverEnvironment.projectHubArtifactShareRevoke),
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: () => true,
  };
});

const { ArtifactSharePopover } = await import("./ArtifactSharePopover");

it("blocks consumer webmail wildcards, confirms secret warnings, and publishes grants", async () => {
  publishCalls.length = 0;
  currentMockShare = null;
  nextPublishReturnsWarning = true;
  const onShareChanged = vi.fn();

  await using screen = await render(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={baseArtifact}
      share={null}
      relayConnected={true}
      onShareChanged={onShareChanged}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Share" }));

  const input = screen.getByLabelText("Invite email or domain");
  await userEvent.fill(input, "@gmail.com");
  await userEvent.click(screen.getByRole("button", { name: "Add invite" }));
  await expect
    .element(screen.getByText(/Consumer webmail domains cannot be added as @domain wildcards/i))
    .toBeVisible();

  await userEvent.clear(input);
  await userEvent.fill(input, "alice@gmail.com");
  await userEvent.click(screen.getByRole("button", { name: "Add invite" }));
  await expect.element(screen.getByText("alice@gmail.com")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Create share link" }));
  await expect.element(screen.getByText("Potential secrets detected in artifact")).toBeVisible();
  await expect.element(screen.getByText(/AWS Access Key ID/i)).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Publish anyway" }));
  expect(publishCalls).toHaveLength(2);
  expect(publishCalls[1]?.acknowledgedSnapshotSha256).toBe(MOCK_WARNING_SHA256);
  expect(onShareChanged).toHaveBeenCalledWith(
    "art-1",
    expect.objectContaining({ shareUrl: "https://app.b3hub.dev/s/tok-initial" }),
  );
});

it("shows outdated snapshot indicator, updates snapshot, rotates link, and revokes", async () => {
  updateCalls.length = 0;
  rotateCalls.length = 0;
  revokeCalls.length = 0;
  const outdatedShare: ArtifactShareSummary = {
    shareId: "share-existing",
    artifactId: baseArtifact.id,
    shareUrl: "https://app.b3hub.dev/s/tok-v1",
    accessMode: "public",
    defaultRole: "commenter",
    grants: [],
    publishedVersion: 1,
    snapshotSeq: 1,
    notifyMode: "digest",
    showOwnerName: false,
    createdAt: now,
    updatedAt: now,
  };
  currentMockShare = outdatedShare;
  const onShareChanged = vi.fn();

  await using screen = await render(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={baseArtifact}
      share={outdatedShare}
      relayConnected={true}
      onShareChanged={onShareChanged}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Shared" }));
  await expect.element(screen.getByText(/Outdated: v1 shared, v3 local/i)).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Update shared snapshot" }));
  expect(updateCalls).toHaveLength(1);
  expect(updateCalls[0]?.republishSnapshot).toBe(true);

  await userEvent.click(screen.getByRole("button", { name: "Rotate link" }));
  expect(rotateCalls).toHaveLength(1);

  await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(revokeCalls).toHaveLength(1);
  expect(onShareChanged).toHaveBeenCalledWith("art-1", null);
});

it("keeps management and revoke controls accessible when an already-shared artifact becomes file_ref", async () => {
  revokeCalls.length = 0;
  const existingShare: ArtifactShareSummary = {
    shareId: "share-file-ref",
    artifactId: baseArtifact.id,
    shareUrl: "https://app.b3hub.dev/s/tok-file-ref",
    accessMode: "public",
    defaultRole: "viewer",
    grants: [],
    publishedVersion: 1,
    snapshotSeq: 1,
    notifyMode: "digest",
    showOwnerName: false,
    createdAt: now,
    updatedAt: now,
  };
  currentMockShare = existingShare;
  const onShareChanged = vi.fn();

  await using screen = await render(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={{ ...baseArtifact, kind: "file_ref", currentVersion: 4 }}
      share={existingShare}
      relayConnected={true}
      onShareChanged={onShareChanged}
    />,
  );

  // Trigger must remain enabled when an existing share is present, even for file_ref.
  const trigger = screen.getByRole("button", { name: "Shared" });
  await expect.element(trigger).toBeEnabled();
  await userEvent.click(trigger);

  await expect
    .element(screen.getByLabelText("Share link URL"))
    .toHaveValue("https://app.b3hub.dev/s/tok-file-ref");
  // Snapshot updates are gated off for file_ref, while Copy/Rotate/Revoke remain accessible.
  await expect
    .element(screen.getByText("File reference artifacts cannot be published as shared snapshots."))
    .toBeVisible();
  expect(document.body.textContent).not.toContain("Update shared snapshot");

  await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(revokeCalls).toHaveLength(1);
  expect(onShareChanged).toHaveBeenCalledWith("art-1", null);
});

it("resets draft access policy when switching from a public shared artifact to an email_list shared artifact", async () => {
  updateCalls.length = 0;
  const publicArtifact: ProjectArtifactMeta = {
    ...baseArtifact,
    id: "art-public",
    slug: "public-doc",
    title: "Public Doc",
    currentVersion: 2,
  };
  const publicShare: ArtifactShareSummary = {
    shareId: "share-public",
    artifactId: publicArtifact.id,
    shareUrl: "https://app.b3hub.dev/s/tok-public",
    accessMode: "public",
    defaultRole: "commenter",
    grants: [],
    publishedVersion: 2,
    snapshotSeq: 1,
    notifyMode: "digest",
    showOwnerName: true,
    createdAt: now,
    updatedAt: now,
  };

  const restrictedArtifact: ProjectArtifactMeta = {
    ...baseArtifact,
    id: "art-restricted",
    slug: "restricted-doc",
    title: "Restricted Doc",
    currentVersion: 3,
  };
  const restrictedShare: ArtifactShareSummary = {
    shareId: "share-restricted",
    artifactId: restrictedArtifact.id,
    shareUrl: "https://app.b3hub.dev/s/tok-restricted",
    accessMode: "email_list",
    defaultRole: "viewer",
    grants: [{ grantType: "email", principal: "alice@acme.com", role: "viewer" }],
    publishedVersion: 1,
    snapshotSeq: 1,
    notifyMode: "digest",
    showOwnerName: false,
    createdAt: now,
    updatedAt: now,
  };

  const onShareChanged = vi.fn();
  currentMockShare = publicShare;

  await using screen = await render(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={publicArtifact}
      share={publicShare}
      relayConnected={true}
      onShareChanged={onShareChanged}
    />,
  );

  // Open the public artifact popover first.
  await userEvent.click(screen.getByRole("button", { name: "Shared" }));
  await expect.element(screen.getByText("Public")).toBeVisible();

  // Switch to the restricted email_list artifact on the same component slot.
  currentMockShare = restrictedShare;
  await screen.rerender(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={restrictedArtifact}
      share={restrictedShare}
      relayConnected={true}
      onShareChanged={onShareChanged}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Shared" }));
  await expect.element(screen.getByText("Email list")).toBeVisible();
  await expect.element(screen.getByText("alice@acme.com")).toBeVisible();
  await expect.element(screen.getByText(/Outdated: v1 shared, v3 local/i)).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Update shared snapshot" }));
  expect(updateCalls).toHaveLength(1);
  expect(updateCalls[0]?.artifactId).toBe(restrictedArtifact.id);
  expect(updateCalls[0]?.republishSnapshot).toBe(true);
  expect(updateCalls[0]?.accessMode).toBe("email_list");
  expect(updateCalls[0]?.defaultRole).toBe("viewer");
  expect(updateCalls[0]?.showOwnerName).toBe(false);
  expect(updateCalls[0]?.grants).toEqual([
    { grantType: "email", principal: "alice@acme.com", role: "viewer" },
  ]);
});

it("defaults Studio HTML shares to data-free and sends freezeStudioDatasets when opted in", async () => {
  publishCalls.length = 0;
  currentMockShare = null;
  nextPublishReturnsWarning = false;
  const onShareChanged = vi.fn();
  const studioArtifact: ProjectArtifactMeta = {
    ...baseArtifact,
    id: "art-studio",
    slug: "studio-board",
    title: "Studio Dashboard",
    kind: "html",
    mimeType: "text/html",
  };

  await using screen = await render(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={studioArtifact}
      share={null}
      relayConnected={true}
      isStudioHtml={true}
      studioDeclaredSlugs={["metrics"]}
      autoOpen={true}
      onShareChanged={onShareChanged}
    />,
  );

  // External autoOpen opens the popover automatically.
  await expect.element(screen.getByText("Freeze declared JSON datasets")).toBeVisible();
  await expect
    .element(screen.getByText(/Board tasks and project metadata are never included/i))
    .toBeVisible();

  const freezeSwitch = screen.getByRole("switch", { name: /Freeze declared JSON datasets/i });
  await expect.element(freezeSwitch).not.toBeChecked();

  await userEvent.click(freezeSwitch);
  await expect.element(freezeSwitch).toBeChecked();

  await userEvent.click(screen.getByRole("button", { name: "Create share link" }));
  expect(publishCalls).toHaveLength(1);
  expect(publishCalls[0]?.freezeStudioDatasets).toBe(true);
  expect(publishCalls[0]?.expectedArtifactVersion).toBe(studioArtifact.currentVersion);

  // P2 #3: Revoking resets freezeStudioDatasets back to false so a subsequent share starts data-free.
  const publishedShare = currentMockShare!;
  await screen.rerender(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={studioArtifact}
      share={publishedShare}
      relayConnected={true}
      isStudioHtml={true}
      studioDeclaredSlugs={["metrics"]}
      onShareChanged={onShareChanged}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
  await screen.rerender(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={studioArtifact}
      share={null}
      relayConnected={true}
      isStudioHtml={true}
      studioDeclaredSlugs={["metrics"]}
      onShareChanged={onShareChanged}
    />,
  );
  await expect.element(freezeSwitch).not.toBeChecked();

  await userEvent.click(screen.getByRole("button", { name: "Create share link" }));
  expect(publishCalls).toHaveLength(2);
  expect(publishCalls[1]?.freezeStudioDatasets).toBeUndefined();
});

it("disables Studio dataset freeze while viewing an older version and resets opt-in if version advances", async () => {
  publishCalls.length = 0;
  currentMockShare = null;
  nextPublishReturnsWarning = false;
  const onShareChanged = vi.fn();
  const studioV1: ProjectArtifactMeta = {
    ...baseArtifact,
    id: "art-studio-versioned",
    slug: "studio-versioned",
    title: "Studio Versioned",
    kind: "html",
    mimeType: "text/html",
    currentVersion: 2,
  };

  await using screen = await render(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={studioV1}
      share={null}
      relayConnected={true}
      isStudioHtml={true}
      studioDeclaredSlugs={[]}
      viewingVersion={1}
      autoOpen={true}
      onShareChanged={onShareChanged}
    />,
  );

  const freezeSwitch = screen.getByRole("switch", { name: /Freeze declared JSON datasets/i });
  await expect.element(freezeSwitch).toBeDisabled();
  await expect
    .element(
      screen.getByText(/Switch to the latest version \(v2\) to freeze declared JSON datasets\./i),
    )
    .toBeVisible();

  // Viewing latest v2 enables opt-in; advancing to v3 resets it so unreviewed datasets are never frozen implicitly.
  await screen.rerender(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={studioV1}
      share={null}
      relayConnected={true}
      isStudioHtml={true}
      studioDeclaredSlugs={["metrics"]}
      viewingVersion={2}
      onShareChanged={onShareChanged}
    />,
  );
  await expect.element(freezeSwitch).toBeEnabled();
  await userEvent.click(freezeSwitch);
  await expect.element(freezeSwitch).toBeChecked();

  await screen.rerender(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={{ ...studioV1, currentVersion: 3 }}
      share={null}
      relayConnected={true}
      isStudioHtml={true}
      studioDeclaredSlugs={["metrics", "payroll"]}
      viewingVersion={3}
      onShareChanged={onShareChanged}
    />,
  );
  await expect.element(freezeSwitch).not.toBeChecked();

  await userEvent.click(screen.getByRole("button", { name: "Create share link" }));
  expect(publishCalls).toHaveLength(1);
  expect(publishCalls[0]?.freezeStudioDatasets).toBeUndefined();
  expect(publishCalls[0]?.expectedArtifactVersion).toBe(3);
});
