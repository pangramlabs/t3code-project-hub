import { SpeakerTile } from "./SpeakerTile";
import type { CoordinatorCallSnapshot } from "./coordinatorCallStore";
import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubVoiceOpenOutput } from "@t3tools/contracts/projectHub";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../../test/render";
import { StandupRoom } from "./StandupRoom";
import { CoordinatorCallHost } from "./CoordinatorCall";
import { standupChoicesAtom } from "./standupChoices";
import {
  endCoordinatorCall,
  getCoordinatorCallSnapshot,
  resetCoordinatorCallStoreForTests,
  startConsentedCoordinatorCall,
} from "./coordinatorCallStore";

const environmentId = EnvironmentId.make("host");
const choices = ["Alpha", "Beta"].map((hubName) => ({
  hubName,
  goal: hubName + " focus",
  environmentLabel: "Host",
  hubRef: {
    environmentId,
    projectId: ProjectId.make(hubName),
    coordinatorThreadId: ThreadId.make(hubName),
  },
}));
it("requires a roster gesture and consent before a deep link opens a call", async () => {
  using _seed = vi.spyOn(standupChoicesAtom, "read").mockReturnValue(choices);
  const registry = AtomRegistry.make();
  try {
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <StandupRoom />
      </RegistryContext.Provider>,
      { router: "/standup" },
    );
    expect(getCoordinatorCallSnapshot().consentRequest).toBeNull();
    await userEvent.click(screen.getByText("Choose Hubs"));
    await userEvent.click(screen.getByRole("checkbox", { name: /Alpha/ }));
    await expect.element(screen.getByText("Continue")).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: /Beta/ }));
    await userEvent.click(screen.getByText("Continue"));
    expect(getCoordinatorCallSnapshot().consentRequest?.members).toEqual(choices);
    expect(getCoordinatorCallSnapshot().call.lifecycle.kind).toBe("idle");
  } finally {
    await resetCoordinatorCallStoreForTests();
    registry.dispose();
  }
});
it("keeps one call across room, dock and return and removes the dock on end", async () => {
  using _seed = vi.spyOn(standupChoicesAtom, "read").mockReturnValue(choices);
  const registry = AtomRegistry.make();
  const grant = Promise.withResolvers<ProjectHubVoiceOpenOutput>();
  const voiceOpen = vi.fn(() => grant.promise);
  const attempt = startConsentedCoordinatorCall({
    target: { ...choices[0]!, members: choices },
    speech: {},
    deps: { voiceOpen },
  });
  try {
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <CoordinatorCallHost />
        <StandupRoom />
      </RegistryContext.Provider>,
      { router: "/standup" },
    );
    await expect.element(screen.getByText("Beta focus")).toBeVisible();
    const dock = screen.getByRole("complementary", { name: "Active voice call dock" });
    expect(dock.query()).toBeNull();
    await screen.router!.navigate({ to: "/all-hubs" });
    await expect.element(dock).toBeVisible();
    await userEvent.click(screen.getByText("Return"));
    await expect.poll(() => screen.router?.state.location.pathname).toBe("/standup");
    expect(voiceOpen).toHaveBeenCalledTimes(1);
    await screen.router!.navigate({ to: "/all-hubs" });
    await endCoordinatorCall();
    await expect.element(dock).not.toBeInTheDocument();
  } finally {
    await resetCoordinatorCallStoreForTests();
    grant.reject(new Error("cancelled"));
    await attempt;
    registry.dispose();
  }
});

it("attributes captions and the static speaker indicator only to the playing Hub", async () => {
  const snapshot = getCoordinatorCallSnapshot();
  const speaker = choices[1]!.hubRef;
  const playing: CoordinatorCallSnapshot = {
    ...snapshot,
    call: {
      ...snapshot.call,
      lifecycle: {
        kind: "live",
        callId: "call",
        epoch: 1,
        roster: choices.map((m) => m.hubRef),
        capabilities: { nativeTurnDetection: false, nativeBargeIn: false, voices: "per-speaker" },
      },
      playback: { kind: "playing", generation: 2, turnId: "turn-2", speaker },
    },
    captions: [
      {
        id: "line",
        speaker: "hub",
        projectId: speaker.projectId,
        speakerLabel: "Beta",
        text: "Two ready",
        final: true,
      },
    ],
  };
  await using screen = await render(
    <>
      {choices.map((member, index) => (
        <SpeakerTile
          key={member.hubName}
          index={index}
          member={member}
          snapshot={playing}
          onChange={vi.fn()}
        />
      ))}
    </>,
  );
  const first = screen.getByText("Alpha").element().closest("section")!;
  const second = screen.getByText("Beta").element().closest("section")!;
  expect(first.textContent).not.toContain("Two ready");
  expect(second.textContent).toContain("Two ready");
  expect(first.querySelector(".ring-2")).toBeNull();
  expect(second.querySelector(".ring-2")).not.toBeNull();
  expect(second.getAnimations({ subtree: true })).toHaveLength(0);
});
