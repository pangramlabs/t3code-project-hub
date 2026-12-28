import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  cliReleaseRepositoryOf,
  cliReleasesPageUrl,
} from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m } from "../../i18n/messages.ts";
import { newerRelease, Release, releasesFromFeed } from "./environmentUpdate.logic.ts";

export class ReleaseNotFoundError extends Schema.TaggedError<ReleaseNotFoundError>()(
  "ReleaseNotFoundError",
  { channel: Schema.String },
) {
  override get message() {
    return m(msg`No ${{ channel: this.channel }} release was found.`);
  }
}

const get = (url: string, accept: string) =>
  HttpClient.get(url, { headers: { Accept: accept } }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
  );

export interface EnvironmentUpdateQuery {
  readonly serverVersion: string;
  readonly releaseRepository?: string | undefined;
}

/**
 * The RN app's release lookup: public release pages first, which avoid the anonymous API quota
 * shared by devices on one network, then the API index when the feed holds no release on the channel.
 */
const findEnvironmentUpdate = Effect.fn("NitroSettings.findEnvironmentUpdate")(function* (
  server: EnvironmentUpdateQuery,
) {
  const currentVersion = server.serverVersion;
  const repository = cliReleaseRepositoryOf(server.releaseRepository);
  const releasesPage = cliReleasesPageUrl(repository);
  const stable = cliReleaseChannelOf(currentVersion) === "stable";
  const first = stable
    ? [
        yield* get(`${releasesPage}/latest`, "application/json").pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
        ),
      ]
    : releasesFromFeed(
        yield* get(`${releasesPage}.atom`, "application/atom+xml").pipe(
          Effect.flatMap((response) => response.text),
        ),
      );
  let result = newerRelease(currentVersion, first);
  for (let page = 1; result === undefined; page++) {
    const releases = yield* get(
      cliReleaseIndexPageUrl(page, repository),
      "application/vnd.github+json",
    ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(Release))));
    result = newerRelease(currentVersion, releases);
    if (releases.length < 100) break;
  }
  if (result === undefined) {
    return yield* new ReleaseNotFoundError({ channel: cliReleaseChannelOf(currentVersion) });
  }
  return result;
});

export const checkEnvironmentUpdate = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:settings:check-environment-update",
  concurrency: {
    mode: "singleFlight",
    key: (server: EnvironmentUpdateQuery) =>
      `${cliReleaseRepositoryOf(server.releaseRepository)}:${server.serverVersion}`,
  },
  execute: (server: EnvironmentUpdateQuery) =>
    findEnvironmentUpdate(server).pipe(Effect.timeout("20 seconds")),
});
