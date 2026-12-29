import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  RelayServerSharePublishRequest,
  RelayServerShareUpdateConfigRequest,
  RelayServerShareUpdateSnapshotRequest,
} from "@t3tools/contracts/relay";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectArtifactShareService from "./ProjectArtifactShareService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_PNG_DATA_URI = `data:image/png;base64,${Base64.encode(VALID_PNG_BYTES)}`;

interface RecordedRelayCalls {
  readonly publishes: Array<RelayServerSharePublishRequest>;
  readonly snapshotUpdates: Array<RelayServerShareUpdateSnapshotRequest>;
  readonly configUpdates: Array<RelayServerShareUpdateConfigRequest>;
  readonly rotations: Array<string>;
  readonly revokes: Array<string>;
  revokeErrorStatus: number | null;
}

const makeMockRelayLayer = (recorded: RecordedRelayCalls) => {
  let tokenSeq = 0;
  let snapshotSeq = 0;
  let currentAccessMode: "email_list" | "public" = "email_list";
  let currentDefaultRole: "viewer" | "commenter" | "editor" = "viewer";
  let currentGrants: Array<{
    grantType: "email" | "domain";
    principal: string;
    role: "viewer" | "commenter" | "editor";
  }> = [];
  return Layer.succeed(ProjectArtifactShareService.ArtifactShareRelayTransport, {
    isConnected: () => Effect.succeed(true),
    getEnvironmentId: () => Effect.succeed(EnvironmentId.make("env-test-1")),
    getHostedAppOrigin: () => Effect.succeed("https://app.b3hub.dev"),
    publish: (_envId, payload) =>
      Effect.sync(() => {
        recorded.publishes.push(payload);
        tokenSeq += 1;
        snapshotSeq = 1;
        currentAccessMode = payload.accessMode;
        currentDefaultRole = payload.defaultRole;
        currentGrants = [...payload.grants];
        return {
          shareId: `share-${tokenSeq}`,
          shareToken: `tok-${tokenSeq}`,
          accessMode: payload.accessMode,
          defaultRole: payload.defaultRole,
          grants: [...payload.grants],
          publishedVersion: payload.publishedVersion,
          snapshotSeq,
          contentSha256: "a".repeat(64),
          contentByteSize: payload.content.length,
          createdAt: "2026-12-08T01:00:00.000Z",
          updatedAt: "2026-12-08T01:00:00.000Z",
        };
      }),
    updateSnapshot: (_envId, shareId, payload) =>
      Effect.sync(() => {
        recorded.snapshotUpdates.push(payload);
        snapshotSeq += 1;
        if (payload.accessMode !== undefined) currentAccessMode = payload.accessMode;
        if (payload.defaultRole !== undefined) currentDefaultRole = payload.defaultRole;
        if (payload.grants !== undefined) currentGrants = [...payload.grants];
        return {
          shareId,
          accessMode: currentAccessMode,
          defaultRole: currentDefaultRole,
          grants: [...currentGrants],
          publishedVersion: payload.publishedVersion,
          snapshotSeq,
          contentSha256: "b".repeat(64),
          contentByteSize: payload.content.length,
          updatedAt: "2026-12-08T02:00:00.000Z",
        };
      }),
    updateConfig: (_envId, shareId, payload) =>
      Effect.sync(() => {
        recorded.configUpdates.push(payload);
        currentAccessMode = payload.accessMode;
        currentDefaultRole = payload.defaultRole;
        currentGrants = [...payload.grants];
        return {
          shareId,
          accessMode: payload.accessMode,
          defaultRole: payload.defaultRole,
          grants: [...payload.grants],
          updatedAt: "2026-12-08T02:30:00.000Z",
        };
      }),
    rotateToken: (_envId, shareId) =>
      Effect.sync(() => {
        recorded.rotations.push(shareId);
        tokenSeq += 1;
        return {
          shareId,
          shareToken: `tok-rotated-${tokenSeq}`,
          updatedAt: "2026-12-08T03:00:00.000Z",
        };
      }),
    revoke: (_envId, shareId) =>
      Effect.suspend(() => {
        recorded.revokes.push(shareId);
        if (recorded.revokeErrorStatus !== null) {
          return Effect.fail(
            new ProjectArtifactShareService.ArtifactShareRelayError({
              operation: "revoke",
              status: recorded.revokeErrorStatus,
              message:
                recorded.revokeErrorStatus === 404
                  ? "Not found"
                  : recorded.revokeErrorStatus === 403
                    ? "This share belongs to a different B3 Connect account and must be revoked from that account."
                    : "R2 purge temporarily unavailable",
            }),
          );
        }
        return Effect.succeed({ ok: true });
      }),
    pullComments: () => Effect.succeed({ comments: [], nextAfterSeq: 0, hasMore: false }),
    pushOwnerReply: () =>
      Effect.fail(
        new ProjectArtifactShareService.ArtifactShareRelayError({
          operation: "pushOwnerReply",
          message: "unused in unit test",
        }),
      ),
    pushOwnerResolve: () =>
      Effect.fail(
        new ProjectArtifactShareService.ArtifactShareRelayError({
          operation: "pushOwnerResolve",
          message: "unused in unit test",
        }),
      ),
    pushOwnerModerate: () =>
      Effect.fail(
        new ProjectArtifactShareService.ArtifactShareRelayError({
          operation: "pushOwnerModerate",
          message: "unused in unit test",
        }),
      ),
  });
};

