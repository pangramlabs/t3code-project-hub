import { AuthRelayWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CheckIcon, CopyIcon } from "lucide-react";
import { msg, T, useGT, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import type { T3ConnectTurnOn } from "@t3tools/client-runtime/t3-connect-state";
import { useCloudLinkController } from "~/cloud/useCloudLinkController";
import { useT3ConnectTurnOn } from "~/cloud/useT3ConnectTurnOn";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { readEnvironmentScope } from "~/state/session";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { T3ConnectTunnelUsage } from "./T3ConnectTunnelUsage";

export const SSH_HOST_CONNECT_COMMAND = "t3 connect";

export type SshConnectOnboardingMode = "enable" | "sign-in" | "host-command" | null;

export function resolveSshConnectOnboardingMode(input: {
  readonly cloudConfigured: boolean;
  readonly turnOn: T3ConnectTurnOn;
  readonly hasLinkState: boolean;
  readonly managedTunnelActive: boolean;
  readonly needsRelayConfiguration: boolean;
  readonly isSignedIn: boolean | undefined;
}): SshConnectOnboardingMode {
  if (
    !input.cloudConfigured ||
    input.turnOn.kind === "policy" ||
    !input.hasLinkState ||
    input.managedTunnelActive
  ) {
    return null;
  }
  const canEnableHere = input.turnOn.kind === "here" && !input.needsRelayConfiguration;
  if (!canEnableHere) return "host-command";
  if (input.isSignedIn === undefined) return null;
  return input.isSignedIn ? "enable" : "sign-in";
}

export function SshConnectOnboardingAlert({
  mode,
  serverLabel,
  isEnabling = false,
  operationError = null,
  tunnelUsage = null,
  onEnable,
  onSignIn,
}: {
  readonly mode: Exclude<SshConnectOnboardingMode, null>;
  readonly serverLabel: string;
  readonly isEnabling?: boolean;
  readonly operationError?: string | null;
  readonly tunnelUsage?: ReactNode;
  readonly onEnable?: () => void;
  readonly onSignIn?: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    target: {
      target: "connect command",
      unavailableMessage: msg("Clipboard API is unavailable while copying the connect command."),
      failureMessage: msg("Failed to copy the connect command to the clipboard."),
    },
    onCopy: () => {
      toastManager.add({
        type: "success",
        title: gt`Command copied`,
        description: gt`Run it on ${{ serverLabel }} to turn on T3 Connect.`,
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: gt`Could not copy command`,
        description: error.message,
      });
    },
  });

  return (
    <div className="mt-2 flex flex-col gap-2">
      <Alert variant="info" controlAlignment="first-line">
        <AlertTitle>
          <T>
            Reach <Var>{serverLabel}</Var> from your phone and other devices
          </T>
        </AlertTitle>
        <AlertDescription>
          {mode === "enable" ? (
            <span>
              <T>
                SSH connects this desktop app only. Turn on T3 Connect so your phone and web clients
                can reach <Var>{serverLabel}</Var>.
              </T>
            </span>
          ) : mode === "sign-in" ? (
            <span>
              <T>
                SSH connects this desktop app only. Sign in and turn on T3 Connect so your phone and
                web clients can reach <Var>{serverLabel}</Var>.
              </T>
            </span>
          ) : (
            <>
              <span>
                <T>
                  SSH connects this desktop app only. Run this on <Var>{serverLabel}</Var> to turn
                  on T3 Connect so your phone and web clients can reach it:
                </T>
              </span>
              <code className="block overflow-x-auto rounded bg-muted/60 px-2 py-1 font-mono text-2xs text-foreground">
                {SSH_HOST_CONNECT_COMMAND}
              </code>
              <span className="block text-2xs text-muted-foreground">
                <T>
                  The CLI command is <code>t3</code> (<code>b3 connect</code> also works when
                  installed with the installer). It applies immediately without restarting.
                </T>
              </span>
            </>
          )}
          {operationError ? <span className="block text-destructive">{operationError}</span> : null}
        </AlertDescription>
        <AlertAction>
          {mode === "enable" ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={isEnabling}
              onClick={onEnable}
            >
              {isEnabling ? gt`Enabling…` : gt`Turn on T3 Connect`}
            </Button>
          ) : mode === "sign-in" ? (
            <Button type="button" size="xs" variant="outline" onClick={onSignIn}>
              <T>Sign in</T>
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => copyToClipboard(SSH_HOST_CONNECT_COMMAND, undefined)}
            >
              {isCopied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
              {isCopied ? gt`Copied` : gt`Copy`}
            </Button>
          )}
        </AlertAction>
      </Alert>
      {tunnelUsage}
    </div>
  );
}

export function SshConnectOnboardingNotice({
  environmentId,
  serverLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
}) {
  const gt = useGT();
  const turnOn = useT3ConnectTurnOn(environmentId);
  const {
    isSignedIn,
    linkState,
    managedTunnelActive,
    publishAgentActivity,
    operationError,
    tunnelLimit,
    needsRelayConfiguration,
    reconcileCloudState,
  } = useCloudLinkController(environmentId);
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const [isEnabling, setIsEnabling] = useState(false);

  const mode = resolveSshConnectOnboardingMode({
    cloudConfigured: hasCloudPublicConfig(),
    turnOn,
    hasLinkState: linkState.data !== null,
    managedTunnelActive,
    needsRelayConfiguration: needsRelayConfiguration({
      managedTunnel: true,
      publish: publishAgentActivity,
    }),
    isSignedIn,
  });

  if (mode === null) {
    return null;
  }

  const handleEnable = async () => {
    if (!readEnvironmentScope(environmentId, AuthRelayWriteScope)) return;
    setIsEnabling(true);
    const ok = await reconcileCloudState({
      managedTunnel: true,
      publish: publishAgentActivity,
    });
    if (ok) {
      toastManager.add({
        type: "success",
        title: gt`T3 Connect linked`,
        description: gt`This environment is available through T3 Connect.`,
      });
    }
    setIsEnabling(false);
  };

  return (
    <SshConnectOnboardingAlert
      mode={mode}
      serverLabel={serverLabel}
      isEnabling={isEnabling}
      operationError={operationError}
      tunnelUsage={tunnelLimit !== null ? <T3ConnectTunnelUsage tunnelLimit={tunnelLimit} /> : null}
      onEnable={() => void handleEnable()}
      onSignIn={openAuthPrompt}
    />
  );
}
