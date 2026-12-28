import * as Notifications from "expo-notifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import {
  createExpoLocalNotificationAdapter,
  startProjectHubNotificationCoordinator,
  type ProjectHubLocalNotificationAdapter,
} from "./projectHubNotifications.logic";

/**
 * Watches connected environments advertising `capabilities.projectHub === true` and presents
 * local iOS/Android notifications for newly delivered urgent Project Hub outbox alerts,
 * dismissing them automatically on acknowledge or disconnect.
 */
export function installProjectHubNotifications(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
  adapter: ProjectHubLocalNotificationAdapter = createExpoLocalNotificationAdapter({
    notifications: Notifications,
    platformOs: Platform.OS,
  }),
): () => void {
  return startProjectHubNotificationCoordinator({
    getConnectedEnvironmentIds: () => registry.get(connectedEnvironmentIdsAtom),
    getServerConfigs: () => registry.get(environmentServerConfigsAtom),
    subscribeTopology: (onChange) => {
      const unsubscribeConnected = registry.subscribe(connectedEnvironmentIdsAtom, onChange);
      const unsubscribeConfigs = registry.subscribe(environmentServerConfigsAtom, onChange);
      return () => {
        unsubscribeConnected();
        unsubscribeConfigs();
      };
    },
    subscribeSummaries: (environmentId, onSummaries) => {
      const atom = serverEnvironment.projectHubSummariesLive({ environmentId, input: {} });
      return registry.subscribe(
        atom,
        (result) => {
          const snapshot = AsyncResult.getOrElse(result, () => null);
          if (snapshot === null) return;
          onSummaries(snapshot.summaries);
        },
        { immediate: true },
      );
    },
    resolveProjectTitle: (environmentId, projectId) => {
      const project = registry.get(environmentProjects.projectAtom({ environmentId, projectId }));
      return project?.title ?? String(projectId);
    },
    adapter,
  });
}
