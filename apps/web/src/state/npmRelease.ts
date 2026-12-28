import { type ServerConfig, ServerNpmReleaseError } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

import { environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";

const isServerNpmReleaseError = Schema.is(ServerNpmReleaseError);

function unsupportedLookup(config: ServerConfig | null): ServerNpmReleaseError | null {
  if (config === null) {
    return new ServerNpmReleaseError({
      reason: msg("Connect to this server to check releases."),
    });
  }
  return config.environment.capabilities.npmReleaseLookup === true
    ? null
    : new ServerNpmReleaseError({
        reason: msg(
          "This server does not support registry lookups. Update it before switching tracks.",
        ),
      });
}

export function npmReleaseFailureMessage(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver = mSource,
): string {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  return isServerNpmReleaseError(error)
    ? new ServerNpmReleaseError({ reason: resolve(error.reason) }).message
    : resolve(
        msg(
          "Could not check this environment's npm registry. Check the connection and registry settings.",
        ),
      );
}

/** The server that answers release lookups. */
const lookupEnvironmentIdAtom = Atom.make((get) => {
  const primary = get(primaryEnvironmentIdAtom);
  // With the desktop's local server turned off there is no primary, so a connected server answers.
  const candidates =
    primary === null ? get(environmentSummaries.connectedEnvironmentIdsAtom) : [primary];
  return (
    candidates.find(
      (id) => unsupportedLookup(get(serverEnvironment.configValueAtom(id))) === null,
    ) ?? candidates[0]
  );
}).pipe(Atom.withLabel("npm-release:environment"));

/** Where that server looks up releases: a fork's GitHub repository, or undefined for npm. */
export const releaseLookupRepositoryAtom = Atom.make((get) => {
  const environmentId = get(lookupEnvironmentIdAtom);
  return environmentId === undefined
    ? undefined
    : (get(serverEnvironment.configValueAtom(environmentId))?.environment.releaseRepository ??
        undefined);
}).pipe(Atom.withLabel("npm-release:repository"));

export const npmReleaseAtom = Atom.family((spec: string) =>
  Atom.make((get) => {
    const environmentId = get(lookupEnvironmentIdAtom);
    if (environmentId === undefined) {
      return Effect.fail(
        new ServerNpmReleaseError({ reason: msg("Connect to a server to check releases.") }),
      );
    }
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const unsupported = unsupportedLookup(config);
    if (unsupported !== null) return Effect.fail(unsupported);
    // The release exists only where the answering server installs from; other servers may not.
    const releaseRepository = config?.environment.releaseRepository;
    return get.result(serverEnvironment.npmRelease({ environmentId, input: { spec } })).pipe(
      Effect.map((release) =>
        release === null
          ? null
          : {
              version: release.version,
              databaseMigration: release.databaseMigration,
              ...(releaseRepository === undefined ? {} : { releaseRepository }),
            },
      ),
    );
  }).pipe(Atom.withLabel(`npm-release:${spec}`)),
);