const makeTestLayer = (rootDir: string, recorded: RecordedRelayCalls) => {
  const dbLayer = ProjectHubDb.layerMemory(rootDir);
  const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
  const feedersLayer = ProjectHubEventFeeders.layer.pipe(
    Layer.provideMerge(inboxLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const artifactLayer = ProjectArtifactService.layer.pipe(
    Layer.provideMerge(feedersLayer),
    Layer.provide(NodeCrypto.layer),
  );
  return ProjectArtifactShareService.layer.pipe(
    Layer.provideMerge(artifactLayer),
    Layer.provide(makeMockRelayLayer(recorded)),
    Layer.provide(NodeCrypto.layer),
  );
};

describe("ProjectArtifactShareService", () => {
  it("aligns server RPC scopes with client guarded RPC scopes for all artifact share methods", () => {
    expect(RPC_REQUIRED_SCOPES[WS_METHODS.projectHubArtifactShareGet]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubArtifactShareGet]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(RPC_REQUIRED_SCOPES[WS_METHODS.projectHubArtifactShareList]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubArtifactShareList]).toBe(
      AuthOrchestrationReadScope,
    );
    for (const method of [
      WS_METHODS.projectHubArtifactSharePublish,
      WS_METHODS.projectHubArtifactShareUpdate,
      WS_METHODS.projectHubArtifactShareRotate,
      WS_METHODS.projectHubArtifactShareRevoke,
      WS_METHODS.projectHubArtifactShareSyncComments,
      WS_METHODS.projectHubArtifactShareModerateComment,
    ] as const) {
      expect(RPC_REQUIRED_SCOPES[method]).toBe(AuthOrchestrationOperateScope);
      expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthOrchestrationOperateScope);
    }
  });

  it.effect("scrubs local metadata, gates on secret warnings, updates, rotates, and revokes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-share-svc-" });
      const recorded: RecordedRelayCalls = {
        publishes: [],
        snapshotUpdates: [],
        configUpdates: [],
        rotations: [],
        revokes: [],
        revokeErrorStatus: null,
      };
      const projectId = ProjectId.make("proj-secret-internal-id");

      yield* Effect.gen(function* () {
        const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const shares = yield* ProjectArtifactShareService.ProjectArtifactShareService;

        yield* configSvc.upsert({ projectId, enabled: true, goal: "Test shareable artifacts" });

        // Publish a markdown artifact with a local sourcePath and a secret token.
        const created = yield* artifacts.publish({
          projectId,
          slug: "runbook",
          title: "Deploy Runbook",
          kind: "markdown",
          sourcePath: "/home/ben/private/runbook.md",
          content: "# Runbook\nAWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE\n",
        });

        // Without acknowledgedSnapshotSha256, secret-scan returns warnings + snapshotSha256 and never calls relay.
        const warningResult = yield* shares.publishShare({
          projectId,
          artifactId: created.artifact.id,
          accessMode: "public",
          defaultRole: "viewer",
          grants: [],
          showOwnerName: false,
        });
        expect(warningResult.status).toBe("secret_warning");
        let v1Sha256 = "";
        if (warningResult.status === "secret_warning") {
          expect(warningResult.warnings.length).toBe(1);
          expect(warningResult.warnings[0]?.ruleId).toBe("aws_access_key");
          expect(warningResult.snapshotSha256).toMatch(/^[0-9a-f]{64}$/u);
          v1Sha256 = warningResult.snapshotSha256;
        }
        expect(recorded.publishes.length).toBe(0);

        // Stale or mismatched acknowledgedSnapshotSha256 must be rejected with fresh warnings.
        const staleAckResult = yield* shares.publishShare({
          projectId,
          artifactId: created.artifact.id,
          accessMode: "public",
          defaultRole: "viewer",
          grants: [],
          showOwnerName: false,
          acknowledgedSnapshotSha256: "0".repeat(64),
        });
        expect(staleAckResult.status).toBe("secret_warning");
        expect(recorded.publishes.length).toBe(0);

        // Consumer webmail domain wildcards are rejected before calling relay.
        const webmailErr = yield* shares
          .publishShare({
            projectId,
            artifactId: created.artifact.id,
            accessMode: "email_list",
            defaultRole: "viewer",
            grants: [{ grantType: "domain", principal: "gmail.com", role: "viewer" }],
            showOwnerName: false,
            acknowledgedSnapshotSha256: v1Sha256,
          })
          .pipe(Effect.flip);
        expect(webmailErr._tag).toBe("ProjectHubValidationError");

        // With matching acknowledgedSnapshotSha256, publishes cleanly with scrubbed payload & showOwnerName.
        const published = yield* shares.publishShare({
          projectId,
          artifactId: created.artifact.id,
          accessMode: "email_list",
          defaultRole: "viewer",
          grants: [{ grantType: "email", principal: "Alice@Acme.com", role: "commenter" }],
          showOwnerName: true,
          ownerDisplayName: "Ben",
          acknowledgedSnapshotSha256: v1Sha256,
        });
        expect(published.status).toBe("published");
        if (published.status === "published") {
          expect(published.share.shareUrl).toBe("https://app.b3hub.dev/s/tok-1");
          expect(published.share.publishedVersion).toBe(1);
          expect(published.share.grants).toEqual([
            { grantType: "email", principal: "alice@acme.com", role: "commenter" },
          ]);
        }
        expect(recorded.publishes.length).toBe(1);
        const sentPayload = recorded.publishes[0]!;
        expect("sourcePath" in sentPayload).toBe(false);
        expect("projectId" in sentPayload).toBe(false);
        expect(sentPayload.showOwnerName).toBe(true);
        expect(sentPayload.sourceProjectHash).toMatch(/^[0-9a-f]{64}$/u);
        expect(sentPayload.sourceProjectHash).not.toContain(projectId);

        // Publish v2 with a new secret: acknowledging v1's hash MUST be rejected with v2's new hash!
        yield* artifacts.publish({
          projectId,
          slug: "runbook",
          title: "Deploy Runbook v2 secret",
          kind: "markdown",
          content: "# Runbook v2\nGITHUB_TOKEN=ghp_1234567890abcdefghij1234567890\n",
        });
        const staleUpdateAck = yield* shares.updateShare({
          projectId,
          artifactId: created.artifact.id,
          republishSnapshot: true,
          acknowledgedSnapshotSha256: v1Sha256,
        });
        expect(staleUpdateAck.status).toBe("secret_warning");
        if (staleUpdateAck.status === "secret_warning") {
          expect(staleUpdateAck.snapshotSha256).not.toBe(v1Sha256);
          expect(staleUpdateAck.warnings[0]?.ruleId).toBe("github_token");
        }
        expect(recorded.snapshotUpdates.length).toBe(0);

        // Publish v3 clean and atomically republish snapshot + change policy in ONE relay request!
        yield* artifacts.publish({
          projectId,
          slug: "runbook",
          title: "Deploy Runbook v3",
          kind: "markdown",
          content: "# Runbook v3\nClean content without secrets.\n",
        });
        const updated = yield* shares.updateShare({
          projectId,
          artifactId: created.artifact.id,
          republishSnapshot: true,
          accessMode: "public",
          defaultRole: "commenter",
          grants: [],
          showOwnerName: false,
        });
        expect(updated.status).toBe("updated");
        if (updated.status === "updated") {
          expect(updated.share.publishedVersion).toBe(3);
          expect(updated.share.snapshotSeq).toBe(2);
          expect(updated.share.accessMode).toBe("public");
          expect(updated.share.defaultRole).toBe("commenter");
          expect(updated.share.showOwnerName).toBe(false);
        }
        // Atomic update: exactly 1 updateSnapshot call carrying policy, ZERO split updateConfig calls!
        expect(recorded.snapshotUpdates.length).toBe(1);
        expect(recorded.configUpdates.length).toBe(0);
        expect(recorded.snapshotUpdates[0]?.accessMode).toBe("public");
        expect(recorded.snapshotUpdates[0]?.defaultRole).toBe("commenter");
        expect(recorded.snapshotUpdates[0]?.showOwnerName).toBe(false);

        // Rotate link updates local shareUrl.
        const rotated = yield* shares.rotateShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(rotated.share.shareUrl).toBe("https://app.b3hub.dev/s/tok-rotated-2");

        // List & get share reflect current DB state.
        const listed = yield* shares.listShares({ projectId });
        expect(listed.relayConnected).toBe(true);
        expect(listed.shares.length).toBe(1);
        expect(listed.shares[0]?.shareUrl).toBe("https://app.b3hub.dev/s/tok-rotated-2");

        // 403 owner_mismatch on revoke (relinked account) MUST preserve local binding and return actionable error!
        recorded.revokeErrorStatus = 403;
        const ownerMismatchErr = yield* shares
          .revokeShare({ projectId, artifactId: created.artifact.id })
          .pipe(Effect.flip);
        expect(ownerMismatchErr._tag).toBe("ProjectHubValidationError");
        if (ownerMismatchErr._tag === "ProjectHubValidationError") {
          expect(ownerMismatchErr.reason).toContain("different B3 Connect account");
        }
        const stillBoundAfter403 = yield* shares.getShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(stillBoundAfter403.share).not.toBeNull();
        expect(
          ProjectArtifactShareService.extractRelayErrorMessage(
            { _tag: "RelayShareForbiddenError", code: "share_forbidden", reason: "owner_mismatch" },
            "fallback",
          ),
        ).toEqual({
          status: 403,
          message:
            "This share belongs to a different B3 Connect account and must be revoked from that account.",
        });

        // Retryable 503 R2 purge failure on revoke MUST keep local binding intact!
        recorded.revokeErrorStatus = 503;
        const revokeErr = yield* shares
          .revokeShare({ projectId, artifactId: created.artifact.id })
          .pipe(Effect.flip);
        expect(revokeErr._tag).toBe("ProjectHubStorageError");
        const stillBound = yield* shares.getShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(stillBound.share).not.toBeNull();

        // Once relay revoke succeeds, local binding is removed.
        recorded.revokeErrorStatus = null;
        const revoked = yield* shares.revokeShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(revoked.revoked).toBe(true);
        const afterRevoke = yield* shares.getShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(afterRevoke.share).toBeNull();

        // Genuine 404 on revoke (share truly no longer exists) still cleans up local binding.
        const republished = yield* shares.publishShare({
          projectId,
          artifactId: created.artifact.id,
          accessMode: "public",
          defaultRole: "viewer",
          grants: [],
          showOwnerName: false,
        });
        expect(republished.status).toBe("published");
        recorded.revokeErrorStatus = 404;
        const cleaned404 = yield* shares.revokeShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(cleaned404.revoked).toBe(true);
        const after404 = yield* shares.getShare({
          projectId,
          artifactId: created.artifact.id,
        });
        expect(after404.share).toBeNull();
      }).pipe(Effect.provide(makeTestLayer(rootDir, recorded)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("validates raster image magic bytes and rejects SVG, remote URLs, and file_ref", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-share-img-" });
      const recorded: RecordedRelayCalls = {
        publishes: [],
        snapshotUpdates: [],
        configUpdates: [],
        rotations: [],
        revokes: [],
        revokeErrorStatus: null,
      };
      const projectId = ProjectId.make("proj-img-test");

      yield* Effect.gen(function* () {
        const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const shares = yield* ProjectArtifactShareService.ProjectArtifactShareService;
        yield* configSvc.upsert({ projectId, enabled: true, goal: "Image test" });

        // Reject inline SVG.
        const svg = yield* artifacts.publish({
          projectId,
          slug: "svg-img",
          title: "SVG",
          kind: "image",
          mimeType: "image/svg+xml",
          content: `data:image/svg+xml;base64,${Base64.encode(new TextEncoder().encode("<svg/>"))}`,
        });
        const svgErr = yield* shares
          .publishShare({
            projectId,
            artifactId: svg.artifact.id,
            accessMode: "public",
            defaultRole: "viewer",
            grants: [],
            showOwnerName: false,
          })
          .pipe(Effect.flip);
        expect(svgErr._tag).toBe("ProjectHubValidationError");

        // Reject remote image URL (SSRF prevention).
        const remote = yield* artifacts.publish({
          projectId,
          slug: "remote-img",
          title: "Remote",
          kind: "image",
          mimeType: "image/png",
          content: "https://internal.local/secret.png",
        });
        const remoteErr = yield* shares
          .publishShare({
            projectId,
            artifactId: remote.artifact.id,
            accessMode: "public",
            defaultRole: "viewer",
            grants: [],
            showOwnerName: false,
          })
          .pipe(Effect.flip);
        expect(remoteErr._tag).toBe("ProjectHubValidationError");

        // Reject file_ref artifacts.
        const fileRef = yield* artifacts.publish({
          projectId,
          slug: "local-ref",
          title: "Local File",
          kind: "file_ref",
          content: "/etc/passwd",
        });
        const fileRefErr = yield* shares
          .publishShare({
            projectId,
            artifactId: fileRef.artifact.id,
            accessMode: "public",
            defaultRole: "viewer",
            grants: [],
            showOwnerName: false,
          })
          .pipe(Effect.flip);
        expect(fileRefErr._tag).toBe("ProjectHubValidationError");

        // Accept valid raster PNG.
        const png = yield* artifacts.publish({
          projectId,
          slug: "valid-png",
          title: "Screenshot",
          kind: "image",
          mimeType: "image/png",
          content: VALID_PNG_DATA_URI,
        });
        const ok = yield* shares.publishShare({
          projectId,
          artifactId: png.artifact.id,
          accessMode: "public",
          defaultRole: "viewer",
          grants: [],
          showOwnerName: false,
        });
        expect(ok.status).toBe("published");
        expect(recorded.publishes[0]?.contentEncoding).toBe("base64");
        expect(recorded.publishes[0]?.mimeType).toBe("image/png");
      }).pipe(Effect.provide(makeTestLayer(rootDir, recorded)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "publishes Studio HTML data-free by default and embeds ONLY declared JSON datasets (never Board tasks or project metadata) when freezeStudioDatasets is true",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-share-studio-" });
        const recorded: RecordedRelayCalls = {
          publishes: [],
          snapshotUpdates: [],
          configUpdates: [],
          rotations: [],
          revokes: [],
          revokeErrorStatus: null,
        };
        const projectId = ProjectId.make("proj-studio-secret-id");

        yield* Effect.gen(function* () {
          const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const shares = yield* ProjectArtifactShareService.ProjectArtifactShareService;
          yield* configSvc.upsert({
            projectId,
            enabled: true,
            goal: "TOP_SECRET_PROJECT_GOAL",
          });

          // Publish a declared JSON dataset AND an undeclared sensitive JSON dataset.
          yield* artifacts.publish({
            projectId,
            slug: "metrics",
            title: "Public Metrics",
            kind: "json",
            content: JSON.stringify({ revenue: 42, status: "ok" }),
          });
          yield* artifacts.publish({
            projectId,
            slug: "private-notes",
            title: "Private Notes",
            kind: "json",
            content: JSON.stringify({ secretNote: "UNDECLARED_SHOULD_NOT_LEAK" }),
          });

          const studioHtml = [
            "<!doctype html><html><head>",
            "<!-- t3-studio-sources: metrics -->",
            "</head><body><script>window.__T3_ARTIFACT_STUDIO__.getData();</script></body></html>",
          ].join("");
          const dashboard = yield* artifacts.publish({
            projectId,
            slug: "studio-dash",
            title: "Dashboard",
            kind: "html",
            content: studioHtml,
          });

          // Default publish: data-free (payload = null).
          const defaultPublish = yield* shares.publishShare({
            projectId,
            artifactId: dashboard.artifact.id,
            accessMode: "email_list",
            defaultRole: "viewer",
            grants: [],
            showOwnerName: false,
          });
          expect(defaultPublish.status).toBe("published");
          const defaultContent = recorded.publishes[0]?.content ?? "";
          expect(defaultContent).toContain("var D=null;");
          expect(defaultContent).not.toContain("revenue");
          expect(defaultContent).not.toContain("UNDECLARED_SHOULD_NOT_LEAK");
          expect(defaultContent).not.toContain("TOP_SECRET_PROJECT_GOAL");
          expect(defaultContent).not.toContain("proj-studio-secret-id");

          // Explicit opt-in update with freezeStudioDatasets: true embeds ONLY declared JSON datasets.
          const frozenUpdate = yield* shares.updateShare({
            projectId,
            artifactId: dashboard.artifact.id,
            republishSnapshot: true,
            freezeStudioDatasets: true,
          });
          expect(frozenUpdate.status).toBe("updated");
          const frozenContent = recorded.snapshotUpdates[0]?.content ?? "";
          const payloadMatch = /var D=JSON\.parse\(("(?:[^"\\]|\\.)*")\);/.exec(frozenContent);
          expect(payloadMatch?.[1]).toBeTruthy();
          const parsedFrozen = JSON.parse(JSON.parse(payloadMatch![1]!) as string) as {
            readonly project: {
              readonly projectId: string;
              readonly goal: string;
              readonly coordinatorThreadId: string | null;
            };
            readonly board: {
              readonly tasks: ReadonlyArray<unknown>;
              readonly summary: { readonly total: number };
            };
            readonly datasets: Record<string, unknown>;
          };
          expect(parsedFrozen.datasets).toEqual({ metrics: { revenue: 42, status: "ok" } });
          expect(parsedFrozen.board.tasks).toEqual([]);
          expect(parsedFrozen.board.summary.total).toBe(0);
          expect(parsedFrozen.project.goal).toBe("");
          expect(parsedFrozen.project.projectId).toBe("");
          expect(parsedFrozen.project.coordinatorThreadId).toBeNull();
          expect(frozenContent).not.toContain("UNDECLARED_SHOULD_NOT_LEAK");
          expect(frozenContent).not.toContain("TOP_SECRET_PROJECT_GOAL");
          expect(frozenContent).not.toContain("proj-studio-secret-id");

          // If a declared JSON dataset contains a secret, freezing triggers a secret_warning.
          yield* artifacts.publish({
            projectId,
            slug: "metrics",
            title: "Public Metrics",
            kind: "json",
            content: JSON.stringify({ key: "AKIAIOSFODNN7EXAMPLE" }),
          });
          const secretWarn = yield* shares.updateShare({
            projectId,
            artifactId: dashboard.artifact.id,
            republishSnapshot: true,
            freezeStudioDatasets: true,
          });
          expect(secretWarn.status).toBe("secret_warning");

          // P1 #4: Escaped whitespace (\n, \t) around credentials in JSON values or keys must NOT evade secret scanning.
          yield* artifacts.publish({
            projectId,
            slug: "metrics",
            title: "Public Metrics",
            kind: "json",
            content: JSON.stringify({
              note: "\nsk-ant-api03-1234567890abcdefghij1234567890\t",
            }),
          });
          const newlineValueWarn = yield* shares.updateShare({
            projectId,
            artifactId: dashboard.artifact.id,
            republishSnapshot: true,
            freezeStudioDatasets: true,
          });
          expect(newlineValueWarn.status).toBe("secret_warning");
          if (newlineValueWarn.status === "secret_warning") {
            expect(newlineValueWarn.warnings.some((w) => w.ruleId === "api_secret_key")).toBe(true);
          }

          yield* artifacts.publish({
            projectId,
            slug: "metrics",
            title: "Public Metrics",
            kind: "json",
            content: JSON.stringify({
              "\tghp_1234567890abcdefghij1234567890\n": "ok",
            }),
          });
          const newlineKeyWarn = yield* shares.updateShare({
            projectId,
            artifactId: dashboard.artifact.id,
            republishSnapshot: true,
            freezeStudioDatasets: true,
          });
          expect(newlineKeyWarn.status).toBe("secret_warning");
          if (newlineKeyWarn.status === "secret_warning") {
            expect(newlineKeyWarn.warnings.some((w) => w.ruleId === "github_token")).toBe(true);
            // Acknowledgment remains bound to the final serialized snapshot hash.
            const acked = yield* shares.updateShare({
              projectId,
              artifactId: dashboard.artifact.id,
              republishSnapshot: true,
              freezeStudioDatasets: true,
              acknowledgedSnapshotSha256: newlineKeyWarn.snapshotSha256,
            });
            expect(acked.status).toBe("updated");
          }

          // P1 #5: Malformed declared JSON must NEVER leak raw input fragments via JSON.parse error messages.
          yield* artifacts.publish({
            projectId,
            slug: "metrics",
            title: "Malformed Metrics",
            kind: "json",
            content: '{ "secret": "SUPER_PRIVATE_PARSE_SENTINEL_999" BROKEN',
          });
          const malformedUpdate = yield* shares.updateShare({
            projectId,
            artifactId: dashboard.artifact.id,
            republishSnapshot: true,
            freezeStudioDatasets: true,
          });
          expect(malformedUpdate.status).toBe("updated");
          const malformedContent =
            recorded.snapshotUpdates[recorded.snapshotUpdates.length - 1]?.content ?? "";
          expect(malformedContent).not.toContain("SUPER_PRIVATE_PARSE_SENTINEL_999");
          expect(malformedContent).toContain("Dataset JSON could not be parsed.");

          // P1 #3: expectedArtifactVersion rejects publish/update when artifact advanced to a newer version.
          const v2Dashboard = yield* artifacts.publish({
            projectId,
            slug: "studio-dash",
            title: "Dashboard v2",
            kind: "html",
            content: [
              "<!doctype html><html><head>",
              "<!-- t3-studio-sources: metrics, private-notes -->",
              "</head><body><script>window.__T3_ARTIFACT_STUDIO__.getData();</script></body></html>",
            ].join(""),
          });
          expect(v2Dashboard.version.version).toBe(2);
          const snapshotCountBeforeMismatch = recorded.snapshotUpdates.length;
          const updateMismatchErr = yield* shares
            .updateShare({
              projectId,
              artifactId: dashboard.artifact.id,
              republishSnapshot: true,
              freezeStudioDatasets: true,
              expectedArtifactVersion: 1,
            })
            .pipe(Effect.flip);
          expect(updateMismatchErr._tag).toBe("ProjectHubValidationError");
          expect(recorded.snapshotUpdates.length).toBe(snapshotCountBeforeMismatch);

          const publishMismatchErr = yield* shares
            .publishShare({
              projectId,
              artifactId: dashboard.artifact.id,
              accessMode: "email_list",
              defaultRole: "viewer",
              grants: [],
              showOwnerName: false,
              freezeStudioDatasets: true,
              expectedArtifactVersion: 1,
            })
            .pipe(Effect.flip);
          expect(publishMismatchErr._tag).toBe("ProjectHubValidationError");
        }).pipe(Effect.provide(makeTestLayer(rootDir, recorded)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("blocks share write mutations when running on a copied state database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-share-copied-" });
      const recorded: RecordedRelayCalls = {
        publishes: [],
        snapshotUpdates: [],
        configUpdates: [],
        rotations: [],
        revokes: [],
        revokeErrorStatus: null,
      };
      const projectId = ProjectId.make("proj-copied-share");
      const copiedLayer = makeTestLayer(rootDir, recorded).pipe(
        Layer.provide(StateOwnership.layerCopiedFrom(EnvironmentId.make("env-original"))),
      );

      yield* Effect.gen(function* () {
        const configSvc = yield* ProjectHubConfigService.ProjectHubConfigService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const shares = yield* ProjectArtifactShareService.ProjectArtifactShareService;
        yield* configSvc.upsert({ projectId, enabled: true, goal: "Copied DB" });
        const doc = yield* artifacts.publish({
          projectId,
          slug: "spec",
          title: "Spec",
          kind: "markdown",
          content: "# Spec",
        });

        // Reads still work.
        const status = yield* shares.getShare({ projectId, artifactId: doc.artifact.id });
        expect(status.share).toBeNull();

        // Publish is rejected without calling relay.
        const pubErr = yield* shares
          .publishShare({
            projectId,
            artifactId: doc.artifact.id,
            accessMode: "email_list",
            defaultRole: "viewer",
            grants: [],
            showOwnerName: false,
          })
          .pipe(Effect.flip);
        expect(pubErr._tag).toBe("ProjectHubValidationError");
        expect(pubErr.message).toMatch(/copied state/i);
        expect(recorded.publishes).toHaveLength(0);
      }).pipe(Effect.provide(copiedLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
