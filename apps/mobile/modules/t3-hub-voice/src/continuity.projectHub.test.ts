import { expect, it } from "vite-plus/test";
import { transitionDuplexContinuity as step } from "./duplexStateMachine";

it("only retains capture when controls acknowledged a foreground attach", () => {
  expect(step("foreground", "background")).toBe("suspended");
  expect(step("arming", "background")).toBe("suspended");
  const armed = step(step("foreground", "attach"), "controlsReady");
  expect(step(armed, "background")).toBe("locked");
});

it("cannot rearm after interruption from a delayed controls callback or unlock", () => {
  const suspended = step("locked", "suspend");
  expect(step(step(suspended, "controlsReady"), "foreground")).toBe("suspended");
});
