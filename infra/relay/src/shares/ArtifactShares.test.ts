import * as IdentityProvider from "../auth/IdentityProvider.ts";
import {
  MAX_ARTIFACT_SHARE_COMMENTS_PER_SHARE,
  MAX_ARTIFACT_SHARE_R2_BYTES_PER_USER,
  MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES,
  MAX_ARTIFACT_SHARES_PER_USER,
} from "@t3tools/contracts/artifactShares";
import {
  RelayApi,
  RelayEnvironmentAuth,
  RelayEnvironmentPrincipal,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as Base64 from "effect/encoding/Base64";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayConfiguration from "../Config.ts";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as RelayShareIdentityAuth from "../auth/ShareIdentityAuth.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import {
  MAX_SHARE_COMMENT_HTTP_BODY_BYTES,
  MAX_SHARE_CONFIG_HTTP_BODY_BYTES,
  MAX_SHARE_REPORT_HTTP_BODY_BYTES,
  MAX_SHARE_SNAPSHOT_HTTP_BODY_BYTES,
  RELAY_HTTP_ROUTER_CONFIG,
  isRelaySharePath,
  layerArtifactSharesApi,
  layerServerApi,
  redactRelayShareUrl,
} from "../http/Api.ts";
import * as RelayRateLimiter from "../http/RelayRateLimiter.ts";
import {
  relayArtifactShareComments,
  relayArtifactShares,
  relayEnvironmentLinks,
} from "../persistence/schema.ts";
import * as ArtifactShareSyncNotifier from "./ArtifactShareSyncNotifier.ts";
import * as ArtifactShares from "./ArtifactShares.ts";
import * as SharedArtifactObjects from "./SharedArtifactObjects.ts";

// Minimal valid 1x1 PNG header + bytes.
const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

class MockRateLimitBindingError extends Schema.TaggedError<MockRateLimitBindingError>()(
  "MockRateLimitBindingError",
  { reason: Schema.String },
) {}

function wrapDrizzleBuilderAsEffect(target: unknown): unknown {
  if (target === null || typeof target !== "object") return target;
  const isThenable = typeof (target as { then?: unknown }).then === "function";
  if (isThenable) {
    const effect = Effect.suspend(() => Effect.promise(() => target as Promise<unknown>));
    return new Proxy(effect, {
      get(effTarget, prop) {
        if (prop in effTarget) {
          const val = Reflect.get(effTarget, prop, effTarget);
          return typeof val === "function" ? val.bind(effTarget) : val;
        }
        const builderVal = Reflect.get(target as object, prop);
        if (typeof builderVal === "function") {
          return (...args: Array<unknown>) =>
            wrapDrizzleBuilderAsEffect(
              (builderVal as (...inner: Array<unknown>) => unknown).apply(target, args),
            );
        }
        return builderVal;
      },
    });
  }
  return new Proxy(target as object, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: Array<unknown>) =>
        wrapDrizzleBuilderAsEffect(
          (value as (...inner: Array<unknown>) => unknown).apply(obj, args),
        );
    },
  });
}

const makePgliteTestDb = Effect.gen(function* () {
  const pg = yield* Effect.acquireRelease(
    Effect.promise(() => PGlite.create()),
    (client) => Effect.promise(() => client.close()),
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const migrationsDir = yield* path.fromFileUrl(
    new URL("../../migrations/postgres/", import.meta.url),
  );
  for (const name of (yield* fs.readDirectory(migrationsDir)).toSorted()) {
    const migration = yield* fs.readFileString(`${migrationsDir}${name}/migration.sql`);
    yield* Effect.promise(() => pg.exec(migration));
  }
  const pgDrizzle = drizzle({ client: pg });
  const effectDb = wrapDrizzleBuilderAsEffect(pgDrizzle) as RelayDb.RelayDb["Service"];
  // PGlite is single-connection; serialize transactions with a real BEGIN/COMMIT/ROLLBACK queue so
  // advisory locks (`pg_advisory_xact_lock`) and rollbacks behave like production Postgres.
  let txChain: Promise<void> = Promise.resolve();
  const dbLayer = Layer.mergeAll(
    Layer.succeed(RelayDb.RelayDb, effectDb),
    Layer.succeed(RelayDb.RelayTransactions, {
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.acquireUseRelease(
            Effect.promise(() => {
              let unlock!: () => void;
              const gate = new Promise<void>((resolve) => {
                unlock = resolve;
              });
              const prev = txChain;
              txChain = prev.then(() => gate);
              return prev.then(() => unlock);
            }),
            () =>
              Effect.gen(function* () {
                yield* Effect.promise(() => pg.exec("BEGIN"));
                const exit = yield* Effect.exit(restore(effect));
                if (exit._tag === "Success") {
                  yield* Effect.promise(() => pg.exec("COMMIT"));
                  return exit.value;
                }
                yield* Effect.promise(() => pg.exec("ROLLBACK"));
                return yield* Effect.failCause(exit.cause);
              }),
            (release) => Effect.sync(() => release()),
          ),
        ),
    }),
  );
  return { pg, pgDrizzle, dbLayer };
});

