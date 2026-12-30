import { useAtomValue } from "@effect/atom-react";
import {
  peerLinkGuidance,
  type PeerLinkGuidance,
} from "@t3tools/client-runtime/peer-link-guidance";
import {
  peerLinkTestErrorMessage,
  type PeerLinkHealth,
  type PeerLinkTestState,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { useGT, useMessages } from "gt-react";
import { CheckCircle2Icon, ClockAlertIcon, TriangleAlertIcon } from "lucide-react";

import { peerLinkEnvironment } from "~/state/peerLinks";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

const TEST_COMMAND_LABEL = "test peer link";

export interface PeerLinkDiagnostics {
  readonly guidance: PeerLinkGuidance;
  readonly testState: PeerLinkTestState;
  readonly testError: string | null;
  readonly canTest: boolean;
  readonly canRelink: boolean;
  readonly runTest: () => void;
}

export function usePeerLinkDiagnostics(
  environmentId: EnvironmentId,
  link: PeerLinkSummary,
  health: PeerLinkHealth,
): PeerLinkDiagnostics {
  const m = useMessages();
  const testState = useAtomValue(
    peerLinkEnvironment.testState({
      environmentId,
      targetEnvironmentId: link.environmentId,
    }),
  );
  const canTest = useAtomValue(peerLinkEnvironment.testPeerLink.permissionAtom(environmentId));
  const canRelink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const testPeerLink = useAtomCommand(peerLinkEnvironment.testPeerLink, {
    label: TEST_COMMAND_LABEL,
    reportFailure: false,
    reportDefect: false,
  });
  const testResult = testState.status === "done" ? testState.result : null;
  const guidance = peerLinkGuidance(link, health, testResult, m);
  const testError = testState.status === "error" ? peerLinkTestErrorMessage(testState, m) : null;
  const runTest = () => {
    void testPeerLink({ environmentId, input: { environmentId: link.environmentId } });
  };
  return { guidance, testState, testError, canTest, canRelink, runTest };
}

export function PeerLinkDiagnosticButtons({
  guidance,
  testState,
  canTest,
  canRelink,
  onTest,
  onRelink,
}: {
  readonly guidance: PeerLinkGuidance;
  readonly testState: PeerLinkTestState;
  readonly canTest: boolean;
  readonly canRelink: boolean;
  readonly onTest: () => void;
  readonly onRelink?: () => void;
}) {
  const gt = useGT();
  const testing = testState.status === "testing";
  return (
    <>
      {canRelink && onRelink !== undefined ? (
        <Button
          size="xs"
          variant={guidance.primaryAction === "relink" ? "default" : "outline"}
          disabled={testing}
          onClick={onRelink}
        >
          {gt({ context: "verb, refreshes a linked environment credential" })`Re-link`}
        </Button>
      ) : null}
      {canTest ? (
        <Button
          size="xs"
          variant={guidance.primaryAction === "test" ? "default" : "outline"}
          disabled={testing}
          onClick={onTest}
        >
          {testing ? (
            <>
              <Spinner aria-hidden />
              {gt`Testing…`}
            </>
          ) : (
            gt({ context: "verb, tests a linked environment connection" })`Test`
          )}
        </Button>
      ) : null}
    </>
  );
}

export function PeerLinkTroubleshootingCallout({
  guidance,
  testState,
  testError,
  suppressSummary,
}: {
  readonly guidance: PeerLinkGuidance;
  readonly testState: PeerLinkTestState;
  readonly testError: string | null;
  readonly suppressSummary?: string;
}) {
  if (testError !== null) {
    return (
      <Alert size="compact" variant="error">
        <TriangleAlertIcon aria-hidden />
        <AlertDescription>{testError}</AlertDescription>
      </Alert>
    );
  }
  if (testState.status === "done" && testState.result.ok && guidance.tone === "healthy") {
    return (
      <Alert size="compact" variant="success">
        <CheckCircle2Icon aria-hidden />
        <AlertDescription>{testState.result.message}</AlertDescription>
      </Alert>
    );
  }
  if (guidance.tone === "healthy") return null;
  const showSummary =
    suppressSummary === undefined || suppressSummary.trim() !== guidance.summary.trim();
  return (
    <Alert size="compact" variant={guidance.tone === "error" ? "error" : "warning"}>
      {guidance.kind === "expiring_soon" ? (
        <ClockAlertIcon aria-hidden />
      ) : (
        <TriangleAlertIcon aria-hidden />
      )}
      {showSummary ? <AlertTitle>{guidance.summary}</AlertTitle> : null}
      <AlertDescription>{guidance.nextStep}</AlertDescription>
    </Alert>
  );
}
