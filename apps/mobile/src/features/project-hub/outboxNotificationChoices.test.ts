import { BearerConnectionTarget, RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectHubRequestError, type ProjectOutboxMessage } from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import { extractAgentNotificationDeepLink } from "../agent-awareness/notificationPayload";
import {
  answerOutboxNotificationChoice,
  checkOutboxChoice,
  hubChoiceCategories,
  isRelayLinkedEnvironment,
  type OutboxChoiceHostView,
  outboxChoiceFromResponse,
  registerHubChoiceCategories,
  type OutboxNotificationChoice,
} from "./outboxNotificationChoices";

// What the relay sends on a three-option question, as Expo hands it to the app.
const choiceData = {
  environmentId: "env-devbox",
  threadId: "coordinator",
  deepLink: "/project-hub/env-devbox/proj-1/overview",
  // Stamped by the relay from the publishing environment's credential.
  outboxEnvironmentId: "env-devbox",
  projectId: "proj-1",
  outboxId: "outbox-1",
  outboxRevision: 0,
  actionIds: ["ship", "wait", "drop"],
};

const shownTitle = "Coordinator · Devbox";
const shownBody = "Ship the release?\nA. Ship now\nB. Wait a day\nC. Drop it";

function response(
  actionIdentifier: string,
  data: Record<string, unknown> = choiceData,
  content: { readonly title?: unknown; readonly body?: unknown } = {
    title: shownTitle,
    body: shownBody,
  },
) {
  return {
    actionIdentifier,
    notification: { request: { identifier: "push-1", content: { ...content, data } } },
  };
}

const choice: OutboxNotificationChoice = {
  environmentId: "env-devbox",
  projectId: "proj-1",
  messageId: "outbox-1",
  optionId: "wait",
  expectedRevision: 0,
  actionIds: ["ship", "wait", "drop"],
  shownTitle,
  shownBody,
};

// The same question as the devbox host reports it over the phone's own session.
const question: ProjectOutboxMessage = {
  id: "outbox-1",
  projectId: ProjectId.make("proj-1"),
  level: "attention",
  title: "Ship the release?",
  body: "",
  dedupeKey: null,
  sourceRunId: null,
  relatedTaskId: null,
  relatedArtifactId: null,
  status: "delivered",
  options: [
    { id: "ship", label: "Ship now" },
    { id: "wait", label: "Wait a day" },
    { id: "drop", label: "Drop it" },
  ],
  answer: null,
  createdAt: "2026-11-30T00:00:00.000Z",
  deliveredAt: "2026-11-30T00:00:00.000Z",
  readAt: null,
};
const host: OutboxChoiceHostView = {
  projectTitle: "Devbox",
  outbox: [question],
  guardsAnswerRevision: true,
};

describe("hub choice categories", () => {
  it("registers lettered foreground buttons for two, three and four options on iOS", async () => {
    expect(
      hubChoiceCategories().map((category) => [
        category.identifier,
        category.actions.map((action) => action.buttonTitle),
      ]),
    ).toEqual([
      ["hub-choice-2", ["A", "B"]],
      ["hub-choice-3", ["A", "B", "C"]],
      ["hub-choice-4", ["A", "B", "C", "D"]],
    ]);
    expect(
      hubChoiceCategories()
        .flatMap((category) => category.actions)
        .every((action) => action.options?.opensAppToForeground === true),
    ).toBe(true);

    const setNotificationCategoryAsync = vi.fn((_identifier: string, _actions: unknown) =>
      Promise.resolve({} as never),
    );
    await registerHubChoiceCategories({ setNotificationCategoryAsync }, "ios");
    expect(setNotificationCategoryAsync.mock.calls.map(([identifier]) => identifier)).toEqual([
      "hub-choice-2",
      "hub-choice-3",
      "hub-choice-4",
    ]);

    setNotificationCategoryAsync.mockClear();
    await registerHubChoiceCategories({ setNotificationCategoryAsync }, "android");
    expect(setNotificationCategoryAsync).not.toHaveBeenCalled();
  });
});

