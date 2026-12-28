import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react";
import { CircleAlertIcon } from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { isWindowsPlatform } from "../lib/utils";
import { environmentSummaries } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "../threadNotifications";
import {
  createProjectHubUrgentNotificationGate,
  projectHubOutboxNotificationTag,
  type ProjectHubUrgentDelivery,
} from "./ProjectHubNotificationCoordinator.logic";
import { requestProjectHubTabFocus } from "./projectHub/projectHubUtils";
import { toastManager } from "./ui/toast";

/**
 * Watches Project Hub summaries across connected environments and surfaces newly delivered
 * `urgent` and `attention` outbox messages via in-app toasts, notification sound, and native
 * desktop/web Notifications (deduped per message ID across reconnects). An alert closes once its
 * message is read or answered anywhere.
 */
export function startProjectHubNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const gate = createProjectHubUrgentNotificationGate();
  const watched = new Map<EnvironmentId, () => void>();
  const openNotifications = new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly notification: Notification;
    }
  >();
  type ToastId = ReturnType<typeof toastManager.add>;
  const openToasts = new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly toastId: ToastId;
    }
  >();

  const forgetToast = (tag: string, toastId: ToastId) => {
    if (openToasts.get(tag)?.toastId === toastId) openToasts.delete(tag);
  };

  const closeToasts = (
    shouldClose: (entry: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }) => boolean,
  ) => {
    for (const [tag, entry] of openToasts) {
      if (!shouldClose(entry)) continue;
      toastManager.close(entry.toastId);
      openToasts.delete(tag);
    }
  };

  const closeOpenNotifications = (
    shouldClose: (entry: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }) => boolean = () => true,
  ) => {
    for (const [tag, entry] of openNotifications) {
      if (!shouldClose(entry)) continue;
      entry.notification.close();
      openNotifications.delete(tag);
    }
  };

  const resolveProjectTitle = (environmentId: EnvironmentId, projectId: ProjectId): string => {
    const shell = registry.get(environmentShell.stateValueAtom(environmentId));
    if (shell.status === "live" && Option.isSome(shell.snapshot)) {
      const project = shell.snapshot.value.projects.find((item) => item.id === projectId);
      if (project?.title) return project.title;
    }
    return projectId;
  };

  const activeProjectHub = (): {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null => {
    const match = router.state.matches.at(-1);
    if (match?.routeId !== "/_chat/project-hub/$environmentId/$projectId") return null;
    const params = (match.params ?? {}) as {
      environmentId?: EnvironmentId;
      projectId?: ProjectId;
    };
    if (!params.environmentId || !params.projectId) return null;
    return { environmentId: params.environmentId, projectId: params.projectId };
  };

  const isViewingProjectHub = (environmentId: EnvironmentId, projectId: ProjectId): boolean => {
    const active = activeProjectHub();
    return active?.environmentId === environmentId && active.projectId === projectId;
  };

  const closeActiveHubAlerts = () => {
    const active = activeProjectHub();
    if (active === null) return;
    const matchesActive = (entry: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }) => entry.environmentId === active.environmentId && entry.projectId === active.projectId;
    closeToasts(matchesActive);
    closeOpenNotifications(matchesActive);
  };

  const retire = ({ environmentId, alert }: ProjectHubUrgentDelivery) => {
    const tag = projectHubOutboxNotificationTag(environmentId, alert.id);
    const toast = openToasts.get(tag);
    if (toast) {
      toastManager.close(toast.toastId);
      openToasts.delete(tag);
    }
    const notification = openNotifications.get(tag);
    if (notification) {
      notification.notification.close();
      openNotifications.delete(tag);
    }
  };

  const present = ({
    environmentId,
    projectId,
    alert,
    level,
    overflow,
  }: ProjectHubUrgentDelivery) => {
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const projectTitle = resolveProjectTitle(environmentId, projectId);
    const headline = overflow ? projectTitle : `${projectTitle}: ${alert.title}`;
    const isUrgent = level === "urgent";
    const body =
      alert.body || (isUrgent ? m(msg("Urgent project alert")) : m(msg("Needs attention")));
    const tag = projectHubOutboxNotificationTag(environmentId, alert.id);
    const openHubOutbox = () => {
      requestProjectHubTabFocus(registry, {
        environmentId,
        projectId,
        tab: "inbox",
      });
      void router.navigate({
        to: "/project-hub/$environmentId/$projectId",
        params: { environmentId, projectId },
        search: { tab: "inbox" },
      });
    };

    if (hasNotificationSound(mode)) {
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }

    const looking = document.visibilityState === "visible" && document.hasFocus();
    if (inAppNotificationsEnabled && looking && !isViewingProjectHub(environmentId, projectId)) {
      const replaced = openToasts.get(tag);
      if (replaced) toastManager.close(replaced.toastId);
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(tag, toastId),
        type: isUrgent ? "error" : "warning",
        title: headline,
        description: body,
        data: {
          hideCopyButton: true,
          ...(isUrgent
            ? {
                leadingIcon: (
                  <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
                ),
              }
            : {}),
        },
        actionProps: {
          children: m(msg("Open Project Hub")),
          onClick: () => {
            toastManager.close(toastId);
            openHubOutbox();
          },
        },
      });
      openToasts.set(tag, { environmentId, projectId, toastId });
      return;
    }

    if (
      !hasDesktopNotifications(mode) ||
      looking ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }

    try {
      openNotifications.get(tag)?.notification.close();
      const notification = new Notification(headline, {
        body,
        tag,
        silent: true,
        requireInteraction: isWindowsPlatform(navigator.platform),
      });
      openNotifications.set(tag, { environmentId, projectId, notification });
      notification.addEventListener("close", () => {
        if (openNotifications.get(tag)?.notification === notification) {
          openNotifications.delete(tag);
        }
      });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        openHubOutbox();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): (() => void) => {
    const atom = serverEnvironment.projectHubSummariesLive({ environmentId, input: {} });
    return registry.subscribe(
      atom,
      (result) => {
        const snapshot = AsyncResult.getOrElse(result, () => null);
        if (snapshot === null) return;
        const { delivered, retired } = gate.observe(environmentId, snapshot.summaries);
        for (const delivery of retired) retire(delivery);
        for (const delivery of delivered) present(delivery);
      },
      { immediate: true },
    );
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!inAppNotificationsEnabled) closeToasts(() => true);
    if (!hasDesktopNotifications(notificationMode)) closeOpenNotifications();
    const connectedIds = enabled
      ? registry.get(environmentSummaries.connectedEnvironmentIdsAtom)
      : [];
    const activeIds = new Set(connectedIds);

    closeToasts((entry) => !activeIds.has(entry.environmentId));
    closeOpenNotifications((entry) => !activeIds.has(entry.environmentId));

    for (const [environmentId, unsubscribe] of watched) {
      if (activeIds.has(environmentId)) continue;
      unsubscribe();
      watched.delete(environmentId);
      gate.disconnect(environmentId);
    }
    for (const environmentId of connectedIds) {
      if (!watched.has(environmentId)) {
        watched.set(environmentId, watchEnvironment(environmentId));
      }
    }
  };

  const clearOnWindowFocus = () => closeOpenNotifications();
  const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearOnWindowFocus);
  window.addEventListener("focus", clearOnWindowFocus);
  const unsubscribeRoute = router.subscribe("onResolved", closeActiveHubAlerts);
  const unsubscribeSettings = subscribeClientSettings(syncEnvironments);
  const unsubscribeConnectedEnvironmentIds = registry.subscribe(
    environmentSummaries.connectedEnvironmentIdsAtom,
    syncEnvironments,
  );
  syncEnvironments();

  return () => {
    unsubscribeBadgeClear?.();
    window.removeEventListener("focus", clearOnWindowFocus);
    unsubscribeRoute();
    unsubscribeSettings();
    unsubscribeConnectedEnvironmentIds();
    for (const unsubscribe of watched.values()) unsubscribe();
    watched.clear();
    closeOpenNotifications();
    closeToasts(() => true);
    gate.clear();
  };
}
