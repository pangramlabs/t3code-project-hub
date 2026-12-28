import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayShareSyncHintProofPayload,
  RelayShareSyncHintRequest,
} from "@t3tools/contracts/relay";
import { normalizeRelayIssuer, RELAY_SHARE_SYNC_HINT_TYP } from "@t3tools/shared/relayJwt";
import { and, desc, eq, isNull } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as RelayConfiguration from "../Config.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as RelayDb from "../db.ts";
import { isAllowedManagedEndpointHostname } from "../deploymentConfig.ts";
import { withoutRedirects } from "../environments/EnvironmentConnector.ts";
import { relayEnvironmentLinks } from "../persistence/schema.ts";

const SYNC_HINT_TIMEOUT = Duration.millis(1_500);
const SYNC_HINT_JWT_TTL_SECONDS = 60;

export interface ArtifactShareSyncHintTarget {
  readonly ownerUserId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly shareId: string;
  readonly latestSeq: number;
}

export class ArtifactShareSyncNotifier extends Context.Service<
  ArtifactShareSyncNotifier,
  {
    readonly notify: (target: ArtifactShareSyncHintTarget) => Effect.Effect<void>;
  }
>()("t3code-relay/shares/ArtifactShareSyncNotifier") {}

export const layerNoop = Layer.succeed(ArtifactShareSyncNotifier, {
  notify: Effect.fn("ArtifactShareSyncNotifier.noop")(() => Effect.void),
});

function resolveManagedSyncHintUrl(
  rawBaseUrl: string,
  config: RelayConfiguration.RelayConfiguration["Service"],
): string | null {
  try {
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol !== "https:") return null;
    if (
      !config.managedEndpointBaseDomain ||
      !isAllowedManagedEndpointHostname(
        parsed.hostname,
        config.managedEndpointBaseDomain,
        config.legacyManagedEndpointBaseDomains,
      )
    ) {
      return null;
    }
    const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
    return `${base}/api/project-hub/shares/sync-hint`;
  } catch {
    return null;
  }
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const signer = yield* CloudMintSigner.CloudMintSigner;
  const random = yield* SecureRandom.SecureRandom;
  const httpClient = yield* HttpClient.HttpClient;

  const notify = Effect.fn("ArtifactShareSyncNotifier.notify")(function* (
    target: ArtifactShareSyncHintTarget,
  ) {
    yield* Effect.gen(function* () {
      const links = yield* db
        .select({
          endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
        })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.userId, target.ownerUserId),
            eq(relayEnvironmentLinks.environmentId, target.environmentId),
            eq(relayEnvironmentLinks.environmentPublicKey, target.environmentPublicKey),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .orderBy(desc(relayEnvironmentLinks.updatedAt))
        .limit(1);

      const link = links[0];
      if (!link || link.endpointProviderKind === "manual") {
        return;
      }

      const url = resolveManagedSyncHintUrl(link.endpointHttpBaseUrl, config);
      if (url === null) {
        return;
      }

      const now = yield* DateTime.now;
      const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
      const jti = yield* random.uuidV4();
      const claims: RelayShareSyncHintProofPayload = {
        iss: normalizeRelayIssuer(config.relayIssuer),
        aud: `t3-env:${target.environmentId}`,
        sub: target.ownerUserId,
        jti,
        iat: nowSeconds,
        exp: nowSeconds + SYNC_HINT_JWT_TTL_SECONDS,
        environmentId: EnvironmentId.make(target.environmentId),
        shareId: target.shareId,
        latestSeq: target.latestSeq,
      };
      const proof = yield* signer.sign({
        typ: RELAY_SHARE_SYNC_HINT_TYP,
        payload: claims,
      });

      const body: RelayShareSyncHintRequest = {
        shareId: target.shareId,
        latestSeq: target.latestSeq,
        proof,
      };

      const request = yield* HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJson(body));
      const response = yield* withoutRedirects(httpClient.execute(request));
      const webResponse = HttpClientResponse.toWeb(response);
      if (Option.isSome(webResponse)) {
        yield* Effect.promise(
          () => webResponse.value.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
        );
      } else {
        yield* response.stream.pipe(Stream.take(0), Stream.runDrain, Effect.ignore);
      }
    }).pipe(
      Effect.timeout(SYNC_HINT_TIMEOUT),
      Effect.catchCause((cause) =>
        Effect.logDebug("Best-effort artifact share sync-hint nudge did not complete", {
          shareId: target.shareId,
          environmentId: EnvironmentId.make(target.environmentId),
          cause,
        }),
      ),
    );
  });

  return ArtifactShareSyncNotifier.of({ notify });
});

export const layer = Layer.effect(ArtifactShareSyncNotifier, make);
