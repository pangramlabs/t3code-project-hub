import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import {
  answerOutboxNotificationChoice,
  isRelayLinkedEnvironment,
  type OutboxChoiceHostView,
  type OutboxNotificationChoice,
  outboxChoiceFromResponse,
  registerHubChoiceCategories,
} from "./outboxNotificationChoices";

// A cold start reconnects saved environments in a few seconds; past this, answer in the app.
const CONNECT_TIMEOUT_MS = 30_000;

/** Registers the lettered button categories the relay names on Outbox question pushes. */
export function installHubChoiceCategories(): Promise<void> {
  return registerHubChoiceCategories(Notifications, Platform.OS);
}

/** Keeps the atom mounted until `pick` finds a value, or resolves undefined at the deadline. */
function waitForAtom<A, B>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  pick: (value: A) => B | undefined,
  deadline: number,
): Promise<B | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    const finish = (value: B | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(value);
    };
    const offer = (value: A) => {
      const picked = pick(value);
      if (picked !== undefined) finish(picked);
    };
    const timeout = setTimeout(() => finish(undefined), Math.max(0, deadline - Date.now()));
    unsubscribe = registry.subscribe(atom, offer);
    if (settled) unsubscribe();
    else offer(registry.get(atom));
  });
}

async function isRelayLinked(
  registry: AtomRegistry.AtomRegistry,
  environmentId: string,
): Promise<boolean> {
  const catalog = await waitForAtom(
    registry,
    environmentCatalog.catalogValueAtom,
    (value) => (value.isReady ? value : undefined),
    Date.now() + CONNECT_TIMEOUT_MS,
  );
  return catalog !== undefined && isRelayLinkedEnvironment(catalog, environmentId);
}

/**
 * Reads the tapped question's project from its own host, so the push cannot vouch for itself. The
 * hub is read fresh on the current session: a cached snapshot could predate a host rollback.
 */
async function loadHostView(
  registry: AtomRegistry.AtomRegistry,
  choice: OutboxNotificationChoice,
): Promise<OutboxChoiceHostView | null> {
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  const environmentId = EnvironmentId.make(choice.environmentId);
  const projectId = ProjectId.make(choice.projectId);
  const project = await waitForAtom(
    registry,
    environmentProjects.projectAtom({ environmentId, projectId }),
    (value) => value ?? undefined,
    deadline,
  );
  if (project === undefined) return null;
  const connected = await waitForAtom(
    registry,
    environmentCatalog.stateAtom(environmentId),
    (result) =>
      AsyncResult.getOrElse(result, () => null)?.phase === "connected" ? true : undefined,
    deadline,
  );
  if (connected === undefined) return null;
  const read = await runAtomCommand(
    registry,
    serverEnvironment.projectHubRead,
    { environmentId, input: { projectId } },
    { reportFailure: false },
  );
  if (read._tag !== "Success" || Option.isNone(read.value)) return null;
  const hub = read.value.value;
  return {
    projectTitle: project.title,
    outbox: hub.status === "supported" ? hub.snapshot.outbox : null,
    guardsAnswerRevision:
      hub.status === "supported" && hub.snapshot.guardsOutboxAnswerRevision === true,
  };
}

/** Answers the Outbox question behind a lettered button tap; any other tap is ignored. */
export function handleOutboxNotificationResponse(
  response: unknown,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): void {
  const choice = outboxChoiceFromResponse(response);
  if (choice === null) return;
  void answerOutboxNotificationChoice({
    choice,
    isRelayLinked: (environmentId) => isRelayLinked(registry, environmentId),
    loadHost: (target) => loadHostView(registry, target),
    answer: (target) =>
      runAtomCommand(
        registry,
        serverEnvironment.projectHubOutboxAnswer,
        {
          environmentId: EnvironmentId.make(target.environmentId),
          input: {
            projectId: ProjectId.make(target.projectId),
            messageId: target.messageId,
            optionId: target.optionId,
            expectedRevision: target.expectedRevision,
            answerChannel: "push_button",
          },
        },
        { reportFailure: false },
      ),
    alert: (title, message) => Dialog.alert(title, message),
  });
}