describe("ArtifactShares service & URL redaction", () => {
  it("redacts share tokens in Axiom trace paths including duplicate slashes", () => {
    expect(isRelaySharePath("/v1/shares/secret-token-123")).toBe(true);
    expect(isRelaySharePath("//v1//shares/tok_secret/content")).toBe(true);
    expect(redactRelayShareUrl("/v1/shares/secret-token-123")).toBe("/v1/shares/<redacted>");
    expect(redactRelayShareUrl("/v1/shares/secret-token-123/blob?foo=bar")).toBe(
      "/v1/shares/<redacted>/blob",
    );
    expect(redactRelayShareUrl("/v1/shares/secret-token-123/report")).toBe(
      "/v1/shares/<redacted>/report",
    );
    expect(redactRelayShareUrl("//v1//shares/tok_secret/content")).toBe(
      "/v1/shares/<redacted>/content",
    );
    expect(redactRelayShareUrl("https://relay.b3hub.dev//v1//shares//tok_secret/blob?a=1")).toBe(
      "https://relay.b3hub.dev/v1/shares/<redacted>/blob",
    );
    expect(isRelaySharePath("/v1/environments")).toBe(false);
  });

  it.effect(
    "publishes, enforces email_list/domain/public access, rotates, updates, reports, and revokes",
    () =>
      Effect.gen(function* () {
        const { pgDrizzle, dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const identities = new Map<string, RelayShareIdentityAuth.ShareIdentityResult>([
          [
            "user_owner",
            {
              status: "active",
              userId: "user_owner",
              displayName: "Ben",
              verifiedEmails: new Set(["ben@b3hub.dev"]),
              verifiedDomains: new Set(["b3hub.dev"]),
            },
          ],
          [
            "user_invited_email",
            {
              status: "active",
              userId: "user_invited_email",
              displayName: "Alice",
              verifiedEmails: new Set(["alice@gmail.com"]),
              verifiedDomains: new Set(["gmail.com"]),
            },
          ],
          [
            "user_domain_member",
            {
              status: "active",
              userId: "user_domain_member",
              displayName: "Corp Reviewer",
              verifiedEmails: new Set(["rev@acme.com"]),
              verifiedDomains: new Set(["acme.com"]),
            },
          ],
          [
            "user_stranger",
            {
              status: "active",
              userId: "user_stranger",
              displayName: "Stranger",
              verifiedEmails: new Set(["stranger@other.io"]),
              verifiedDomains: new Set(["other.io"]),
            },
          ],
          ["user_outage", { status: "unavailable" }],
        ]);

        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: (userId) =>
            Effect.succeed(identities.get(userId) ?? { status: "blocked" as const }),
        });

        const caller = {
          environmentId: "env-1",
          environmentPublicKey: "pub-key-1",
        };
        yield* Effect.promise(() =>
          pgDrizzle.insert(relayEnvironmentLinks).values({
            userId: "user_owner",
            environmentId: caller.environmentId,
            environmentPublicKey: caller.environmentPublicKey,
            endpointHttpBaseUrl: "https://env.test",
            endpointWsBaseUrl: "wss://env.test",
            endpointProviderKind: "cloudflare_tunnel",
            createdAt: "2026-12-08T00:00:00.000Z",
            updatedAt: "2026-12-08T00:00:00.000Z",
          }),
        );

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;
          const ownerUserId = yield* shares.resolveOwnerUserId(caller);
          expect(ownerUserId).toBe("user_owner");

          // Consumer webmail domain wildcard must be rejected.
          const webmailErr = yield* shares
            .publish({
              caller,
              ownerUserId,
              payload: {
                sourceProjectHash: "a".repeat(64),
                sourceArtifactId: "art-1",
                slug: "design-spec",
                title: "Design Spec",
                kind: "markdown",
                mimeType: "text/markdown",
                summary: "Summary",
                tags: ["design"],
                ownerDisplayName: "Ben",
                accessMode: "email_list",
                defaultRole: "viewer",
                grants: [{ grantType: "domain", principal: "gmail.com", role: "viewer" }],
                publishedVersion: 1,
                content: "# Hello",
                contentEncoding: "utf8",
              },
            })
            .pipe(Effect.flip);
          expect(webmailErr._tag).toBe("ArtifactShareValidationError");

          // Publish an email_list share with an exact gmail grant and a corporate @acme.com grant.
          const published = yield* shares.publish({
            caller,
            ownerUserId,
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-1",
              slug: "design-spec",
              title: "Design Spec",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "Summary",
              tags: ["design"],
              ownerDisplayName: "Ben",
              accessMode: "email_list",
              defaultRole: "viewer",
              grants: [
                { grantType: "email", principal: "Alice@gmail.com", role: "commenter" },
                { grantType: "domain", principal: "acme.com", role: "viewer" },
              ],
              publishedVersion: 1,
              content: "# Hello v1",
              contentEncoding: "utf8",
            },
          });
          expect(published.snapshotSeq).toBe(1);
          expect(memoryR2.store.size).toBe(1);
          const storedKey = [...memoryR2.store.keys()][0] ?? "";
          expect(storedKey).toMatch(
            new RegExp(`^shares/${ownerUserId}/${published.shareId}/1-.+\\.bin$`),
          );

          // Anonymous visitor on email_list → 401 sign_in_required.
          const anonErr = yield* shares
            .getForViewer({ token: published.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(anonErr._tag).toBe("ArtifactShareSignInRequiredError");

          // Signed-in stranger → 403 access_denied.
          const deniedErr = yield* shares
            .getForViewer({ token: published.shareToken, viewerUserId: "user_stranger" })
            .pipe(Effect.flip);
          expect(deniedErr._tag).toBe("ArtifactShareAccessDeniedError");

          // Clerk outage → 503 identity_unavailable.
          const outageErr = yield* shares
            .getForViewer({ token: published.shareToken, viewerUserId: "user_outage" })
            .pipe(Effect.flip);
          expect(outageErr._tag).toBe("ArtifactShareIdentityUnavailableError");

          // Owner sees effectiveRole: "owner".
          const ownerView = yield* shares.getForViewer({
            token: published.shareToken,
            viewerUserId: "user_owner",
          });
          expect(ownerView.effectiveRole).toBe("owner");
          expect(ownerView.content).toBe("# Hello v1");

          // Exact email grant gets commenter role.
          const emailView = yield* shares.getForViewer({
            token: published.shareToken,
            viewerUserId: "user_invited_email",
          });
          expect(emailView.effectiveRole).toBe("commenter");

          // Corporate domain grant gets viewer role.
          const domainView = yield* shares.getForViewer({
            token: published.shareToken,
            viewerUserId: "user_domain_member",
          });
          expect(domainView.effectiveRole).toBe("viewer");

          // Update snapshot replaces R2 object and removes old snapshot object.
          const updatedSnap = yield* shares.updateSnapshot({
            caller,
            ownerUserId,
            shareId: published.shareId,
            payload: {
              slug: "design-spec",
              title: "Design Spec v2",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "Updated",
              tags: ["design"],
              publishedVersion: 2,
              content: "# Hello v2",
              contentEncoding: "utf8",
            },
          });
          expect(updatedSnap.snapshotSeq).toBe(2);
          expect(memoryR2.store.size).toBe(1);

          // Update config to public viewer and verify anonymous read succeeds.
          yield* shares.updateConfig({
            caller,
            ownerUserId,
            shareId: published.shareId,
            payload: {
              accessMode: "public",
              defaultRole: "viewer",
              grants: [],
              ownerDisplayName: null,
            },
          });
          const publicView = yield* shares.getForViewer({
            token: published.shareToken,
            viewerUserId: null,
          });
          expect(publicView.effectiveRole).toBe("viewer");
          expect(publicView.content).toBe("# Hello v2");
          expect(publicView.ownerDisplayName).toBeNull();

          // Rotate token invalidates old token immediately.
          const rotated = yield* shares.rotateToken({
            caller,
            ownerUserId,
            shareId: published.shareId,
          });
          expect(rotated.shareToken).not.toBe(published.shareToken);
          const oldTokenErr = yield* shares
            .getForViewer({ token: published.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(oldTokenErr._tag).toBe("ArtifactShareNotFoundError");

          // Report abuse succeeds on the active token.
          const report = yield* shares.reportAbuse({
            token: rotated.shareToken,
            reporterUserId: null,
            reporterIp: "203.0.113.1",
            reason: "spam",
            details: "Suspicious link",
          });
          expect(report.reportId.length).toBeGreaterThan(0);

          // Raster image share accepts valid PNG and rejects spoofed/SVG image payloads.
          const svgErr = yield* shares
            .publish({
              caller,
              ownerUserId,
              payload: {
                sourceProjectHash: "a".repeat(64),
                sourceArtifactId: "art-img",
                slug: "bad-svg",
                title: "Bad SVG",
                kind: "image",
                mimeType: "image/svg+xml",
                summary: "",
                tags: [],
                ownerDisplayName: null,
                accessMode: "public",
                defaultRole: "viewer",
                grants: [],
                publishedVersion: 1,
                content: Base64.encode(new TextEncoder().encode("<svg></svg>")),
                contentEncoding: "base64",
              },
            })
            .pipe(Effect.flip);
          expect(svgErr._tag).toBe("ArtifactShareValidationError");

          const spoofedPngErr = yield* shares
            .publish({
              caller,
              ownerUserId,
              payload: {
                sourceProjectHash: "a".repeat(64),
                sourceArtifactId: "art-img",
                slug: "spoofed",
                title: "Spoofed",
                kind: "image",
                mimeType: "image/png",
                summary: "",
                tags: [],
                ownerDisplayName: null,
                accessMode: "public",
                defaultRole: "viewer",
                grants: [],
                publishedVersion: 1,
                content: Base64.encode(new TextEncoder().encode("<html>xss</html>")),
                contentEncoding: "base64",
              },
            })
            .pipe(Effect.flip);
          expect(spoofedPngErr._tag).toBe("ArtifactShareValidationError");

          const validImg = yield* shares.publish({
            caller,
            ownerUserId,
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-img",
              slug: "shot",
              title: "Shot",
              kind: "image",
              mimeType: "image/png",
              summary: "",
              tags: [],
              ownerDisplayName: null,
              accessMode: "public",
              defaultRole: "viewer",
              grants: [],
              publishedVersion: 1,
              content: Base64.encode(VALID_PNG_BYTES),
              contentEncoding: "base64",
            },
          });
          const imgMeta = yield* shares.getForViewer({
            token: validImg.shareToken,
            viewerUserId: null,
          });
          expect(imgMeta.hasBlob).toBe(true);
          expect(imgMeta.content).toBeNull();
          const imgBlob = yield* shares.getBlobForViewer({
            token: validImg.shareToken,
            viewerUserId: null,
          });
          expect(imgBlob.mimeType).toBe("image/png");
          expect(imgBlob.bytes).toEqual(VALID_PNG_BYTES);

          // Revoke markdown share → immediate 404 & R2 blob purged.
          yield* shares.revoke({ caller, ownerUserId, shareId: published.shareId });
          const revokedErr = yield* shares
            .getForViewer({ token: rotated.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(revokedErr._tag).toBe("ArtifactShareNotFoundError");
          expect(memoryR2.store.size).toBe(1);
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "commits public -> email_list snapshot+policy updates atomically and resolves showOwnerName via Clerk",
    () =>
      Effect.gen(function* () {
        const { pgDrizzle, dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const identities = new Map<string, RelayShareIdentityAuth.ShareIdentityResult>([
          [
            "user_owner",
            {
              status: "active",
              userId: "user_owner",
              displayName: "Ben Glickenhaus",
              verifiedEmails: new Set(["ben@b3hub.dev"]),
              verifiedDomains: new Set(["b3hub.dev"]),
            },
          ],
          [
            "user_email_only",
            {
              status: "active",
              userId: "user_email_only",
              displayName: "private@example.com",
              verifiedEmails: new Set(["private@example.com"]),
              verifiedDomains: new Set(["example.com"]),
            },
          ],
          [
            "user_alice",
            {
              status: "active",
              userId: "user_alice",
              displayName: "Alice",
              verifiedEmails: new Set(["alice@acme.com"]),
              verifiedDomains: new Set(["acme.com"]),
            },
          ],
        ]);
        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: (userId) =>
            Effect.succeed(identities.get(userId) ?? { status: "blocked" as const }),
        });
        const caller = { environmentId: "env-atomic", environmentPublicKey: "pk-atomic" };
        yield* Effect.promise(() =>
          pgDrizzle.insert(relayEnvironmentLinks).values({
            userId: "user_owner",
            environmentId: caller.environmentId,
            environmentPublicKey: caller.environmentPublicKey,
            endpointHttpBaseUrl: "https://env.test",
            endpointWsBaseUrl: "wss://env.test",
            endpointProviderKind: "cloudflare_tunnel",
            createdAt: "2026-12-08T00:00:00.000Z",
            updatedAt: "2026-12-08T00:00:00.000Z",
          }),
        );

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;

          // Publish initially as public with showOwnerName: true and null explicit name -> resolves Clerk displayName.
          const pub = yield* shares.publish({
            caller,
            ownerUserId: "user_owner",
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-atomic",
              slug: "roadmap",
              title: "Roadmap v1",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "Public v1",
              tags: [],
              showOwnerName: true,
              ownerDisplayName: null,
              accessMode: "public",
              defaultRole: "viewer",
              grants: [],
              publishedVersion: 1,
              content: "Public v1 content",
              contentEncoding: "utf8",
            },
          });
          const v1Public = yield* shares.getForViewer({
            token: pub.shareToken,
            viewerUserId: null,
          });
          expect(v1Public.content).toBe("Public v1 content");
          expect(v1Public.ownerDisplayName).toBe("Ben Glickenhaus");

          // Atomic update: upload sensitive v2 AND tighten public -> email_list + clear showOwnerName in ONE tx!
          const updated = yield* shares.updateSnapshot({
            caller,
            ownerUserId: "user_owner",
            shareId: pub.shareId,
            payload: {
              slug: "roadmap",
              title: "Roadmap v2 (Restricted)",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "Internal v2",
              tags: [],
              publishedVersion: 2,
              content: "Confidential v2 content",
              contentEncoding: "utf8",
              accessMode: "email_list",
              defaultRole: "viewer",
              grants: [{ grantType: "email", principal: "alice@acme.com", role: "commenter" }],
              showOwnerName: false,
              ownerDisplayName: null,
            },
          });
          expect(updated.accessMode).toBe("email_list");
          expect(updated.grants).toEqual([
            { grantType: "email", principal: "alice@acme.com", role: "commenter" },
          ]);

          // Anonymous visitor immediately gets 401 — never sees v2 publicly!
          const anonErr = yield* shares
            .getForViewer({ token: pub.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(anonErr._tag).toBe("ArtifactShareSignInRequiredError");

          // Invited Alice sees v2 with ownerDisplayName cleared to null.
          const aliceView = yield* shares.getForViewer({
            token: pub.shareToken,
            viewerUserId: "user_alice",
          });
          expect(aliceView.content).toBe("Confidential v2 content");
          expect(aliceView.effectiveRole).toBe("commenter");
          expect(aliceView.ownerDisplayName).toBeNull();

          // Defense-in-depth: an email-shaped displayName is never exposed when showOwnerName: true.
          const emailOnlyPub = yield* shares.publish({
            caller,
            ownerUserId: "user_email_only",
            payload: {
              sourceProjectHash: "b".repeat(64),
              sourceArtifactId: "art-email-owner",
              slug: "note",
              title: "Note",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "",
              tags: [],
              showOwnerName: true,
              ownerDisplayName: null,
              accessMode: "public",
              defaultRole: "viewer",
              grants: [],
              publishedVersion: 1,
              content: "Hello",
              contentEncoding: "utf8",
            },
          });
          const emailOnlyView = yield* shares.getForViewer({
            token: emailOnlyPub.shareToken,
            viewerUserId: null,
          });
          expect(emailOnlyView.ownerDisplayName).toBeNull();
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes concurrent quota admission, rolls back R2 objects on rejection, and supports fail-closed retryable R2 revoke purge",
    () =>
      Effect.gen(function* () {
        const { pgDrizzle, dbLayer } = yield* makePgliteTestDb;
        const backing = new Map<string, Uint8Array>();
        let failDeletePrefix = false;
        const r2Layer = Layer.succeed(SharedArtifactObjects.SharedArtifactObjects, {
          put: (key, bytes) =>
            Effect.sync(() => {
              backing.set(key, new Uint8Array(bytes));
            }),
          get: (key) =>
            Effect.sync(() => {
              const value = backing.get(key);
              return value ? new Uint8Array(value) : null;
            }),
          delete: (keys) =>
            Effect.sync(() => {
              for (const key of keys) backing.delete(key);
            }),
          deletePrefix: (prefix) =>
            Effect.suspend(() => {
              if (failDeletePrefix) {
                return Effect.fail(
                  new SharedArtifactObjects.SharedArtifactObjectError({
                    operation: "delete",
                    key: prefix,
                    cause: new Error("R2 temporary outage"),
                  }),
                );
              }
              for (const key of backing.keys()) {
                if (key.startsWith(prefix)) backing.delete(key);
              }
              return Effect.void;
            }),
        });
        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: () => Effect.succeed({ status: "blocked" as const }),
        });
        const caller = { environmentId: "env-quota", environmentPublicKey: "pk-quota" };

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(r2Layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;

          // Seed 49 existing active shares (leaving room for only 1 more under MAX_ARTIFACT_SHARES_PER_USER=50).
          const seededRows = Array.from({ length: MAX_ARTIFACT_SHARES_PER_USER - 1 }, (_, idx) => ({
            shareId: `seed-share-${idx}`,
            shareTokenHash: `hash-${String(idx).padStart(4, "0")}`.padEnd(64, "a"),
            ownerUserId: "user_quota",
            environmentId: caller.environmentId,
            environmentPublicKey: caller.environmentPublicKey,
            sourceProjectHash: "a".repeat(64),
            sourceArtifactId: `seed-art-${idx}`,
            slug: `slug-${idx}`,
            title: `Seed ${idx}`,
            kind: "markdown" as const,
            mimeType: "text/markdown",
            summary: "",
            tagsJson: [],
            ownerDisplayName: null,
            accessMode: "public" as const,
            defaultRole: "viewer" as const,
            publishedVersion: 1,
            snapshotSeq: 1,
            contentSha256: "a".repeat(64),
            contentByteSize: 10,
            r2ObjectKey: `shares/seed-share-${idx}/obj`,
            commentsSyncCursor: 0,
            revokedAt: null,
            takedownAt: null,
            takedownReason: null,
            createdAt: "2026-12-08T00:00:00.000Z",
            updatedAt: "2026-12-08T00:00:00.000Z",
          }));
          yield* Effect.promise(() => pgDrizzle.insert(relayArtifactShares).values(seededRows));

          // Fire 3 concurrent publishes for distinct artifacts; only 1 may succeed and rejected ones must delete their R2 uploads!
          const publishOne = (idx: number) =>
            shares
              .publish({
                caller,
                ownerUserId: "user_quota",
                payload: {
                  sourceProjectHash: "a".repeat(64),
                  sourceArtifactId: `race-art-${idx}`,
                  slug: `race-${idx}`,
                  title: `Race ${idx}`,
                  kind: "markdown",
                  mimeType: "text/markdown",
                  summary: "",
                  tags: [],
                  ownerDisplayName: null,
                  accessMode: "public",
                  defaultRole: "viewer",
                  grants: [],
                  publishedVersion: 1,
                  content: `Race body ${idx}`,
                  contentEncoding: "utf8",
                },
              })
              .pipe(Effect.result);

          const raceResults = yield* Effect.all([publishOne(1), publishOne(2), publishOne(3)], {
            concurrency: "unbounded",
          });
          const successes = raceResults.filter((r) => r._tag === "Success");
          const failures = raceResults.filter((r) => r._tag === "Failure");
          expect(successes).toHaveLength(1);
          expect(failures).toHaveLength(2);
          for (const fail of failures) {
            expect(fail.failure._tag).toBe("ArtifactShareQuotaExceededError");
          }
          // Exactly 1 R2 object remains — both rejected publishes rolled back their R2 uploads!
          expect(backing.size).toBe(1);

          const winner = successes[0]!.success;

          // Fail-closed retryable R2 purge on revoke:
          // 1. Force R2 deletePrefix to fail -> revoke returns ArtifactSharePurgeUnavailableError,
          //    viewers IMMEDIATELY get 404, and concurrent updateSnapshot aborts & cleans up its R2 upload.
          failDeletePrefix = true;
          const purgeErr = yield* shares
            .revoke({ caller, ownerUserId: "user_quota", shareId: winner.shareId })
            .pipe(Effect.flip);
          expect(purgeErr._tag).toBe("ArtifactSharePurgeUnavailableError");

          // Viewer immediately gets 404 even though R2 purge failed.
          const viewerAfterFailedPurge = yield* shares
            .getForViewer({ token: winner.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(viewerAfterFailedPurge._tag).toBe("ArtifactShareNotFoundError");

          // In-flight updateSnapshot on the revoked share MUST abort and delete its newly uploaded R2 object!
          const r2CountBeforeUpdate = backing.size;
          const updateRevokedErr = yield* shares
            .updateSnapshot({
              caller,
              ownerUserId: "user_quota",
              shareId: winner.shareId,
              payload: {
                slug: "race-1",
                title: "Late write",
                kind: "markdown",
                mimeType: "text/markdown",
                summary: "",
                tags: [],
                publishedVersion: 2,
                content: "Should not survive",
                contentEncoding: "utf8",
              },
            })
            .pipe(Effect.flip);
          expect(updateRevokedErr._tag).toBe("ArtifactShareNotFoundError");
          expect(backing.size).toBe(r2CountBeforeUpdate);

          // Unpurged revoked share bytes STILL count toward the 100 MB storage quota until R2 purge succeeds!
          yield* Effect.promise(() =>
            pgDrizzle.insert(relayArtifactShares).values({
              shareId: "unpurged-heavy",
              shareTokenHash: "heavy".padEnd(64, "1"),
              ownerUserId: "user_storage",
              environmentId: caller.environmentId,
              environmentPublicKey: caller.environmentPublicKey,
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-heavy",
              slug: "heavy",
              title: "Heavy",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "",
              tagsJson: [],
              ownerDisplayName: null,
              accessMode: "public",
              defaultRole: "viewer",
              publishedVersion: 1,
              snapshotSeq: 1,
              contentSha256: "a".repeat(64),
              contentByteSize: MAX_ARTIFACT_SHARE_R2_BYTES_PER_USER - 5,
              r2ObjectKey: "shares/unpurged-heavy/u-1-aaa",
              commentsSyncCursor: 0,
              revokedAt: "2026-12-08T01:00:00.000Z",
              takedownAt: null,
              takedownReason: null,
              createdAt: "2026-12-08T00:00:00.000Z",
              updatedAt: "2026-12-08T01:00:00.000Z",
            }),
          );
          const blockedByUnpurged = yield* shares
            .publish({
              caller,
              ownerUserId: "user_storage",
              payload: {
                sourceProjectHash: "a".repeat(64),
                sourceArtifactId: "art-new-small",
                slug: "small",
                title: "Small",
                kind: "markdown",
                mimeType: "text/markdown",
                summary: "",
                tags: [],
                ownerDisplayName: null,
                accessMode: "public",
                defaultRole: "viewer",
                grants: [],
                publishedVersion: 1,
                content: "1234567890",
                contentEncoding: "utf8",
              },
            })
            .pipe(Effect.flip);
          expect(blockedByUnpurged._tag).toBe("ArtifactShareQuotaExceededError");

          // 2. Once R2 recovers, retrying revoke on already-revoked rows purges R2 and frees quota!
          failDeletePrefix = false;
          yield* shares.revoke({ caller, ownerUserId: "user_quota", shareId: winner.shareId });
          expect(backing.size).toBe(0);

          yield* shares.revoke({ caller, ownerUserId: "user_storage", shareId: "unpurged-heavy" });
          const nowAllowed = yield* shares.publish({
            caller,
            ownerUserId: "user_storage",
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-new-small",
              slug: "small",
              title: "Small",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "",
              tags: [],
              ownerDisplayName: null,
              accessMode: "public",
              defaultRole: "viewer",
              grants: [],
              publishedVersion: 1,
              content: "1234567890",
              contentEncoding: "utf8",
            },
          });
          expect(nowAllowed.snapshotSeq).toBe(1);
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed with HTTP 503 when share rate limiters error and enforces report rate limit & 16 KiB body cap before JSON parsing",
    () =>
      Effect.gen(function* () {
        let reportServiceCalls = 0;
        const mockShares = Layer.mock(ArtifactShares.ArtifactShares, {
          getForViewer: () =>
            Effect.succeed({
              shareId: "s-1",
              slug: "spec",
              title: "Spec",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "",
              tags: [],
              ownerDisplayName: null,
              accessMode: "public",
              effectiveRole: "viewer",
              publishedVersion: 1,
              snapshotSeq: 1,
              contentByteSize: 5,
              content: "hello",
              hasBlob: false,
              createdAt: "2026-12-08T00:00:00.000Z",
              updatedAt: "2026-12-08T00:00:00.000Z",
            }),
          getBlobForViewer: () =>
            Effect.succeed({ shareId: "s-1", mimeType: "image/png", bytes: VALID_PNG_BYTES }),
          reportAbuse: () =>
            Effect.sync(() => {
              reportServiceCalls += 1;
              return { reportId: "rep-1" };
            }),
        });
        const mockConfig = Layer.succeed(RelayConfiguration.RelayConfiguration, {
          relayIssuer: "https://relay.test",
          clerkJwtAudience: "t3code-relay",
        } as unknown as RelayConfiguration.RelayConfiguration["Service"]);
        const mockHttpPlatform = Layer.succeed(HttpPlatform.HttpPlatform, {
          platform: "node",
          compression: {
            algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
            compressResponse: (response) => Effect.succeed(response),
          },
          fileResponse: () => Effect.die("unused"),
          fileWebResponse: () => Effect.die("unused"),
        });

        const buildHandler = (limiterLayer: Layer.Layer<RelayRateLimiter.RelayRateLimiter>) =>
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.artifactShares)).pipe(
            Layer.provide(
              layerArtifactSharesApi.pipe(
                Layer.provide(
                  Layer.mock(IdentityProvider.IdentityProvider, {
                    verifySessionToken: () => Effect.die("unused"),
                    verifyOAuthToken: () => Effect.die("unused"),
                    getUserEmails: () => Effect.die("unused"),
                  }),
                ),
                Layer.provide(Layer.mergeAll(mockConfig, mockShares, limiterLayer)),
              ),
            ),
            Layer.provide([Etag.layerWeak, mockHttpPlatform]),
            HttpRouter.toHttpEffect,
            Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
          );

        // 1. Failing share rate limiter binding MUST fail closed with 503 on GET, blob, and report.
        const failingLimiterLayer = Layer.succeed(RelayRateLimiter.RelayRateLimiter, {
          allowAuth: () => Effect.succeed(true),
          allowLink: () => Effect.succeed(true),
          allowConnect: () => Effect.succeed(true),
          allowShareView: RelayRateLimiter.makeFailClosedRateLimitCheck(
            "share_view",
            () =>
              Effect.fail(new MockRateLimitBindingError({ reason: "CF rate limit binding error" })),
            "relay.share_view.rate_limiter_failed_closed",
          ),
          allowSharePublish: RelayRateLimiter.makeFailClosedRateLimitCheck(
            "share_publish",
            () =>
              Effect.fail(new MockRateLimitBindingError({ reason: "CF rate limit binding error" })),
            "relay.share_publish.rate_limiter_failed_closed",
          ),
          allowShareReport: RelayRateLimiter.makeFailClosedRateLimitCheck(
            "share_report",
            () =>
              Effect.fail(new MockRateLimitBindingError({ reason: "CF rate limit binding error" })),
            "relay.share_report.rate_limiter_failed_closed",
          ),
          allowShareComment: RelayRateLimiter.makeFailClosedRateLimitCheck(
            "share_comment",
            () =>
              Effect.fail(new MockRateLimitBindingError({ reason: "CF rate limit binding error" })),
            "relay.share_comment.rate_limiter_failed_closed",
          ),
          allowShareCommentShare: RelayRateLimiter.makeFailClosedRateLimitCheck(
            "share_comment_share",
            () =>
              Effect.fail(new MockRateLimitBindingError({ reason: "CF rate limit binding error" })),
            "relay.share_comment_share.rate_limiter_failed_closed",
          ),
        });

        const failingApp = yield* buildHandler(failingLimiterLayer);
        const get503 = yield* failingApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("https://relay.test/v1/shares/tok_123")),
          ),
        );
        expect(get503.status).toBe(503);

        const blob503 = yield* failingApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("https://relay.test/v1/shares/tok_123/blob")),
          ),
        );
        expect(blob503.status).toBe(503);

        const report503 = yield* failingApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://relay.test/v1/shares/tok_123/report", {
                method: "POST",
                body: "not even valid json",
              }),
            ),
          ),
        );
        expect(report503.status).toBe(503);

        // 2. Rate-limited abuse report returns 429 BEFORE reading or parsing the body.
        const denyReportLimiter = Layer.succeed(RelayRateLimiter.RelayRateLimiter, {
          allowAuth: () => Effect.succeed(true),
          allowLink: () => Effect.succeed(true),
          allowConnect: () => Effect.succeed(true),
          allowShareView: () => Effect.succeed(true),
          allowSharePublish: () => Effect.succeed(true),
          allowShareReport: () => Effect.succeed(false),
          allowShareComment: () => Effect.succeed(true),
          allowShareCommentShare: () => Effect.succeed(true),
        });
        const denyReportApp = yield* buildHandler(denyReportLimiter);
        let bodyRead = false;
        const unreadStream = new ReadableStream<Uint8Array>({
          pull() {
            bodyRead = true;
            throw new Error("Body must not be read when rate limited");
          },
        });
        const report429 = yield* denyReportApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://relay.test/v1/shares/tok_123/report", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: unreadStream,
                duplex: "half",
              } as RequestInit),
            ),
          ),
        );
        expect(report429.status).toBe(429);
        expect(bodyRead).toBe(false);

        // 3. Oversized abuse report (> 16 KiB) returns 413 BEFORE JSON parsing.
        const allowApp = yield* buildHandler(RelayRateLimiter.layerAllowAll);
        const oversizedBody = "x".repeat(MAX_SHARE_REPORT_HTTP_BODY_BYTES + 100);
        const report413 = yield* allowApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://relay.test/v1/shares/tok_123/report", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: oversizedBody,
              }),
            ),
          ),
        );
        expect(report413.status).toBe(413);
        expect(reportServiceCalls).toBe(0);

        // Happy paths: allowed blob & valid small report both return 200.
        const blob200 = yield* allowApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("https://relay.test/v1/shares/tok_123/blob")),
          ),
        );
        expect(blob200.status).toBe(200);

        const report200 = yield* allowApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://relay.test/v1/shares/tok_123/report", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ reason: "spam", details: "Test report" }),
              }),
            ),
          ),
        );
        expect(report200.status).toBe(200);
        expect(reportServiceCalls).toBe(1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "re-loads share and grants together in one transaction after Clerk resolution so v1 R2 object is never paired with v2 grants",
    () =>
      Effect.gen(function* () {
        const { dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const caller = { environmentId: "env-race", environmentPublicKey: "pk-race" };
        let onAliceLookup: (() => Effect.Effect<void>) | null = null;

        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: (userId) =>
            Effect.gen(function* () {
              if (userId === "user_alice" && onAliceLookup !== null) {
                const hook = onAliceLookup;
                onAliceLookup = null;
                yield* hook();
              }
              if (userId === "user_alice") {
                return {
                  status: "active" as const,
                  userId: "user_alice",
                  displayName: "Alice",
                  verifiedEmails: new Set(["alice@acme.com"]),
                  verifiedDomains: new Set(["acme.com"]),
                };
              }
              return { status: "blocked" as const };
            }),
        });

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;
          // Publish v1 as email_list WITHOUT Alice.
          const pub = yield* shares.publish({
            caller,
            ownerUserId: "user_owner",
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-race-v1-v2",
              slug: "secret-doc",
              title: "Secret v1",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "",
              tags: [],
              ownerDisplayName: null,
              accessMode: "email_list",
              defaultRole: "viewer",
              grants: [{ grantType: "email", principal: "bob@acme.com", role: "viewer" }],
              publishedVersion: 1,
              content: "SECRET V1 CONTENT NOT FOR ALICE",
              contentEncoding: "utf8",
            },
          });

          // Simulate a snapshot + grant update committing WHILE Clerk resolves Alice's identity.
          onAliceLookup = () =>
            shares
              .updateSnapshot({
                caller,
                ownerUserId: "user_owner",
                shareId: pub.shareId,
                payload: {
                  slug: "secret-doc",
                  title: "Sanitized v2",
                  kind: "markdown",
                  mimeType: "text/markdown",
                  summary: "",
                  tags: [],
                  publishedVersion: 2,
                  content: "SANITIZED V2 CONTENT FOR ALICE",
                  contentEncoding: "utf8",
                  accessMode: "email_list",
                  defaultRole: "viewer",
                  grants: [{ grantType: "email", principal: "alice@acme.com", role: "viewer" }],
                },
              })
              .pipe(Effect.asVoid, Effect.orDie);

          // Alice MUST receive v2's content paired with v2's grant — NEVER v1's R2 object!
          const aliceView = yield* shares.getForViewer({
            token: pub.shareToken,
            viewerUserId: "user_alice",
          });
          expect(aliceView.snapshotSeq).toBe(2);
          expect(aliceView.title).toBe("Sanitized v2");
          expect(aliceView.content).toBe("SANITIZED V2 CONTENT FOR ALICE");

          // Unauthenticated request on email_list fails immediately with 401 without touching R2.
          const anonErr = yield* shares
            .getForViewer({ token: pub.shareToken, viewerUserId: null })
            .pipe(Effect.flip);
          expect(anonErr._tag).toBe("ArtifactShareSignInRequiredError");
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "returns 403 ArtifactShareForbiddenError (owner_mismatch) when a different account attempts owner mutations or revoke",
    () =>
      Effect.gen(function* () {
        const { dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: () => Effect.succeed({ status: "blocked" as const }),
        });
        const caller = { environmentId: "env-relinked", environmentPublicKey: "pk-relinked" };

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;
          const pub = yield* shares.publish({
            caller,
            ownerUserId: "user_original",
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-relink",
              slug: "owned-doc",
              title: "Owned Doc",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "",
              tags: [],
              ownerDisplayName: null,
              accessMode: "public",
              defaultRole: "viewer",
              grants: [],
              publishedVersion: 1,
              content: "Owned by original account",
              contentEncoding: "utf8",
            },
          });

          // Same environment relinked to a different B3 Connect user MUST receive 403 owner_mismatch, NOT 404!
          const revokeErr = yield* shares
            .revoke({ caller, ownerUserId: "user_new_account", shareId: pub.shareId })
            .pipe(Effect.flip);
          expect(revokeErr._tag).toBe("ArtifactShareForbiddenError");

          const configErr = yield* shares
            .updateConfig({
              caller,
              ownerUserId: "user_new_account",
              shareId: pub.shareId,
              payload: {
                accessMode: "email_list",
                defaultRole: "viewer",
                grants: [],
                ownerDisplayName: null,
              },
            })
            .pipe(Effect.flip);
          expect(configErr._tag).toBe("ArtifactShareForbiddenError");

          const snapErr = yield* shares
            .updateSnapshot({
              caller,
              ownerUserId: "user_new_account",
              shareId: pub.shareId,
              payload: {
                slug: "owned-doc",
                title: "Hijack",
                kind: "markdown",
                mimeType: "text/markdown",
                summary: "",
                tags: [],
                publishedVersion: 2,
                content: "Hijacked",
                contentEncoding: "utf8",
              },
            })
            .pipe(Effect.flip);
          expect(snapErr._tag).toBe("ArtifactShareForbiddenError");

          const rotateErr = yield* shares
            .rotateToken({ caller, ownerUserId: "user_new_account", shareId: pub.shareId })
            .pipe(Effect.flip);
          expect(rotateErr._tag).toBe("ArtifactShareForbiddenError");

          // Share remains live and untouched for viewers.
          const stillLive = yield* shares.getForViewer({
            token: pub.shareToken,
            viewerUserId: null,
          });
          expect(stillLive.content).toBe("Owned by original account");

          // Non-existent shareId still returns 404 ArtifactShareNotFoundError.
          const missingErr = yield* shares
            .revoke({ caller, ownerUserId: "user_new_account", shareId: "share-does-not-exist" })
            .pipe(Effect.flip);
          expect(missingErr._tag).toBe("ArtifactShareNotFoundError");
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "cleans up uploaded R2 objects via Effect.onExit on fiber interruption and purges owner prefix orphans",
    () =>
      Effect.gen(function* () {
        const { dbLayer } = yield* makePgliteTestDb;
        const backing = new Map<string, Uint8Array>();
        const putStarted = yield* Deferred.make<string>();
        const blockAfterPut = yield* Deferred.make<void>();
        let holdNextPut = true;

        const r2Layer = Layer.succeed(SharedArtifactObjects.SharedArtifactObjects, {
          put: (key, bytes) =>
            Effect.gen(function* () {
              backing.set(key, new Uint8Array(bytes));
              if (holdNextPut) {
                holdNextPut = false;
                yield* Deferred.succeed(putStarted, key);
                yield* Deferred.await(blockAfterPut);
              }
            }),
          get: (key) =>
            Effect.sync(() => {
              const value = backing.get(key);
              return value ? new Uint8Array(value) : null;
            }),
          delete: (keys) =>
            Effect.sync(() => {
              for (const key of keys) backing.delete(key);
            }),
          deletePrefix: (prefix) =>
            Effect.sync(() => {
              for (const key of backing.keys()) {
                if (key.startsWith(prefix)) backing.delete(key);
              }
            }),
        });
        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: () => Effect.succeed({ status: "blocked" as const }),
        });
        const caller = { environmentId: "env-interrupt", environmentPublicKey: "pk-interrupt" };

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(r2Layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;

          const fiber = yield* Effect.forkChild(
            shares.publish({
              caller,
              ownerUserId: "user_interrupt",
              payload: {
                sourceProjectHash: "a".repeat(64),
                sourceArtifactId: "art-interrupted",
                slug: "interrupted",
                title: "Interrupted",
                kind: "markdown",
                mimeType: "text/markdown",
                summary: "",
                tags: [],
                ownerDisplayName: null,
                accessMode: "public",
                defaultRole: "viewer",
                grants: [],
                publishedVersion: 1,
                content: "Interrupted upload body",
                contentEncoding: "utf8",
              },
            }),
          );

          const uploadedKey = yield* Deferred.await(putStarted);
          expect(uploadedKey).toMatch(/^shares\/user_interrupt\/[^/]+\/1-.+\.bin$/);
          expect(backing.has(uploadedKey)).toBe(true);

          // Interrupt the fiber mid-publish (simulating Worker deadline / client abort).
          yield* Fiber.interrupt(fiber);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit)).toBe(true);
          // Effect.onExit finalizer MUST have deleted the uncommitted R2 object!
          expect(backing.has(uploadedKey)).toBe(false);
          expect(backing.size).toBe(0);
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves the committed R2 snapshot if fiber interruption arrives during Postgres COMMIT on publish or updateSnapshot",
    () =>
      Effect.gen(function* () {
        const { pg, dbLayer } = yield* makePgliteTestDb;
        const backing = new Map<string, Uint8Array>();
        const memoryR2Layer = Layer.succeed(SharedArtifactObjects.SharedArtifactObjects, {
          put: (key, bytes) =>
            Effect.sync(() => {
              backing.set(key, new Uint8Array(bytes));
            }),
          get: (key) =>
            Effect.sync(() => {
              const value = backing.get(key);
              return value ? new Uint8Array(value) : null;
            }),
          delete: (keys) =>
            Effect.sync(() => {
              for (const key of keys) backing.delete(key);
            }),
          deletePrefix: (prefix) =>
            Effect.sync(() => {
              for (const key of backing.keys()) {
                if (key.startsWith(prefix)) backing.delete(key);
              }
            }),
        });
        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: () => Effect.succeed({ status: "blocked" as const }),
        });

        let pendingCommitHook: {
          readonly started: Deferred.Deferred<void>;
          readonly proceed: Deferred.Deferred<void>;
        } | null = null;

        // Wrap RelayTransactions so COMMIT runs uninterruptibly (matching Effect's SqlClient
        // transaction finalizer) while letting the test deliver an interrupt mid-COMMIT.
        const hookedTxLayer = Layer.succeed(RelayDb.RelayTransactions, {
          withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                yield* Effect.promise(() => pg.exec("BEGIN"));
                const exit = yield* Effect.exit(restore(effect));
                if (exit._tag === "Success") {
                  const hook = pendingCommitHook;
                  if (hook !== null) {
                    pendingCommitHook = null;
                    yield* Deferred.succeed(hook.started, undefined);
                    yield* Deferred.await(hook.proceed);
                  }
                  yield* Effect.promise(() => pg.exec("COMMIT"));
                  return exit.value;
                }
                yield* Effect.promise(() => pg.exec("ROLLBACK"));
                return yield* Effect.failCause(exit.cause);
              }),
            ),
        });

        const hookedDbLayer = Layer.mergeAll(dbLayer, hookedTxLayer);
        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(hookedDbLayer),
          Layer.provide(memoryR2Layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );
        const caller = { environmentId: "env-commit-int", environmentPublicKey: "pk-commit-int" };

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;

          // 1. Interrupt during publish COMMIT.
          const pubCommitStarted = yield* Deferred.make<void>();
          const pubCommitProceed = yield* Deferred.make<void>();
          pendingCommitHook = { started: pubCommitStarted, proceed: pubCommitProceed };

          const pubFiber = yield* Effect.forkChild(
            shares.publish({
              caller,
              ownerUserId: "user_commit_int",
              payload: {
                sourceProjectHash: "b".repeat(64),
                sourceArtifactId: "art-commit-int",
                slug: "commit-int",
                title: "Commit Interrupt",
                kind: "markdown",
                mimeType: "text/markdown",
                summary: "",
                tags: [],
                ownerDisplayName: null,
                accessMode: "public",
                defaultRole: "viewer",
                grants: [],
                publishedVersion: 1,
                content: "v1 committed content",
                contentEncoding: "utf8",
              },
            }),
          );

          yield* Deferred.await(pubCommitStarted);
          const pubInterruptFiber = yield* Effect.forkChild(Fiber.interrupt(pubFiber));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(pubCommitProceed, undefined);
          yield* Fiber.await(pubInterruptFiber);
          const pubExit = yield* Fiber.await(pubFiber);
          expect(Exit.isFailure(pubExit)).toBe(true);

          const pubRows = yield* Effect.promise(() =>
            pg.query<{ share_id: string; r2_object_key: string; snapshot_seq: number }>(
              "select share_id, r2_object_key, snapshot_seq from relay_artifact_shares where owner_user_id = 'user_commit_int'",
            ),
          );
          expect(pubRows.rows).toHaveLength(1);
          const shareId = pubRows.rows[0]!.share_id;
          const v1Key = pubRows.rows[0]!.r2_object_key;
          expect(pubRows.rows[0]!.snapshot_seq).toBe(1);
          // Committed v1 snapshot MUST still exist in R2!
          expect(backing.has(v1Key)).toBe(true);

          // 2. Interrupt during updateSnapshot COMMIT.
          const updCommitStarted = yield* Deferred.make<void>();
          const updCommitProceed = yield* Deferred.make<void>();
          pendingCommitHook = { started: updCommitStarted, proceed: updCommitProceed };

          const updFiber = yield* Effect.forkChild(
            shares.updateSnapshot({
              caller,
              ownerUserId: "user_commit_int",
              shareId,
              payload: {
                slug: "commit-int",
                title: "Commit Interrupt v2",
                kind: "markdown",
                mimeType: "text/markdown",
                summary: "",
                tags: [],
                publishedVersion: 2,
                content: "v2 committed content",
                contentEncoding: "utf8",
              },
            }),
          );

          yield* Deferred.await(updCommitStarted);
          const updInterruptFiber = yield* Effect.forkChild(Fiber.interrupt(updFiber));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(updCommitProceed, undefined);
          yield* Fiber.await(updInterruptFiber);
          const updExit = yield* Fiber.await(updFiber);
          expect(Exit.isFailure(updExit)).toBe(true);

          const updRows = yield* Effect.promise(() =>
            pg.query<{ r2_object_key: string; snapshot_seq: number }>(
              "select r2_object_key, snapshot_seq from relay_artifact_shares where share_id = $1",
              [shareId],
            ),
          );
          expect(updRows.rows).toHaveLength(1);
          const v2Key = updRows.rows[0]!.r2_object_key;
          expect(updRows.rows[0]!.snapshot_seq).toBe(2);
          expect(v2Key).not.toBe(v1Key);
          // Committed v2 snapshot MUST still exist in R2!
          expect(backing.has(v2Key)).toBe(true);
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces pre-parse rate limit and 64 KiB body cap on updateArtifactShareConfig, and accepts ~5 MiB escaped-JSON snapshots while rejecting >5 MiB decoded payloads",
    () =>
      Effect.gen(function* () {
        const { dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: () => Effect.succeed({ status: "blocked" as const }),
        });
        const caller = { environmentId: "env-http-1", environmentPublicKey: "pk-http-1" };

        const mockConfig = Layer.succeed(RelayConfiguration.RelayConfiguration, {
          relayIssuer: "https://relay.test",
          clerkJwtAudience: "t3code-relay",
        } as unknown as RelayConfiguration.RelayConfiguration["Service"]);
        const mockHttpPlatform = Layer.succeed(HttpPlatform.HttpPlatform, {
          platform: "node",
          compression: {
            algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
            compressResponse: (response) => Effect.succeed(response),
          },
          fileResponse: () => Effect.die("unused"),
          fileWebResponse: () => Effect.die("unused"),
        });
        const mockEnvAuth = Layer.succeed(RelayEnvironmentAuth, {
          environmentBearer: (httpEffect) =>
            httpEffect.pipe(
              Effect.provideService(RelayEnvironmentPrincipal, {
                environmentId: caller.environmentId,
                environmentPublicKey: caller.environmentPublicKey,
              }),
            ),
        });

        const serverDepsLayer = Layer.mergeAll(
          mockConfig,
          mockEnvAuth,
          NodeCrypto.layer,
          Layer.succeed(UserAdmission.UserAdmission, {
            check: () => Effect.succeed("allowed" as const),
            checkMany: (userIds) =>
              Effect.succeed(new Map(userIds.map((id) => [id, "allowed" as const]))),
          }),
          Layer.mock(AgentActivityPublisher.AgentActivityPublisher, {}),
          Layer.succeed(AgentActivityPublisher.AgentActivityPublishRateLimiter, {
            allow: () => Effect.succeed(true),
          }),
          Layer.mock(EnvironmentPublishSignatures.EnvironmentPublishSignatures, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HeldHooks.HeldHooks, {}),
        );

        const buildServerApp = (
          limiterLayer: Layer.Layer<RelayRateLimiter.RelayRateLimiter>,
          sharesLayer: Layer.Layer<ArtifactShares.ArtifactShares>,
        ) =>
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
            Layer.provide(
              layerServerApi.pipe(
                Layer.provide(Layer.mergeAll(serverDepsLayer, sharesLayer, limiterLayer)),
              ),
            ),
            Layer.provide([Etag.layerWeak, mockHttpPlatform]),
            HttpRouter.toHttpEffect,
            Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
            Effect.map((app) => app.pipe(Effect.provide(serverDepsLayer))),
          );

        // 1. Pre-parse rate limit & 64 KiB body cap on updateArtifactShareConfig.
        let updateConfigCalls = 0;
        const spySharesLayer = Layer.mock(ArtifactShares.ArtifactShares, {
          resolveOwnerUserId: () => Effect.succeed("user_http"),
          updateConfig: () =>
            Effect.sync(() => {
              updateConfigCalls += 1;
              return {
                shareId: "share-cfg-1",
                accessMode: "public" as const,
                defaultRole: "viewer" as const,
                grants: [],
                updatedAt: "2026-12-08T00:00:00.000Z",
              };
            }),
        });

        const denyPublishLimiter = Layer.succeed(RelayRateLimiter.RelayRateLimiter, {
          allowAuth: () => Effect.succeed(true),
          allowLink: () => Effect.succeed(true),
          allowConnect: () => Effect.succeed(true),
          allowShareView: () => Effect.succeed(true),
          allowSharePublish: () => Effect.succeed(false),
          allowShareReport: () => Effect.succeed(true),
          allowShareComment: () => Effect.succeed(true),
          allowShareCommentShare: () => Effect.succeed(true),
        });
        const rateLimitedServerApp = yield* buildServerApp(denyPublishLimiter, spySharesLayer);
        let configBodyRead = false;
        const unreadConfigStream = new ReadableStream<Uint8Array>({
          pull() {
            configBodyRead = true;
            throw new Error("Config body must not be read when rate limited");
          },
        });
        const config429 = yield* rateLimitedServerApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(
                `https://relay.test/v1/environments/${caller.environmentId}/shares/share-cfg-1/config`,
                {
                  method: "POST",
                  headers: {
                    authorization: "Bearer test-env-cred",
                    "content-type": "application/json",
                  },
                  body: unreadConfigStream,
                  duplex: "half",
                } as RequestInit,
              ),
            ),
          ),
        );
        expect(config429.status).toBe(429);
        expect(configBodyRead).toBe(false);
        expect(updateConfigCalls).toBe(0);

        const allowedSpyApp = yield* buildServerApp(RelayRateLimiter.layerAllowAll, spySharesLayer);
        const oversizedConfig = yield* allowedSpyApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(
                `https://relay.test/v1/environments/${caller.environmentId}/shares/share-cfg-1/config`,
                {
                  method: "POST",
                  headers: {
                    authorization: "Bearer test-env-cred",
                    "content-type": "application/json",
                  },
                  body: "x".repeat(MAX_SHARE_CONFIG_HTTP_BODY_BYTES + 100),
                },
              ),
            ),
          ),
        );
        expect(oversizedConfig.status).toBe(413);
        expect(updateConfigCalls).toBe(0);

        const validConfig = yield* allowedSpyApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(
                `https://relay.test/v1/environments/${caller.environmentId}/shares/share-cfg-1/config`,
                {
                  method: "POST",
                  headers: {
                    authorization: "Bearer test-env-cred",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({
                    accessMode: "public",
                    defaultRole: "viewer",
                    grants: [],
                    ownerDisplayName: null,
                  }),
                },
              ),
            ),
          ),
        );
        expect(validConfig.status).toBe(200);
        expect(updateConfigCalls).toBe(1);

        // 2. Wire cap allows ~5 MiB escaped-JSON snapshot (>7 MiB on wire, <=12 MiB cap)
        //    while decoded >5 MiB still rejects cleanly with 413!
        const wiredSharesLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(identityLayer),
          Layer.provide(NodeCrypto.layer),
        );
        const resolvedSharesLayer = Layer.effect(
          ArtifactShares.ArtifactShares,
          Effect.gen(function* () {
            const inner = yield* ArtifactShares.ArtifactShares;
            return {
              ...inner,
              resolveOwnerUserId: () => Effect.succeed("user_wire"),
            };
          }),
        ).pipe(Layer.provide(wiredSharesLayer));

        const realServerApp = yield* buildServerApp(
          RelayRateLimiter.layerAllowAll,
          resolvedSharesLayer,
        );

        // Build a ~5 MiB UTF-8 JSON text snapshot where heavy quote/newline escaping expands the
        // JSON-serialized wire body past 9 MiB (above the old ~7 MiB cap, under the 12 MiB cap).
        const escapedUnit = '"\n'; // 2 UTF-8 bytes -> 4 wire bytes (`\"\\n`) when JSON-stringified
        const validEscapedContent = escapedUnit.repeat(2_500_000); // 5,000,000 bytes (< 5 MiB)
        expect(validEscapedContent.length).toBeLessThanOrEqual(MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES);
        const validEscapedBody = JSON.stringify({
          sourceProjectHash: "a".repeat(64),
          sourceArtifactId: "art-escaped-json",
          slug: "escaped-json",
          title: "Escaped JSON",
          kind: "json",
          mimeType: "application/json",
          summary: "",
          tags: [],
          ownerDisplayName: null,
          accessMode: "public",
          defaultRole: "viewer",
          grants: [],
          publishedVersion: 1,
          content: validEscapedContent,
          contentEncoding: "utf8",
        });
        expect(validEscapedBody.length).toBeGreaterThan(9 * 1024 * 1024);
        expect(validEscapedBody.length).toBeLessThan(MAX_SHARE_SNAPSHOT_HTTP_BODY_BYTES);

        const escaped200 = yield* realServerApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(
                `https://relay.test/v1/environments/${caller.environmentId}/shares/publish`,
                {
                  method: "POST",
                  headers: {
                    authorization: "Bearer test-env-cred",
                    "content-type": "application/json",
                  },
                  body: validEscapedBody,
                },
              ),
            ),
          ),
        );
        expect(escaped200.status).toBe(200);

        // Decoded content > 5 MiB (even when wire body is well below 12 MiB) MUST still reject with 413!
        const overFiveMibBody = JSON.stringify({
          sourceProjectHash: "a".repeat(64),
          sourceArtifactId: "art-too-big",
          slug: "too-big",
          title: "Too Big",
          kind: "markdown",
          mimeType: "text/markdown",
          summary: "",
          tags: [],
          ownerDisplayName: null,
          accessMode: "public",
          defaultRole: "viewer",
          grants: [],
          publishedVersion: 1,
          content: "a".repeat(MAX_ARTIFACT_SHARE_SNAPSHOT_BYTES + 1),
          contentEncoding: "utf8",
        });
        expect(overFiveMibBody.length).toBeLessThan(MAX_SHARE_SNAPSHOT_HTTP_BODY_BYTES);
        const decoded413 = yield* realServerApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(
                `https://relay.test/v1/environments/${caller.environmentId}/shares/publish`,
                {
                  method: "POST",
                  headers: {
                    authorization: "Bearer test-env-cred",
                    "content-type": "application/json",
                  },
                  body: overFiveMibBody,
                },
              ),
            ),
          ),
        );
        expect(decoded413.status).toBe(413);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "handles Phase 2 hosted comments, privacy, role enforcement, moderation, server sync, quota, and sync-hint nudges",
    () =>
      Effect.gen(function* () {
        expect(redactRelayShareUrl("https://relay.t3.codes/v1/shares/secret-tok/comments")).toBe(
          "https://relay.t3.codes/v1/shares/<redacted>/comments",
        );
        expect(
          redactRelayShareUrl("https://relay.t3.codes/v1/shares/secret-tok/comments/c-1/resolve"),
        ).toBe("https://relay.t3.codes/v1/shares/<redacted>/comments/c-1/resolve");
        expect(
          redactRelayShareUrl("https://relay.t3.codes/v1/shares/secret-tok/comments/c-1/moderate"),
        ).toBe("https://relay.t3.codes/v1/shares/<redacted>/comments/c-1/moderate");

        const { pg, pgDrizzle, dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const syncHints: Array<ArtifactShareSyncNotifier.ArtifactShareSyncHintTarget> = [];
        const spyNotifierLayer = Layer.succeed(
          ArtifactShareSyncNotifier.ArtifactShareSyncNotifier,
          {
            notify: (target) =>
              Effect.sync(() => {
                syncHints.push(target);
              }),
          },
        );

        const identities = new Map<string, RelayShareIdentityAuth.ShareIdentityResult>([
          [
            "user_owner",
            {
              status: "active",
              userId: "user_owner",
              displayName: "Owner Name",
              verifiedEmails: new Set(["owner@example.com"]),
              verifiedDomains: new Set(["example.com"]),
            },
          ],
          [
            "user_alice",
            {
              status: "active",
              userId: "user_alice",
              displayName: "Alice Reviewer",
              verifiedEmails: new Set(["alice@example.com"]),
              verifiedDomains: new Set(["example.com"]),
            },
          ],
          [
            "user_bob",
            {
              status: "active",
              userId: "user_bob",
              displayName: "Bob Viewer",
              verifiedEmails: new Set(["bob@example.com"]),
              verifiedDomains: new Set(["example.com"]),
            },
          ],
        ]);
        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: (userId) =>
            Effect.succeed(identities.get(userId) ?? { status: "blocked" as const }),
        });

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(identityLayer),
          Layer.provide(spyNotifierLayer),
          Layer.provide(NodeCrypto.layer),
        );

        const ownerCaller: ArtifactShares.EnvironmentShareCaller = {
          environmentId: "env-comments-owner",
          environmentPublicKey: "pub-comments-owner",
        };
        const otherCaller: ArtifactShares.EnvironmentShareCaller = {
          environmentId: "env-comments-other",
          environmentPublicKey: "pub-comments-other",
        };

        yield* Effect.promise(() =>
          pgDrizzle.insert(relayEnvironmentLinks).values([
            {
              userId: "user_owner",
              environmentId: ownerCaller.environmentId,
              environmentPublicKey: ownerCaller.environmentPublicKey,
              endpointHttpBaseUrl: "https://owner.t3.codes",
              endpointWsBaseUrl: "wss://owner.t3.codes/ws",
              endpointProviderKind: "cloudflare_tunnel",
              createdAt: "2026-12-08T00:00:00.000Z",
              updatedAt: "2026-12-08T00:00:00.000Z",
            },
            {
              userId: "user_other",
              environmentId: otherCaller.environmentId,
              environmentPublicKey: otherCaller.environmentPublicKey,
              endpointHttpBaseUrl: "https://other.t3.codes",
              endpointWsBaseUrl: "wss://other.t3.codes/ws",
              endpointProviderKind: "cloudflare_tunnel",
              createdAt: "2026-12-08T00:00:00.000Z",
              updatedAt: "2026-12-08T00:00:00.000Z",
            },
          ]),
        );

        const program = Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;

          const mdPublished = yield* shares.publish({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-md-comments",
              slug: "md-comments",
              title: "Design Doc",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "",
              tags: [],
              ownerDisplayName: "Owner Name",
              accessMode: "public",
              defaultRole: "commenter",
              grants: [{ grantType: "email", principal: "bob@example.com", role: "viewer" }],
              publishedVersion: 1,
              content: "# Heading\n\nParagraph text for anchoring.\n",
              contentEncoding: "utf8",
            },
          });

          const jsonPublished = yield* shares.publish({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            payload: {
              sourceProjectHash: "a".repeat(64),
              sourceArtifactId: "art-json-comments",
              slug: "json-comments",
              title: "Config JSON",
              kind: "json",
              mimeType: "application/json",
              summary: "",
              tags: [],
              ownerDisplayName: "Owner Name",
              accessMode: "public",
              defaultRole: "commenter",
              grants: [],
              publishedVersion: 1,
              content: JSON.stringify({ hello: "world" }),
              contentEncoding: "utf8",
            },
          });

          // 1. Anonymous user on public commenter link: CAN list, cannot comment directly (must sign in).
          const anonInitial = yield* shares.listCommentsForViewer({
            token: mdPublished.shareToken,
            viewerUserId: null,
          });
          expect(anonInitial.comments).toEqual([]);
          expect(anonInitial.canComment).toBe(false);
          expect(anonInitial.isSignedIn).toBe(false);
          expect(anonInitial.effectiveRole).toBe("commenter");

          // 2. Explicit viewer grant (Bob) cannot comment (403 access_denied).
          const bobCreate = yield* Effect.exit(
            shares.createCommentForViewer({
              token: mdPublished.shareToken,
              viewerUserId: "user_bob",
              payload: {
                body: "Bob should not comment",
                anchorKind: "text_range",
                quote: "Paragraph text",
                startOffset: 11,
                endOffset: 25,
              },
            }),
          );
          expect(Exit.isFailure(bobCreate)).toBe(true);
          if (Exit.isFailure(bobCreate)) {
            expect(String(bobCreate.cause)).toContain("ArtifactShareAccessDeniedError");
          }

          // 3. Alice (signed-in commenter via public commenter link) creates #47 text_range comment.
          const aliceRoot = yield* shares.createCommentForViewer({
            token: mdPublished.shareToken,
            viewerUserId: "user_alice",
            payload: {
              body: "Can we clarify this section?",
              anchorKind: "text_range",
              quote: "Paragraph text",
              prefixContext: "\n\n",
              suffixContext: " for anchoring.",
              startOffset: 11,
              endOffset: 25,
            },
          });
          expect(aliceRoot.origin).toBe("external");
          expect(aliceRoot.authorDisplayName).toBe("Alice Reviewer");
          expect(aliceRoot.authorEmail).toBeNull();
          expect(aliceRoot.anchorKind).toBe("text_range");
          expect(aliceRoot.seq).toBeGreaterThan(0);
          expect(syncHints.length).toBe(1);
          expect(syncHints[0]?.shareId).toBe(mdPublished.shareId);

          // 4. Flat 1-level threading: reply to root succeeds, reply to reply fails validation.
          const aliceReply = yield* shares.createCommentForViewer({
            token: mdPublished.shareToken,
            viewerUserId: "user_alice",
            payload: {
              parentCommentId: aliceRoot.id,
              body: "Adding a follow-up detail.",
            },
          });
          expect(aliceReply.parentCommentId).toBe(aliceRoot.id);

          const nestedReply = yield* Effect.exit(
            shares.createCommentForViewer({
              token: mdPublished.shareToken,
              viewerUserId: "user_alice",
              payload: {
                parentCommentId: aliceReply.id,
                body: "Nested reply should be rejected",
              },
            }),
          );
          expect(Exit.isFailure(nestedReply)).toBe(true);
          if (Exit.isFailure(nestedReply)) {
            expect(String(nestedReply.cause)).toContain("ArtifactShareValidationError");
          }

          // 5. Privacy: anonymous & Bob never see authorEmail; owner sees Alice's email.
          const anonList = yield* shares.listCommentsForViewer({
            token: mdPublished.shareToken,
            viewerUserId: null,
          });
          expect(anonList.comments.length).toBe(2);
          expect(anonList.comments.every((c) => c.authorEmail === null)).toBe(true);

          const ownerList = yield* shares.listCommentsForViewer({
            token: mdPublished.shareToken,
            viewerUserId: "user_owner",
          });
          expect(ownerList.effectiveRole).toBe("owner");
          expect(ownerList.comments[0]?.authorEmail).toBe("alice@example.com");

          // 6. Non-Markdown JSON artifact: rejects text_range, accepts anchorKind: "document".
          const badJsonRange = yield* Effect.exit(
            shares.createCommentForViewer({
              token: jsonPublished.shareToken,
              viewerUserId: "user_alice",
              payload: {
                body: "Should reject text_range on JSON",
                anchorKind: "text_range",
                quote: "hello",
                startOffset: 2,
                endOffset: 7,
              },
            }),
          );
          expect(Exit.isFailure(badJsonRange)).toBe(true);

          const docComment = yield* shares.createCommentForViewer({
            token: jsonPublished.shareToken,
            viewerUserId: "user_alice",
            payload: {
              body: "Overall JSON looks good.",
              anchorKind: "document",
            },
          });
          expect(docComment.anchorKind).toBe("document");
          expect(docComment.quote).toBe("");
          expect(docComment.startOffset).toBe(0);
          expect(docComment.endOffset).toBe(0);

          // 7. Authorization: Bob cannot resolve/delete Alice's comment; Alice cannot moderate.
          const bobResolve = yield* Effect.exit(
            shares.resolveCommentForViewer({
              token: mdPublished.shareToken,
              commentId: aliceRoot.id,
              viewerUserId: "user_bob",
              resolved: true,
            }),
          );
          expect(Exit.isFailure(bobResolve)).toBe(true);

          const aliceModerate = yield* Effect.exit(
            shares.moderateCommentForViewer({
              token: mdPublished.shareToken,
              commentId: aliceRoot.id,
              viewerUserId: "user_alice",
              action: "hide",
            }),
          );
          expect(Exit.isFailure(aliceModerate)).toBe(true);

          // Alice CAN resolve her own root comment.
          const aliceResolved = yield* shares.resolveCommentForViewer({
            token: mdPublished.shareToken,
            commentId: aliceRoot.id,
            viewerUserId: "user_alice",
            resolved: true,
          });
          expect(aliceResolved.resolvedAt).not.toBeNull();
          expect(aliceResolved.resolvedBy).toBe("Alice Reviewer");

          // 8. Owner server cursor pull + outbound reply/resolve/moderate + owner_mismatch guard.
          const pulled = yield* shares.pullCommentsForServer({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            afterSeq: 0,
            limit: 50,
          });
          expect(pulled.comments.length).toBe(3);
          expect(pulled.comments[0]?.authorEmail).toBe("alice@example.com");
          expect(pulled.hasMore).toBe(false);

          const wrongAccountPull = yield* shares.pullCommentsForServer({
            caller: otherCaller,
            ownerUserId: "user_other",
            afterSeq: 0,
            limit: 50,
          });
          expect(wrongAccountPull.comments).toEqual([]);

          const wrongAccountReply = yield* Effect.exit(
            shares.pushOwnerReplyForServer({
              caller: otherCaller,
              ownerUserId: "user_other",
              shareId: mdPublished.shareId,
              payload: {
                parentCommentId: aliceRoot.id,
                body: "Unauthorized owner reply",
              },
            }),
          );
          expect(Exit.isFailure(wrongAccountReply)).toBe(true);
          if (Exit.isFailure(wrongAccountReply)) {
            expect(String(wrongAccountReply.cause)).toContain("ArtifactShareForbiddenError");
          }

          const hubReply = yield* shares.pushOwnerReplyForServer({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            shareId: mdPublished.shareId,
            payload: {
              parentCommentId: aliceRoot.id,
              body: "Clarified in v2!",
              authorDisplayName: "Owner Name",
            },
          });
          expect(hubReply.origin).toBe("hub");
          expect(hubReply.parentCommentId).toBe(aliceRoot.id);

          // Owner hides Alice's reply from Hub -> hidden from non-owners, visible to owner.
          const hidden = yield* shares.pushOwnerModerateForServer({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            shareId: mdPublished.shareId,
            commentId: aliceReply.id,
            action: "hide",
          });
          expect(hidden.hiddenAt).not.toBeNull();

          const anonAfterHide = yield* shares.listCommentsForViewer({
            token: mdPublished.shareToken,
            viewerUserId: null,
          });
          expect(anonAfterHide.comments.map((c) => c.id)).not.toContain(aliceReply.id);
          const ownerAfterHide = yield* shares.listCommentsForViewer({
            token: mdPublished.shareToken,
            viewerUserId: "user_owner",
          });
          expect(
            ownerAfterHide.comments.find((c) => c.id === aliceReply.id)?.hiddenAt,
          ).not.toBeNull();

          // Cursor pull after previous latestSeq sees the hub reply + hidden update.
          const pulledDelta = yield* shares.pullCommentsForServer({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            afterSeq: pulled.nextAfterSeq,
            limit: 50,
          });
          expect(pulledDelta.comments.map((c) => c.id)).toContain(hubReply.id);
          expect(pulledDelta.comments.map((c) => c.id)).toContain(aliceReply.id);

          // 9. Quota: 500 comments/share enforced atomically.
          yield* Effect.promise(() =>
            pgDrizzle.insert(relayArtifactShareComments).values(
              Array.from({ length: MAX_ARTIFACT_SHARE_COMMENTS_PER_SHARE - 1 }, (_, i) => ({
                id: `bulk-${i}`,
                shareId: jsonPublished.shareId,
                seq: 10_000 + i,
                origin: "external" as const,
                artifactVersion: 1,
                anchorKind: "document" as const,
                quote: "",
                prefixContext: "",
                suffixContext: "",
                startOffset: 0,
                endOffset: 0,
                body: `Bulk comment ${i}`,
                authorUserId: "user_alice",
                authorDisplayName: "Alice",
                authorEmail: "alice@example.com",
                createdAt: "2026-12-08T00:00:00.000Z",
                updatedAt: "2026-12-08T00:00:00.000Z",
              })),
            ),
          );

          const quotaError = yield* Effect.flip(
            shares.createCommentForViewer({
              token: jsonPublished.shareToken,
              viewerUserId: "user_alice",
              payload: {
                body: "501st comment must fail quota",
                anchorKind: "document",
              },
            }),
          );
          expect(quotaError._tag).toBe("ArtifactShareQuotaExceededError");
          if (quotaError._tag === "ArtifactShareQuotaExceededError") {
            expect(quotaError.reason).toBe("max_comments_exceeded");
          }

          // 10. Revoke purges comments for the revoked share.
          yield* shares.revoke({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            shareId: mdPublished.shareId,
          });
          const remainingForMd = yield* Effect.promise(() =>
            pg.query<{ count: string }>(
              `SELECT count(*)::text AS count FROM relay_artifact_share_comments WHERE share_id = $1`,
              [mdPublished.shareId],
            ),
          );
          expect(Number(remainingForMd.rows[0]?.count ?? "1")).toBe(0);
        }).pipe(Effect.provide(shareLayer));

        yield* program;
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces fail-closed 503, pre-parse 429, and anonymous 401 before body read on hosted comment routes",
    () =>
      Effect.gen(function* () {
        const mockHttpPlatform = Layer.succeed(HttpPlatform.HttpPlatform, {
          platform: "node",
          compression: {
            algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
            compressResponse: (response) => Effect.succeed(response),
          },
          fileResponse: () => Effect.die("unused"),
          fileWebResponse: () => Effect.die("unused"),
        });
        const mockConfig = Layer.succeed(RelayConfiguration.RelayConfiguration, {
          relayIssuer: "https://relay.test",
          environmentLinkSecret: "secret",
          managedEndpointBaseDomain: "t3.codes",
          legacyManagedEndpointBaseDomains: [],
          clerkIssuer: "https://clerk.test",
          clerkJwksUrl: "https://clerk.test/.well-known/jwks.json",
          clerkSecretKey: "sk_test",
          turnstileSecretKey: undefined,
          t3ChatOAuthClientId: undefined,
          t3ChatOAuthClientSecret: undefined,
          t3ChatBaseUrl: undefined,
          cloudflareAccountId: undefined,
          cloudflareApiToken: undefined,
          cloudflareZoneId: undefined,
          apnsKeyId: undefined,
          apnsTeamId: undefined,
          apnsPrivateKey: undefined,
          apnsBundleId: undefined,
          apnsUseSandbox: false,
          axiomDataset: undefined,
          axiomToken: undefined,
          resendApiKey: undefined,
          resendFromEmail: undefined,
          allowedUserIds: [],
          mobileSourceMapsUploadToken: undefined,
          cloudMintPublicKey: undefined,
          cloudMintPrivateKey: undefined,
        } as unknown as RelayConfiguration.RelayConfiguration["Service"]);

        let createCalls = 0;
        const mockShares = Layer.mock(ArtifactShares.ArtifactShares, {
          resolveActiveShareIdByToken: () => Effect.succeed("share-123"),
          createCommentForViewer: () =>
            Effect.sync(() => {
              createCalls += 1;
              return {
                id: "c-1",
                shareId: "share-123",
                seq: 1,
                parentCommentId: null,
                origin: "external" as const,
                artifactVersion: 1,
                anchorKind: "document" as const,
                quote: "",
                prefixContext: "",
                suffixContext: "",
                startOffset: 0,
                endOffset: 0,
                body: "ok",
                authorDisplayName: "Alice",
                authorEmail: null,
                isOwnComment: true,
                isOwnerAuthor: false,
                resolvedAt: null,
                resolvedBy: null,
                hiddenAt: null,
                hiddenBy: null,
                createdAt: "2026-12-08T00:00:00.000Z",
                updatedAt: "2026-12-08T00:00:00.000Z",
              };
            }),
        });

        const buildApp = (limiterLayer: Layer.Layer<RelayRateLimiter.RelayRateLimiter>) =>
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.artifactShares)).pipe(
            Layer.provide(
              layerArtifactSharesApi.pipe(
                Layer.provide(
                  Layer.mock(IdentityProvider.IdentityProvider, {
                    verifySessionToken: () => Effect.die("unused"),
                    verifyOAuthToken: () => Effect.die("unused"),
                    getUserEmails: () => Effect.die("unused"),
                  }),
                ),
                Layer.provide(Layer.mergeAll(mockConfig, mockShares, limiterLayer)),
              ),
            ),
            Layer.provide([Etag.layerWeak, mockHttpPlatform]),
            HttpRouter.toHttpEffect,
            Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
          );

        // 1. Failing comment rate limiter fails closed with 503 BEFORE reading body.
        const failingLimiter = Layer.succeed(RelayRateLimiter.RelayRateLimiter, {
          allowAuth: () => Effect.succeed(true),
          allowLink: () => Effect.succeed(true),
          allowConnect: () => Effect.succeed(true),
          allowShareView: () => Effect.succeed(true),
          allowSharePublish: () => Effect.succeed(true),
          allowShareReport: () => Effect.succeed(true),
          allowShareComment: RelayRateLimiter.makeFailClosedRateLimitCheck(
            "share_comment",
            () => Effect.fail(new MockRateLimitBindingError({ reason: "CF limiter down" })),
            "relay.share_comment.rate_limiter_failed_closed",
          ),
          allowShareCommentShare: () => Effect.succeed(true),
        });
        const app503 = yield* buildApp(failingLimiter);
        const res503 = yield* app503.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://relay.test/v1/shares/tok_123/comments", {
                method: "POST",
                body: "invalid",
              }),
            ),
          ),
        );
        expect(res503.status).toBe(503);

        // 2. Denied comment rate limiter returns 429 BEFORE reading the stream.
        const denyLimiter = Layer.succeed(RelayRateLimiter.RelayRateLimiter, {
          allowAuth: () => Effect.succeed(true),
          allowLink: () => Effect.succeed(true),
          allowConnect: () => Effect.succeed(true),
          allowShareView: () => Effect.succeed(true),
          allowSharePublish: () => Effect.succeed(true),
          allowShareReport: () => Effect.succeed(true),
          allowShareComment: () => Effect.succeed(false),
          allowShareCommentShare: () => Effect.succeed(true),
        });
        const app429 = yield* buildApp(denyLimiter);
        let bodyRead429 = false;
        const unreadBody429 = new ReadableStream<Uint8Array>({
          pull() {
            bodyRead429 = true;
            throw new Error("Body must not be read when rate limited");
          },
        });
        const res429 = yield* app429.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://relay.test/v1/shares/tok_123/comments", {
                method: "POST",
                body: unreadBody429,
                // @ts-expect-error duplex is required by undici for stream bodies
                duplex: "half",
              }),
            ),
          ),
        );
        expect(res429.status).toBe(429);
        expect(bodyRead429).toBe(false);

        // 3. Anonymous POST fails fast with 401 sign_in_required BEFORE reading body.
        const allowApp = yield* buildApp(RelayRateLimiter.layerAllowAll);
        let bodyRead401 = false;
        const unreadBody401 = new ReadableStream<Uint8Array>({
          pull() {
            bodyRead401 = true;
            throw new Error("Body must not be read for anonymous comment");
          },
        });
        const res401 = yield* allowApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://relay.test/v1/shares/tok_123/comments", {
                method: "POST",
                body: unreadBody401,
                // @ts-expect-error duplex is required by undici for stream bodies
                duplex: "half",
              }),
            ),
          ),
        );
        expect(res401.status).toBe(401);
        expect(bodyRead401).toBe(false);
        expect(MAX_SHARE_COMMENT_HTTP_BODY_BYTES).toBe(32 * 1024);
        expect(createCalls).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "validates root artifactVersion, hydrates out-of-order parent roots across page boundaries, hides replies of hidden/deleted roots, enforces takedownAt on server routes, and returns 403 owner_mismatch on wrong-account share-specific pull",
    () =>
      Effect.gen(function* () {
        const { pg, pgDrizzle, dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const identities = new Map<string, RelayShareIdentityAuth.ShareIdentityResult>([
          [
            "user_owner",
            {
              status: "active",
              userId: "user_owner",
              displayName: "Owner Name",
              verifiedEmails: new Set(["owner@example.com"]),
              verifiedDomains: new Set(["example.com"]),
            },
          ],
          [
            "user_alice",
            {
              status: "active",
              userId: "user_alice",
              displayName: "Alice Reviewer",
              verifiedEmails: new Set(["alice@example.com"]),
              verifiedDomains: new Set(["example.com"]),
            },
          ],
        ]);
        const identityLayer = Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
          lookupUser: (userId) =>
            Effect.succeed(identities.get(userId) ?? { status: "blocked" as const }),
        });

        const ownerCaller: ArtifactShares.EnvironmentShareCaller = {
          environmentId: "env-r1-owner",
          environmentPublicKey: "pub-r1-owner",
        };
        const otherCaller: ArtifactShares.EnvironmentShareCaller = {
          environmentId: "env-r1-other",
          environmentPublicKey: "pub-r1-other",
        };

        yield* Effect.promise(() =>
          pgDrizzle.insert(relayEnvironmentLinks).values([
            {
              userId: "user_owner",
              environmentId: ownerCaller.environmentId,
              environmentPublicKey: ownerCaller.environmentPublicKey,
              endpointHttpBaseUrl: "https://owner-r1.t3.codes",
              endpointWsBaseUrl: "wss://owner-r1.t3.codes/ws",
              endpointProviderKind: "cloudflare_tunnel",
              createdAt: "2026-12-08T00:00:00.000Z",
              updatedAt: "2026-12-08T00:00:00.000Z",
            },
            {
              userId: "user_other",
              environmentId: otherCaller.environmentId,
              environmentPublicKey: otherCaller.environmentPublicKey,
              endpointHttpBaseUrl: "https://other-r1.t3.codes",
              endpointWsBaseUrl: "wss://other-r1.t3.codes/ws",
              endpointProviderKind: "cloudflare_tunnel",
              createdAt: "2026-12-08T00:00:00.000Z",
              updatedAt: "2026-12-08T00:00:00.000Z",
            },
          ]),
        );

        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(identityLayer),
          Layer.provide(ArtifactShareSyncNotifier.layerNoop),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;

          const published = yield* shares.publish({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            payload: {
              sourceProjectHash: "c".repeat(64),
              sourceArtifactId: "art-r1-md",
              slug: "r1-md",
              title: "R1 Security Doc",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "",
              tags: [],
              ownerDisplayName: "Owner Name",
              accessMode: "public",
              defaultRole: "commenter",
              grants: [],
              publishedVersion: 2,
              content: "# Title\n\nSensitive anchor quote here.\n",
              contentEncoding: "utf8",
            },
          });

          // P1 #1: forged/future artifactVersion rejected with structured version_mismatch;
          // matching/omitted bound to publishedVersion (2).
          const forgedVersionErr = yield* Effect.flip(
            shares.createCommentForViewer({
              token: published.shareToken,
              viewerUserId: "user_alice",
              payload: {
                body: "Forged future version",
                artifactVersion: 99,
                anchorKind: "document",
              },
            }),
          );
          expect(forgedVersionErr._tag).toBe("ArtifactShareValidationError");
          if (forgedVersionErr._tag === "ArtifactShareValidationError") {
            expect(forgedVersionErr.reason).toBe("version_mismatch");
            expect(forgedVersionErr.publishedVersion).toBe(2);
          }

          const listedMeta = yield* shares.listCommentsForViewer({
            token: published.shareToken,
            viewerUserId: "user_alice",
          });
          expect(listedMeta.publishedVersion).toBe(2);
          expect(listedMeta.snapshotSeq).toBe(1);

          const root = yield* shares.createCommentForViewer({
            token: published.shareToken,
            viewerUserId: "user_alice",
            payload: {
              body: "Root comment on v2",
              anchorKind: "text_range",
              quote: "Sensitive anchor quote",
              startOffset: 9,
              endOffset: 31,
            },
          });
          expect(root.artifactVersion).toBe(2);

          const reply = yield* shares.createCommentForViewer({
            token: published.shareToken,
            viewerUserId: "user_alice",
            payload: {
              parentCommentId: root.id,
              body: "Follow-up reply",
            },
          });
          expect(reply.artifactVersion).toBe(2);

          // P1 #2: resolving root bumps root.seq past reply.seq. Pulling with limit=1 must hydrate root before reply!
          const resolvedRoot = yield* shares.resolveCommentForViewer({
            token: published.shareToken,
            viewerUserId: "user_alice",
            commentId: root.id,
            resolved: true,
          });
          expect(resolvedRoot.seq).toBeGreaterThan(reply.seq);

          const page1 = yield* shares.pullCommentsForServer({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            afterSeq: 0,
            limit: 1,
          });
          expect(page1.hasMore).toBe(true);
          expect(page1.nextAfterSeq).toBe(reply.seq);
          expect(page1.comments.map((c) => c.id)).toEqual([root.id, reply.id]);

          const page2 = yield* shares.pullCommentsForServer({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            afterSeq: page1.nextAfterSeq,
            limit: 1,
          });
          expect(page2.hasMore).toBe(false);
          expect(page2.nextAfterSeq).toBe(resolvedRoot.seq);
          expect(page2.comments.map((c) => c.id)).toEqual([root.id]);

          // P2 #1: wrong-account share-specific pull returns 403 ArtifactShareForbiddenError (owner_mismatch).
          const wrongSharePull = yield* Effect.flip(
            shares.pullCommentsForServer({
              caller: otherCaller,
              ownerUserId: "user_other",
              afterSeq: 0,
              limit: 50,
              shareId: published.shareId,
            }),
          );
          expect(wrongSharePull._tag).toBe("ArtifactShareForbiddenError");
          if (wrongSharePull._tag === "ArtifactShareForbiddenError") {
            expect(wrongSharePull.reason).toBe("owner_mismatch");
          }

          // Global pull (shareId omitted) remains empty for other account.
          const otherGlobalPull = yield* shares.pullCommentsForServer({
            caller: otherCaller,
            ownerUserId: "user_other",
            afterSeq: 0,
            limit: 50,
          });
          expect(otherGlobalPull.comments).toEqual([]);

          // P1 #8: hiding a root hides BOTH the root AND its replies (and their quotes) from non-owners.
          yield* shares.moderateCommentForViewer({
            token: published.shareToken,
            viewerUserId: "user_owner",
            commentId: root.id,
            action: "hide",
          });
          const anonAfterHideRoot = yield* shares.listCommentsForViewer({
            token: published.shareToken,
            viewerUserId: null,
          });
          expect(anonAfterHideRoot.comments).toEqual([]);
          const aliceAfterHideRoot = yield* shares.listCommentsForViewer({
            token: published.shareToken,
            viewerUserId: "user_alice",
          });
          expect(aliceAfterHideRoot.comments).toEqual([]);

          // Owner still sees hidden root + its reply for moderation.
          const ownerAfterHideRoot = yield* shares.listCommentsForViewer({
            token: published.shareToken,
            viewerUserId: "user_owner",
          });
          expect(new Set(ownerAfterHideRoot.comments.map((c) => c.id))).toEqual(
            new Set([root.id, reply.id]),
          );

          // Unhide then delete root -> replies disappear for BOTH non-owners and owners.
          yield* shares.moderateCommentForViewer({
            token: published.shareToken,
            viewerUserId: "user_owner",
            commentId: root.id,
            action: "unhide",
          });
          yield* shares.moderateCommentForViewer({
            token: published.shareToken,
            viewerUserId: "user_owner",
            commentId: root.id,
            action: "delete",
          });
          const anonAfterDeleteRoot = yield* shares.listCommentsForViewer({
            token: published.shareToken,
            viewerUserId: null,
          });
          expect(anonAfterDeleteRoot.comments).toEqual([]);
          const ownerAfterDeleteRoot = yield* shares.listCommentsForViewer({
            token: published.shareToken,
            viewerUserId: "user_owner",
          });
          expect(ownerAfterDeleteRoot.comments).toEqual([]);

          // Create another root before simulating takedown.
          const root2 = yield* shares.createCommentForViewer({
            token: published.shareToken,
            viewerUserId: "user_alice",
            payload: {
              body: "Pre-takedown comment",
              anchorKind: "document",
            },
          });

          // P1 #9: enforce takedownAt on owner-server comment reads & writes, while allowing revoke.
          yield* Effect.promise(() =>
            pg.query(
              `UPDATE relay_artifact_shares SET takedown_at = '2026-12-08T12:00:00.000Z' WHERE share_id = $1`,
              [published.shareId],
            ),
          );

          const takedownGlobalPull = yield* shares.pullCommentsForServer({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            afterSeq: 0,
            limit: 50,
          });
          expect(takedownGlobalPull.comments).toEqual([]);

          const takedownSharePull = yield* Effect.flip(
            shares.pullCommentsForServer({
              caller: ownerCaller,
              ownerUserId: "user_owner",
              afterSeq: 0,
              limit: 50,
              shareId: published.shareId,
            }),
          );
          expect(takedownSharePull._tag).toBe("ArtifactShareNotFoundError");

          const takedownReply = yield* Effect.flip(
            shares.pushOwnerReplyForServer({
              caller: ownerCaller,
              ownerUserId: "user_owner",
              shareId: published.shareId,
              payload: { parentCommentId: root2.id, body: "Blocked after takedown" },
            }),
          );
          expect(takedownReply._tag).toBe("ArtifactShareNotFoundError");

          const takedownResolve = yield* Effect.flip(
            shares.pushOwnerResolveForServer({
              caller: ownerCaller,
              ownerUserId: "user_owner",
              shareId: published.shareId,
              commentId: root2.id,
              resolved: true,
            }),
          );
          expect(takedownResolve._tag).toBe("ArtifactShareNotFoundError");

          const takedownModerate = yield* Effect.flip(
            shares.pushOwnerModerateForServer({
              caller: ownerCaller,
              ownerUserId: "user_owner",
              shareId: published.shareId,
              commentId: root2.id,
              action: "hide",
            }),
          );
          expect(takedownModerate._tag).toBe("ArtifactShareNotFoundError");

          // Revoke still succeeds on a taken-down share so owners can clean up.
          yield* shares.revoke({
            caller: ownerCaller,
            ownerUserId: "user_owner",
            shareId: published.shareId,
          });
        }).pipe(Effect.provide(shareLayer));

        // Verify HTTP route maps wrong-account share-specific pull to HTTP 403.
        const mockHttpPlatform = Layer.succeed(HttpPlatform.HttpPlatform, {
          platform: "node",
          compression: {
            algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
            compressResponse: (response) => Effect.succeed(response),
          },
          fileResponse: () => Effect.die("unused"),
          fileWebResponse: () => Effect.die("unused"),
        });
        const mockConfig = Layer.succeed(RelayConfiguration.RelayConfiguration, {
          relayIssuer: "https://relay.test",
          clerkJwtAudience: "t3code-relay",
        } as unknown as RelayConfiguration.RelayConfiguration["Service"]);
        const mockEnvAuth = Layer.succeed(RelayEnvironmentAuth, {
          environmentBearer: (httpEffect) =>
            httpEffect.pipe(
              Effect.provideService(RelayEnvironmentPrincipal, {
                environmentId: otherCaller.environmentId,
                environmentPublicKey: otherCaller.environmentPublicKey,
              }),
            ),
        });
        const forbiddenPullShares = Layer.mock(ArtifactShares.ArtifactShares, {
          resolveOwnerUserId: () => Effect.succeed("user_other"),
          pullCommentsForServer: () =>
            Effect.fail(
              new ArtifactShares.ArtifactShareForbiddenError({ reason: "owner_mismatch" }),
            ),
        });
        const serverDepsLayer = Layer.mergeAll(
          mockConfig,
          mockEnvAuth,
          NodeCrypto.layer,
          Layer.succeed(UserAdmission.UserAdmission, {
            check: () => Effect.succeed("allowed" as const),
            checkMany: (userIds) =>
              Effect.succeed(new Map(userIds.map((id) => [id, "allowed" as const]))),
          }),
          Layer.mock(AgentActivityPublisher.AgentActivityPublisher, {}),
          Layer.succeed(AgentActivityPublisher.AgentActivityPublishRateLimiter, {
            allow: () => Effect.succeed(true),
          }),
          Layer.mock(EnvironmentPublishSignatures.EnvironmentPublishSignatures, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HeldHooks.HeldHooks, {}),
        );
        const serverApp = yield* HttpApiBuilder.layer(
          HttpApi.make("RelayApi").add(RelayApi.groups.server),
        ).pipe(
          Layer.provide(
            layerServerApi.pipe(
              Layer.provide(
                Layer.mergeAll(
                  serverDepsLayer,
                  forbiddenPullShares,
                  RelayRateLimiter.layerAllowAll,
                ),
              ),
            ),
          ),
          Layer.provide([Etag.layerWeak, mockHttpPlatform]),
          HttpRouter.toHttpEffect,
          Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
          Effect.map((app) => app.pipe(Effect.provide(serverDepsLayer))),
        );
        const pull403 = yield* serverApp.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://relay.test/v1/server/shares/comments?shareId=share-owned-by-a", {
                method: "GET",
                headers: { authorization: "Bearer test-env-cred" },
              }),
            ),
          ),
        );
        expect(pull403.status).toBe(403);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ArtifactShareSyncNotifier disables HTTP redirects (302 not followed) and cancels response body without buffering",
    () =>
      Effect.gen(function* () {
        const { pgDrizzle, dbLayer } = yield* makePgliteTestDb;
        yield* Effect.promise(() =>
          pgDrizzle.insert(relayEnvironmentLinks).values({
            userId: "user_redir",
            environmentId: "env-redir",
            environmentPublicKey: "pub-redir",
            endpointHttpBaseUrl: "https://env-redir.t3.codes",
            endpointWsBaseUrl: "wss://env-redir.t3.codes/ws",
            endpointProviderKind: "cloudflare_tunnel",
            createdAt: "2026-12-08T00:00:00.000Z",
            updatedAt: "2026-12-08T00:00:00.000Z",
          }),
        );

        const observedCalls: Array<{
          readonly url: string;
          readonly redirect: RequestRedirect | undefined;
        }> = [];
        let bodyPulled = false;
        let bodyCancelled = false;

        const mockFetch: typeof globalThis.fetch = async (input, init) => {
          observedCalls.push({
            url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            redirect: init?.redirect,
          });
          const body = new ReadableStream<Uint8Array>(
            {
              pull() {
                bodyPulled = true;
                throw new Error("Sync-hint notifier must not buffer response body");
              },
              cancel() {
                bodyCancelled = true;
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(body, {
            status: 302,
            headers: { location: "https://evil.example.com/ssrf-target" },
          });
        };

        const mockConfig = Layer.succeed(RelayConfiguration.RelayConfiguration, {
          relayIssuer: "https://relay.test",
          managedEndpointBaseDomain: "t3.codes",
          legacyManagedEndpointBaseDomains: [],
        } as unknown as RelayConfiguration.RelayConfiguration["Service"]);
        const mockSigner = Layer.mock(CloudMintSigner.CloudMintSigner, {
          sign: () => Effect.succeed("signed-sync-hint-jwt"),
        });

        const notifierLayer = ArtifactShareSyncNotifier.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(mockConfig),
          Layer.provide(mockSigner),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            FetchHttpClient.layer.pipe(
              Layer.provide(Layer.succeed(FetchHttpClient.Fetch, mockFetch)),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const notifier = yield* ArtifactShareSyncNotifier.ArtifactShareSyncNotifier;
          yield* notifier.notify({
            ownerUserId: "user_redir",
            environmentId: "env-redir",
            environmentPublicKey: "pub-redir",
            shareId: "share-redir-1",
            latestSeq: 5,
          });
        }).pipe(Effect.provide(notifierLayer));

        expect(observedCalls).toEqual([
          {
            url: "https://env-redir.t3.codes/api/project-hub/shares/sync-hint",
            redirect: "manual",
          },
        ]);
        expect(bodyPulled).toBe(false);
        expect(bodyCancelled).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "supports element-anchored comments on HTML shares, rejects invalid/non-HTML element anchors, and inherits anchors on replies",
    () =>
      Effect.gen(function* () {
        const { dbLayer } = yield* makePgliteTestDb;
        const memoryR2 = SharedArtifactObjects.makeMemorySharedArtifactObjects();
        const identities = new Map<string, RelayShareIdentityAuth.ShareIdentityResult>([
          [
            "user_owner",
            {
              status: "active",
              userId: "user_owner",
              displayName: "Ben",
              verifiedEmails: new Set(["ben@b3hub.dev"]),
              verifiedDomains: new Set(["b3hub.dev"]),
            },
          ],
          [
            "user_reviewer",
            {
              status: "active",
              userId: "user_reviewer",
              displayName: "Dana",
              verifiedEmails: new Set(["dana@example.com"]),
              verifiedDomains: new Set(["example.com"]),
            },
          ],
        ]);
        const shareLayer = ArtifactShares.layer.pipe(
          Layer.provide(dbLayer),
          Layer.provide(memoryR2.layer),
          Layer.provide(
            Layer.succeed(RelayShareIdentityAuth.RelayShareIdentityAuth, {
              lookupUser: (userId) =>
                Effect.succeed(identities.get(userId) ?? { status: "blocked" as const }),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        const caller = { environmentId: "env-el-1", environmentPublicKey: "pub-el-1" };

        yield* Effect.gen(function* () {
          const shares = yield* ArtifactShares.ArtifactShares;

          const htmlShare = yield* shares.publish({
            caller,
            ownerUserId: "user_owner",
            payload: {
              sourceProjectHash: "proj-hash-el",
              sourceArtifactId: "art-html-1",
              slug: "prototype",
              title: "Interactive Prototype",
              kind: "html",
              mimeType: "text/html",
              summary: "HTML prototype",
              tags: [],
              ownerDisplayName: "Ben",
              accessMode: "public",
              defaultRole: "commenter",
              grants: [],
              publishedVersion: 2,
              content: "<html><body><button id='start'>Start</button></body></html>",
              contentEncoding: "utf8",
            },
          });

          const mdShare = yield* shares.publish({
            caller,
            ownerUserId: "user_owner",
            payload: {
              sourceProjectHash: "proj-hash-el",
              sourceArtifactId: "art-md-1",
              slug: "spec",
              title: "Markdown Spec",
              kind: "markdown",
              mimeType: "text/markdown",
              summary: "Spec",
              tags: [],
              ownerDisplayName: "Ben",
              accessMode: "public",
              defaultRole: "commenter",
              grants: [],
              publishedVersion: 1,
              content: "# Spec\n\nBody text.",
              contentEncoding: "utf8",
            },
          });

          // Valid element comment on HTML share normalizes offsets and context to 0 / "".
          const elementRoot = yield* shares.createCommentForViewer({
            token: htmlShare.shareToken,
            viewerUserId: "user_reviewer",
            payload: {
              anchorKind: "element",
              elementSelector: "#start",
              artifactVersion: 2,
              quote: "button “Start”",
              prefixContext: "should-be-cleared",
              suffixContext: "should-be-cleared",
              startOffset: 10,
              endOffset: 25,
              body: "Increase contrast on Start button",
            },
          });
          expect(elementRoot.anchorKind).toBe("element");
          expect(elementRoot.elementSelector).toBe("#start");
          expect(elementRoot.quote).toBe("button “Start”");
          expect(elementRoot.startOffset).toBe(0);
          expect(elementRoot.endOffset).toBe(0);
          expect(elementRoot.prefixContext).toBe("");
          expect(elementRoot.suffixContext).toBe("");

          // Document comment omits elementSelector even if supplied in payload.
          const docRoot = yield* shares.createCommentForViewer({
            token: htmlShare.shareToken,
            viewerUserId: "user_reviewer",
            payload: {
              anchorKind: "document",
              elementSelector: "#ignored",
              artifactVersion: 2,
              body: "Overall layout looks good",
            },
          });
          expect(docRoot.anchorKind).toBe("document");
          expect(docRoot.elementSelector).toBeUndefined();

          // External reply inherits parent anchorKind and elementSelector.
          const externalReply = yield* shares.createCommentForViewer({
            token: htmlShare.shareToken,
            viewerUserId: "user_reviewer",
            payload: {
              parentCommentId: elementRoot.id,
              body: "Especially in dark mode",
            },
          });
          expect(externalReply.anchorKind).toBe("element");
          expect(externalReply.elementSelector).toBe("#start");

          // Owner reply pushed from Hub inherits parent anchorKind and elementSelector.
          const ownerReply = yield* shares.pushOwnerReplyForServer({
            caller,
            ownerUserId: "user_owner",
            shareId: htmlShare.shareId,
            payload: {
              parentCommentId: elementRoot.id,
              body: "Will bump contrast in v3",
              authorDisplayName: "Ben",
            },
          });
          expect(ownerReply.anchorKind).toBe("element");
          expect(ownerReply.elementSelector).toBe("#start");

          // Public list and server sync pull both return elementSelector on element rows and omit it on document rows.
          const publicList = yield* shares.listCommentsForViewer({
            token: htmlShare.shareToken,
            viewerUserId: null,
          });
          const publicById = new Map(publicList.comments.map((c) => [c.id, c]));
          expect(publicById.get(elementRoot.id)?.elementSelector).toBe("#start");
          expect(publicById.get(externalReply.id)?.elementSelector).toBe("#start");
          expect(publicById.get(ownerReply.id)?.elementSelector).toBe("#start");
          expect("elementSelector" in (publicById.get(docRoot.id) ?? {})).toBe(false);

          const pulled = yield* shares.pullCommentsForServer({
            caller,
            ownerUserId: "user_owner",
            afterSeq: 0,
            limit: 50,
            shareId: htmlShare.shareId,
          });
          const pulledById = new Map(pulled.comments.map((c) => [c.id, c]));
          expect(pulledById.get(elementRoot.id)?.anchorKind).toBe("element");
          expect(pulledById.get(elementRoot.id)?.elementSelector).toBe("#start");
          expect(pulledById.get(ownerReply.id)?.anchorKind).toBe("element");
          expect(pulledById.get(ownerReply.id)?.elementSelector).toBe("#start");
          expect("elementSelector" in (pulledById.get(docRoot.id) ?? {})).toBe(false);

          // Non-HTML share rejects anchorKind: "element".
          const nonHtmlErr = yield* Effect.flip(
            shares.createCommentForViewer({
              token: mdShare.shareToken,
              viewerUserId: "user_reviewer",
              payload: {
                anchorKind: "element",
                elementSelector: "#start",
                artifactVersion: 1,
                quote: "button “Start”",
                body: "Invalid on markdown",
              },
            }),
          );
          expect(nonHtmlErr._tag).toBe("ArtifactShareValidationError");

          // Missing, whitespace, control-char, or empty-quote element selectors are rejected.
          for (const badPayload of [
            {
              anchorKind: "element" as const,
              artifactVersion: 2,
              quote: "button “Start”",
              body: "Missing selector",
            },
            {
              anchorKind: "element" as const,
              elementSelector: "   ",
              artifactVersion: 2,
              quote: "button “Start”",
              body: "Blank selector",
            },
            {
              anchorKind: "element" as const,
              elementSelector: "#start\n#evil",
              artifactVersion: 2,
              quote: "button “Start”",
              body: "Control char selector",
            },
            {
              anchorKind: "element" as const,
              elementSelector: "#start",
              artifactVersion: 2,
              quote: "   ",
              body: "Empty quote",
            },
            {
              anchorKind: "element" as const,
              elementSelector: "#start",
              artifactVersion: 2,
              quote: "x".repeat(241),
              body: "Overlong quote",
            },
          ]) {
            const err = yield* Effect.flip(
              shares.createCommentForViewer({
                token: htmlShare.shareToken,
                viewerUserId: "user_reviewer",
                payload: badPayload,
              }),
            );
            expect(err._tag).toBe("ArtifactShareValidationError");
          }
        }).pipe(Effect.provide(shareLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
