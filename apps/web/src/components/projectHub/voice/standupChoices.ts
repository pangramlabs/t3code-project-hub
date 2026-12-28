import { serverEnvironment } from "../../../state/server";
import * as Atom from "effect/reactivity/Atom";
import { environmentPresentations } from "../../../state/presentation";
import { hubDiscoveryAtom } from "../hubDiscovery";
export const standupChoicesAtom = Atom.make((get) => {
  const choices = get(hubDiscoveryAtom).hubs.flatMap(({ project, summary }) => {
    const environmentId = project.environmentId;
    const env = get(environmentPresentations.presentationAtom(environmentId));
    if (
      !env?.serverConfig?.environment.capabilities.projectHubStandupV1 ||
      !get(serverEnvironment.projectHubVoiceOpen.permissionAtom(environmentId)) ||
      env.connection.phase !== "connected" ||
      !summary.coordinatorThreadId
    )
      return [];
    return [
      {
        hubRef: {
          environmentId,
          projectId: project.id,
          coordinatorThreadId: summary.coordinatorThreadId,
        },
        hubName: project.title,
        goal: summary.goal,
        environmentLabel: env.entry.target.label,
      },
    ];
  });
  return choices.filter((c) =>
    choices.some((d) => d !== c && d.hubRef.environmentId === c.hubRef.environmentId),
  );
});
