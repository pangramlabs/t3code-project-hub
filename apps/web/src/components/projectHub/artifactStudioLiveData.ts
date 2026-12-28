import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { artifactLiveDataMode } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { environmentPresentations } from "~/state/presentation";

import { isolatesSandboxedFrames, probeArtifactFrameEgressBlocked } from "./artifactFrameProbe";

const artifactFrameEgressBlockedAtom = Atom.make(
  Effect.promise(async () =>
    isolatesSandboxedFrames(navigator) ? probeArtifactFrameEgressBlocked() : false,
  ),
).pipe(Atom.keepAlive, Atom.withLabel("artifact-studio:frame-egress-blocked"));

/**
 * Whether Artifact Studio frames on this environment may receive live project data (Settings >
 * Labs). Auto needs a browser that isolates sandboxed frames, such as desktop Chromium, and the
 * frame probe to pass in it; unknown config counts as off. The
 * server refuses Studio dataset reads while the mode is off.
 */
export const artifactLiveDataEnabledAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const settings = get(environmentPresentations.serverConfigsAtom).get(environmentId)?.settings;
    if (settings === undefined) return false;
    const mode = artifactLiveDataMode(settings);
    if (mode !== "auto") return mode === "on";
    return AsyncResult.getOrElse(get(artifactFrameEgressBlockedAtom), () => false);
  }).pipe(Atom.withLabel(`artifact-studio:live-data:${environmentId}`)),
);
