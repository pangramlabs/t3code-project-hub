import { useAtomValue } from "@effect/atom-react";
import type { ProjectHubCallActionState } from "@t3tools/client-runtime/project-hub-call-actions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { serverEnvironment } from "../../../state/server";

export interface MobileActionStripProps {
  readonly environmentId: EnvironmentId;
  readonly hubName: string;
  readonly action: ProjectHubCallActionState;
  readonly onConfirm: (proposalId: string) => void;
  readonly onDismiss: (proposalId: string) => void;
  readonly onUndoDismiss: (proposalId: string) => void;
  readonly onReviewInHub: () => void;
}

function StatusPill(props: {
  readonly tone: "neutral" | "primary" | "warning" | "danger";
  readonly label: string;
  readonly testID?: string;
}) {
  const containerClassName =
    props.tone === "primary"
      ? "border-border bg-primary"
      : props.tone === "warning"
        ? "border-warning-border bg-warning"
        : props.tone === "danger"
          ? "border-danger-border bg-danger"
          : "border-border bg-subtle";
  const textClassName =
    props.tone === "primary"
      ? "text-primary-foreground"
      : props.tone === "warning"
        ? "text-warning-foreground"
        : props.tone === "danger"
          ? "text-danger-foreground"
          : "text-foreground-muted";

  return (
    <View testID={props.testID} className={`rounded-full border px-2 py-0.5 ${containerClassName}`}>
      <Text textRole="micro" className={`font-t3-semibold ${textClassName}`}>
        {props.label}
      </Text>
    </View>
  );
}