describe("outboxChoiceFromResponse", () => {
  it("maps a lettered button to its option and the question's revision", () => {
    expect(outboxChoiceFromResponse(response("hub-choice-option-1"))).toEqual(choice);
  });

  it("ignores plain taps, unknown buttons and pushes from relays without actions", () => {
    expect(
      outboxChoiceFromResponse(response("expo.modules.notifications.actions.DEFAULT")),
    ).toBeNull();
    expect(outboxChoiceFromResponse(response("hub-choice-option-3"))).toBeNull();
    const { actionIds: _ids, outboxId: _outbox, ...plainData } = choiceData;
    expect(outboxChoiceFromResponse(response("hub-choice-option-0", plainData))).toBeNull();
    expect(
      outboxChoiceFromResponse(
        response("hub-choice-option-0", { ...choiceData, outboxRevision: -1 }),
      ),
    ).toBeNull();
    expect(
      outboxChoiceFromResponse(response("hub-choice-option-0", choiceData, { body: shownBody })),
    ).toBeNull();
  });

  it("only answers on the environment the relay authenticated, which the tap also opens", () => {
    // A push routed at one paired environment cannot aim its answer at another.
    for (const data of [
      { ...choiceData, outboxEnvironmentId: "env-laptop" },
      {
        ...choiceData,
        environmentId: "env-laptop",
        deepLink: "/project-hub/env-laptop/proj-1/overview",
      },
      { ...choiceData, deepLink: "/project-hub/env-laptop/proj-1/overview" },
      { ...choiceData, deepLink: "/project-hub/env-devbox/proj-2/overview" },
      { ...choiceData, deepLink: "/threads/env-devbox/coordinator" },
    ]) {
      expect(outboxChoiceFromResponse(response("hub-choice-option-0", data))).toBeNull();
    }
    // A relay that does not stamp the publisher sends no one-tap answers.
    const { outboxEnvironmentId: _stamped, ...unstamped } = choiceData;
    expect(outboxChoiceFromResponse(response("hub-choice-option-0", unstamped))).toBeNull();
  });

  it("leaves the existing deep link routing intact for clients that predate buttons", () => {
    expect(extractAgentNotificationDeepLink(response("hub-choice-option-0"))).toBe(
      "/project-hub/env-devbox/proj-1/inbox",
    );
  });
});

describe("checkOutboxChoice", () => {
  it("matches only the host's open question, shown and lettered exactly as it was pushed", () => {
    expect(checkOutboxChoice(choice, host)).toBe("match");
  });

  it("refuses a push whose text or letters differ from the host's question", () => {
    // A sender that shows one question and aims the tap at another.
    expect(
      checkOutboxChoice({ ...choice, shownBody: "Rename a file?\nA. Yes\nB. Later\nC. No" }, host),
    ).toBe("mismatch");
    expect(checkOutboxChoice({ ...choice, shownTitle: "Coordinator · Laptop" }, host)).toBe(
      "mismatch",
    );
    expect(checkOutboxChoice({ ...choice, actionIds: ["wait", "ship", "drop"] }, host)).toBe(
      "mismatch",
    );
    expect(checkOutboxChoice({ ...choice, actionIds: ["ship", "wait"] }, host)).toBe("mismatch");
    expect(checkOutboxChoice(choice, { ...host, outbox: null })).toBe("mismatch");
  });

  it("refuses a host that would drop the revision guard and overwrite a newer answer", () => {
    expect(checkOutboxChoice(choice, { ...host, guardsAnswerRevision: false })).toBe("outdated");
  });

  it("reports a question that is gone, in another project or already answered", () => {
    expect(checkOutboxChoice(choice, { ...host, outbox: [] })).toBe("missing");
    expect(checkOutboxChoice({ ...choice, projectId: "proj-2" }, host)).toBe("missing");
    expect(
      checkOutboxChoice(choice, { ...host, outbox: [{ ...question, status: "dismissed" }] }),
    ).toBe("missing");
    expect(
      checkOutboxChoice(choice, {
        ...host,
        outbox: [
          {
            ...question,
            answer: {
              optionId: "ship",
              label: "Ship now",
              answeredAt: "2026-11-30T00:01:00.000Z",
            },
          },
        ],
      }),
    ).toBe("answered");
  });
});

