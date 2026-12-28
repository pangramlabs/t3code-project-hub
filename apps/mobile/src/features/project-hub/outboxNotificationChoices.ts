import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectOutboxMessage } from "@t3tools/contracts/projectHub";
import {
  clipRelayHeadline,
  coordinatorRelayThreadTitle,
  MAX_RELAY_SUMMARY_TEXT_LENGTH,
  relayChoiceNotificationBody,
  truncateRelayText,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import type * as Notifications from "expo-notifications";
import type { NotificationAction } from "expo-notifications";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { formatEnvironmentQueryError } from "../../state/query";
import {
  encodeProjectHubDeepLink,
  extractAgentNotificationDeepLink,
} from "../agent-awareness/notificationPayload";

/** Remote-push categories are static, so the buttons are letters the body spells out. */
const CHOICE_LETTERS = ["A", "B", "C", "D"] as const;
const CHOICE_ACTION_PREFIX = "hub-choice-option-";
const CHOICE_ACTION_PATTERN = /^hub-choice-option-([0-3])$/;

export interface HubChoiceCategory {
  readonly identifier: string;
  readonly actions: ReadonlyArray<NotificationAction>;
}

/** The relay's `hub-choice-<n>` categories, one per option count it sends. */
export function hubChoiceCategories(): ReadonlyArray<HubChoiceCategory> {
  return [2, 3, 4].map((count) => ({
    identifier: `hub-choice-${count}`,
    actions: CHOICE_LETTERS.slice(0, count).map((letter, index) => ({
      identifier: `${CHOICE_ACTION_PREFIX}${index}`,
      buttonTitle: letter,
      // Answering needs a live session, so a tap opens the app.
      options: { opensAppToForeground: true },
    })),
  }));
}

export function registerHubChoiceCategories(
  notifications: Pick<typeof Notifications, "setNotificationCategoryAsync">,
  platformOs: string,
): Promise<void> {
  // Android pushes are drawn by the app's own FCM handler, which shows no buttons.
  if (platformOs !== "ios") return Promise.resolve();
  return Promise.all(
    hubChoiceCategories().map((category) =>
      notifications.setNotificationCategoryAsync(category.identifier, [...category.actions]),
    ),
  ).then(
    () => undefined,
    (cause: unknown) => console.warn("Could not register Outbox notification buttons", cause),
  );
}

export interface OutboxNotificationChoice {
  /** The environment the relay authenticated as the push's publisher; the tap also opened it. */
  readonly environmentId: string;
  readonly projectId: string;
  readonly messageId: string;
  readonly optionId: string;
  readonly expectedRevision: number;
  /** Every button's option id, in letter order. */
  readonly actionIds: ReadonlyArray<string>;
  /** The alert text the user saw, which the push sender chose. */
  readonly shownTitle: string;
  readonly shownBody: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/**
 * The Outbox answer a lettered button tap asks for, or null for any other tap. The relay stamps
 * `outboxEnvironmentId` from the publisher's credential; a push whose routing or deep link names
 * another environment or project only opens the app.
 */
export function outboxChoiceFromResponse(response: unknown): OutboxNotificationChoice | null {
  if (!isRecord(response) || typeof response.actionIdentifier !== "string") return null;
  const match = CHOICE_ACTION_PATTERN.exec(response.actionIdentifier);
  if (match === null) return null;
  const index = Number(match[1]);
  const notification = response.notification;
  const request = isRecord(notification) ? notification.request : undefined;
  const content = isRecord(request) ? request.content : undefined;
  const data = isRecord(content) ? content.data : undefined;
  if (!isRecord(content) || !isRecord(data) || !Array.isArray(data.actionIds)) return null;
  const actionIds: ReadonlyArray<unknown> = data.actionIds;
  const optionId = actionIds[index];
  const revision = data.outboxRevision;
  if (
    !nonEmptyString(data.outboxEnvironmentId) ||
    data.environmentId !== data.outboxEnvironmentId ||
    !nonEmptyString(data.projectId) ||
    !nonEmptyString(data.outboxId) ||
    !nonEmptyString(optionId) ||
    !actionIds.every(nonEmptyString) ||
    typeof content.title !== "string" ||
    typeof content.body !== "string" ||
    typeof revision !== "number" ||
    !Number.isInteger(revision) ||
    revision < 0 ||
    extractAgentNotificationDeepLink(response) !==
      encodeProjectHubDeepLink({
        environmentId: data.outboxEnvironmentId,
        projectId: data.projectId,
      })
  ) {
    return null;
  }
  return {
    environmentId: data.outboxEnvironmentId,
    projectId: data.projectId,
    messageId: data.outboxId,
    optionId,
    expectedRevision: revision,
    actionIds,
    shownTitle: content.title,
    shownBody: content.body,
  };
}

/**
 * Whether the phone saved this environment from T3 Connect, which links an id only to the host
 * whose key the relay authenticated. A local pairing that merely claims the same id does not count.
 */
export function isRelayLinkedEnvironment(
  catalog: EnvironmentCatalogState,
  environmentId: string,
): boolean {
  const entry = catalog.entries.get(EnvironmentId.make(environmentId));
  return (
    entry !== undefined &&
    entry.enabled &&
    entry.unsupportedReason === undefined &&
    hasRelayRoute(entry)
  );
}

/** What the tapped question's host itself reports, read over the phone's own session. */
export interface OutboxChoiceHostView {
  readonly projectTitle: string;
  /** Null when the host has no Project Hub to read. */
  readonly outbox: ReadonlyArray<ProjectOutboxMessage> | null;
  /** Older hosts drop `expectedRevision` and would overwrite an answer given meanwhile. */
  readonly guardsAnswerRevision: boolean;
}

export type OutboxChoiceCheck = "match" | "answered" | "missing" | "mismatch" | "outdated";

/**
 * Whether the alert the user tapped is exactly this host's open question, letters included. The
 * push sender chooses both the alert text and the target, so only a match may answer in one tap.
 */
export function checkOutboxChoice(
  choice: OutboxNotificationChoice,
  host: OutboxChoiceHostView,
): OutboxChoiceCheck {
  if (host.outbox === null) return "mismatch";
  if (!host.guardsAnswerRevision) return "outdated";
  const message = host.outbox.find((item) => item.id === choice.messageId);
  if (
    message === undefined ||
    message.projectId !== choice.projectId ||
    message.status === "dismissed"
  ) {
    return "missing";
  }
  if (message.answer != null) return "answered";
  const options = message.options ?? [];
  const shownTitle = truncateRelayText(
    coordinatorRelayThreadTitle(host.projectTitle),
    MAX_RELAY_SUMMARY_TEXT_LENGTH,
  );
  const shownBody = relayChoiceNotificationBody(
    clipRelayHeadline(message.title, ""),
    options.map((option) => option.label),
  );
  return options.length === choice.actionIds.length &&
    options.every((option, index) => option.id === choice.actionIds[index]) &&
    choice.shownTitle === shownTitle &&
    choice.shownBody === shownBody
    ? "match"
    : "mismatch";
}

function staleAnswerCode(cause: Cause.Cause<unknown>): "conflict" | "not_found" | null {
  const error = Cause.squash(cause);
  return isRecord(error) &&
    error._tag === "ProjectHubRequestError" &&
    (error.code === "conflict" || error.code === "not_found")
    ? error.code
    : null;
}

/**
 * Sends a lettered button's answer once its host confirms the alert showed its open question.
 * Success shows nothing: the tap opened the Hub, where the question now reads as answered.
 */
export async function answerOutboxNotificationChoice(input: {
  readonly choice: OutboxNotificationChoice;
  /** Whether the phone saved this environment from T3 Connect; any other push only opens the app. */
  readonly isRelayLinked: (environmentId: string) => Promise<boolean>;
  /** Null when the host did not connect in time. */
  readonly loadHost: (choice: OutboxNotificationChoice) => Promise<OutboxChoiceHostView | null>;
  readonly answer: (
    choice: OutboxNotificationChoice,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly alert: (title: string, message: string) => void;
  readonly resolveMessage?: MessageResolver;
}): Promise<"answered" | "stale" | "unverified" | "unlinked" | "failed"> {
  const resolve = input.resolveMessage ?? m;
  const failedTitle = resolve(msg("Could not send your answer"));
  const alertAnswered = () =>
    input.alert(
      resolve(msg("Question already answered")),
      resolve(
        msg("This question changed after the notification was sent, so your tap was not applied."),
      ),
    );
  const alertMissing = () =>
    input.alert(
      resolve(msg("Question no longer available")),
      resolve(msg("This question was removed before your tap, so nothing was sent.")),
    );
  if (!(await input.isRelayLinked(input.choice.environmentId))) return "unlinked";
  const host = await input.loadHost(input.choice);
  if (host === null) {
    input.alert(
      failedTitle,
      resolve(msg("This environment did not connect. Answer the question in the Outbox instead.")),
    );
    return "failed";
  }
  switch (checkOutboxChoice(input.choice, host)) {
    case "answered":
      alertAnswered();
      return "stale";
    case "missing":
      alertMissing();
      return "stale";
    case "mismatch":
      input.alert(
        resolve(msg("Check this question in the app")),
        resolve(
          msg(
            "This alert did not match the question on its host, so your tap was not applied. Answer it in the Outbox.",
          ),
        ),
      );
      return "unverified";
    case "outdated":
      input.alert(
        resolve(msg("Check this question in the app")),
        resolve(
          msg(
            "This environment needs an update to answer from a notification. Answer it in the Outbox.",
          ),
        ),
      );
      return "unverified";
    case "match":
      break;
  }
  const result = await input.answer(input.choice);
  if (result._tag === "Success") return "answered";
  const stale = staleAnswerCode(result.cause);
  if (stale !== null) {
    if (stale === "conflict") alertAnswered();
    else alertMissing();
    return "stale";
  }
  input.alert(failedTitle, formatEnvironmentQueryError(result.cause, resolve));
  return "failed";
}