export function ActionStrip({
  environmentId,
  hubName,
  action,
  onConfirm,
  onDismiss,
  onUndoDismiss,
  onReviewInHub,
}: MobileActionStripProps) {
  const gt = useGT();
  const canConfirm = useAtomValue(
    serverEnvironment.projectHubVoiceConfirm.permissionAtom(environmentId),
  );

  if (action.kind === "empty") {
    return null;
  }

  const proposal = action.proposal;
  const isOutboxAnswer = proposal.action.kind === "outbox_answer";

  const statusBadge =
    action.kind === "staged" && action.locked ? (
      <StatusPill tone="warning" label={gt`Unlock to confirm`} testID="mobile-call-action-status" />
    ) : action.kind === "confirming" ? (
      <StatusPill tone="neutral" label={gt`Confirming…`} testID="mobile-call-action-status" />
    ) : action.kind === "confirmed" ? (
      <StatusPill
        tone={action.receipt.status === "started" ? "primary" : "neutral"}
        label={action.receipt.status === "started" ? gt`Started` : gt`Queued`}
        testID="mobile-call-action-status"
      />
    ) : action.kind === "dismissed" ? (
      <StatusPill tone="neutral" label={gt`Dismissed`} testID="mobile-call-action-status" />
    ) : action.kind === "expired" ? (
      <StatusPill
        tone="warning"
        label={
          action.reason === "rotated"
            ? gt`Coordinator rotated`
            : action.reason === "revoked"
              ? gt`Access revoked`
              : action.reason === "superseded"
                ? gt`Out of date`
                : gt`Expired`
        }
        testID="mobile-call-action-status"
      />
    ) : action.kind === "uncertain" ? (
      <StatusPill tone="warning" label={gt`Check in Hub`} testID="mobile-call-action-status" />
    ) : action.kind === "failed" ? (
      <StatusPill tone="danger" label={gt`Failed`} testID="mobile-call-action-status" />
    ) : null;

  return (
    <View
      testID="mobile-call-action-strip"
      accessibilityLabel={gt`Proposed Coordinator action`}
      className="gap-2.5 rounded-xl border border-border bg-card px-3.5 py-3"
    >
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <View
            testID="mobile-call-action-hub-badge"
            className="rounded-full border border-border-subtle bg-subtle px-2 py-0.5"
          >
            <Text textRole="micro" numberOfLines={1} className="font-t3-semibold text-foreground">
              {hubName}
            </Text>
          </View>
          <Text
            textRole="caption"
            numberOfLines={1}
            className="min-w-0 flex-1 text-foreground-muted"
          >
            {isOutboxAnswer ? <T>Inbox reply</T> : <T>Coordinator action</T>}
          </Text>
        </View>
        {statusBadge}
      </View>

      {proposal.action.kind === "send" ? (
        <ScrollView className="max-h-32" nestedScrollEnabled>
          <Text testID="mobile-call-action-summary" textRole="body" className="text-foreground">
            {proposal.action.text}
          </Text>
        </ScrollView>
      ) : (
        <View className="gap-1.5">
          <Text
            testID="mobile-call-action-summary"
            textRole="caption"
            className="text-foreground-muted"
          >
            {proposal.summary}
          </Text>
          {(proposal.answerLabel ?? proposal.action.customText) !== undefined ? (
            <ScrollView
              testID="mobile-call-action-answer-label"
              className="max-h-28 rounded-lg border border-border-subtle bg-subtle px-2.5 py-2"
              nestedScrollEnabled
            >
              <Text
                testID="mobile-call-action-payload"
                textRole="body"
                className="font-t3-medium text-foreground"
              >
                {proposal.answerLabel ?? proposal.action.customText}
              </Text>
            </ScrollView>
          ) : null}
        </View>
      )}

      {action.kind === "staged" && !canConfirm ? (
        <Text
          testID="mobile-call-action-permission-notice"
          textRole="caption"
          className="text-foreground-muted"
        >
          <T>You don’t have permission to confirm Hub actions on this environment.</T>
        </Text>
      ) : null}

      {action.kind === "uncertain" ? (
        <Text
          testID="mobile-call-action-uncertain"
          textRole="caption"
          className="text-warning-foreground"
        >
          <T>Connection dropped before a receipt arrived. Check the Hub before trying again.</T>
        </Text>
      ) : null}

      {action.kind === "failed" ? (
        <Text
          testID="mobile-call-action-error"
          textRole="caption"
          className="text-danger-foreground"
        >
          {action.message}
        </Text>
      ) : null}

      <View className="flex-row flex-wrap items-center gap-2">
        {action.kind === "staged" ? (
          <>
            <Button
              label={gt`Confirm`}
              icon="checkmark"
              tone="primary"
              size="compact"
              disabled={!canConfirm || action.locked}
              onPress={() => onConfirm(proposal.proposalId)}
            />
            <Button
              label={gt`Dismiss`}
              icon="xmark"
              tone="secondary"
              size="compact"
              onPress={() => onDismiss(proposal.proposalId)}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Review in Hub`}
              onPress={onReviewInHub}
              className="min-h-10 flex-row items-center gap-1 rounded-full px-3 active:opacity-70"
            >
              <SymbolView
                name="arrow.up.right"
                size={14}
                tintColorClassName="accent-primary-text"
              />
              <Text textRole="caption" className="font-t3-semibold text-primary-text">
                <T>Review in Hub</T>
              </Text>
            </Pressable>
          </>
        ) : action.kind === "confirming" ? (
          <Button
            label={gt`Confirming…`}
            tone="primary"
            size="compact"
            loading
            disabled
            onPress={() => {}}
          />
        ) : action.kind === "confirmed" ? (
          <>
            <Button
              label={gt`Open in Hub`}
              icon="arrow.up.right"
              tone="secondary"
              size="compact"
              onPress={onReviewInHub}
            />
            <Button
              label={gt`Dismiss`}
              tone="text"
              size="compact"
              onPress={() => onDismiss(proposal.proposalId)}
            />
          </>
        ) : action.kind === "dismissed" ? (
          <>
            {action.canUndo ? (
              <Button
                label={gt`Undo`}
                icon="arrow.uturn.backward"
                tone="secondary"
                size="compact"
                onPress={() => onUndoDismiss(proposal.proposalId)}
              />
            ) : null}
            <Button
              label={gt`Close`}
              tone="text"
              size="compact"
              onPress={() => onDismiss(proposal.proposalId)}
            />
          </>
        ) : (
          <>
            {action.kind === "uncertain" ||
            (action.kind === "expired" && action.reason === "rotated") ? (
              <Button
                label={gt`Open in Hub`}
                icon="arrow.up.right"
                tone="secondary"
                size="compact"
                onPress={onReviewInHub}
              />
            ) : null}
            <Button
              label={gt`Dismiss`}
              tone="text"
              size="compact"
              onPress={() => onDismiss(proposal.proposalId)}
            />
          </>
        )}
      </View>
    </View>
  );
}