describe("isRelayLinkedEnvironment", () => {
  const devbox = EnvironmentId.make("env-devbox");
  const relay = new RelayConnectionTarget({ environmentId: devbox, label: "Devbox" });
  const local = new BearerConnectionTarget({
    environmentId: devbox,
    label: "Devbox",
    connectionId: "local-1",
  });
  const catalog = (entry: {
    readonly target: RelayConnectionTarget | BearerConnectionTarget;
    readonly enabled?: boolean;
    readonly alternateRoutes?: ReadonlyArray<{
      readonly target: RelayConnectionTarget;
      readonly profile: Option.Option<never>;
    }>;
  }) => ({
    isReady: true,
    entries: new Map([[devbox, { profile: Option.none(), enabled: true, ...entry }]]),
  });

  it("accepts only an environment saved from T3 Connect", () => {
    expect(isRelayLinkedEnvironment(catalog({ target: relay }), "env-devbox")).toBe(true);
    expect(
      isRelayLinkedEnvironment(
        catalog({
          target: local,
          alternateRoutes: [{ target: relay, profile: Option.none() }],
        }),
        "env-devbox",
      ),
    ).toBe(true);
  });

  it("refuses a local pairing that only claims the publisher's id", () => {
    expect(isRelayLinkedEnvironment(catalog({ target: local }), "env-devbox")).toBe(false);
    expect(isRelayLinkedEnvironment(catalog({ target: relay }), "env-laptop")).toBe(false);
    expect(isRelayLinkedEnvironment(catalog({ target: relay, enabled: false }), "env-devbox")).toBe(
      false,
    );
  });
});

describe("answerOutboxNotificationChoice", () => {
  const run = (
    result: AsyncResult.Success<unknown, unknown> | AsyncResult.Failure<unknown, unknown>,
    hostView: OutboxChoiceHostView | null = host,
    tapped: OutboxNotificationChoice = choice,
    linked: ReadonlyArray<string> = ["env-devbox"],
  ) => {
    const alert = vi.fn();
    const answer = vi.fn(() => Promise.resolve(result));
    const loadHost = vi.fn(() => Promise.resolve(hostView));
    const outcome = answerOutboxNotificationChoice({
      choice: tapped,
      isRelayLinked: (environmentId) => Promise.resolve(linked.includes(environmentId)),
      loadHost,
      answer,
      alert,
      resolveMessage: ((message: string) => message) as never,
    });
    return { outcome, alert, answer, loadHost };
  };

  it("answers once the push's host confirms the question it showed", async () => {
    const { outcome, alert, answer, loadHost } = run(AsyncResult.success({}));
    expect(await outcome).toBe("answered");
    expect(loadHost).toHaveBeenCalledWith(choice);
    expect(answer).toHaveBeenCalledWith(choice);
    expect(alert).not.toHaveBeenCalled();
  });

  it("sends nothing when the alert does not match the host's question", async () => {
    const { outcome, alert, answer } = run(AsyncResult.success({}), host, {
      ...choice,
      shownBody: "Rename a file?\nA. Yes\nB. Later\nC. No",
    });
    expect(await outcome).toBe("unverified");
    expect(answer).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith("Check this question in the app", expect.any(String));
  });

  it("only opens the app for an environment this phone did not save from T3 Connect", async () => {
    const { outcome, alert, answer, loadHost } = run(AsyncResult.success({}), host, choice, [
      "env-laptop",
    ]);
    expect(await outcome).toBe("unlinked");
    expect(loadHost).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("asks for an answer in the app when the host cannot guard the revision", async () => {
    const { outcome, alert, answer } = run(AsyncResult.success({}), {
      ...host,
      guardsAnswerRevision: false,
    });
    expect(await outcome).toBe("unverified");
    expect(answer).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith(
      "Check this question in the app",
      "This environment needs an update to answer from a notification. Answer it in the Outbox.",
    );
  });

  it("explains a stale tap instead of changing a newer answer", async () => {
    const { outcome, alert } = run(
      AsyncResult.failure(
        Cause.fail(new ProjectHubRequestError({ code: "conflict", message: "already answered" })),
      ),
    );
    expect(await outcome).toBe("stale");
    expect(alert).toHaveBeenCalledWith("Question already answered", expect.any(String));
  });

  it("says a removed question is gone rather than answered", async () => {
    const { outcome, alert } = run(
      AsyncResult.failure(
        Cause.fail(new ProjectHubRequestError({ code: "not_found", message: "gone" })),
      ),
    );
    expect(await outcome).toBe("stale");
    expect(alert).toHaveBeenCalledWith("Question no longer available", expect.any(String));
  });

  it("does not answer when the host never connects", async () => {
    const { outcome, alert, answer } = run(AsyncResult.success({}), null);
    expect(await outcome).toBe("failed");
    expect(answer).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith("Could not send your answer", expect.any(String));
  });
});
