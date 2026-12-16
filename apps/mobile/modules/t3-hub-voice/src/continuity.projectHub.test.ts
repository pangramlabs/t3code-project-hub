import * as NodeFS from "node:fs";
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

const android = "../android/src/main/java/expo/modules/t3hubvoice/";
const nativeSource = (path: string) => NodeFS.readFileSync(new URL(path, import.meta.url), "utf8");
const media = nativeSource(android + "HubMedia.kt");

it("dispatches notification dismissal to the bound call's suspend command", () => {
  const service = nativeSource(android + "HubCallService.kt");
  expect(service).toContain('.setDeleteIntent(pending("suspend"))');
  expect(service).toContain('"suspend" -> if (bound === call) call.command');
  expect(media).toContain('"suspend" -> finish("interruption")');
});

it("always releases the Android mic on screen off", () => {
  const service = nativeSource(android + "HubCallService.kt");
  expect(service).toContain("IntentFilter(Intent.ACTION_SCREEN_OFF)");
  const receiver = service.slice(
    service.indexOf("private val screenOff"),
    service.indexOf("override fun onCreate"),
  );
  expect(receiver).toContain('bound?.command("suspend")');
  expect(receiver).not.toContain("if (");
  expect(service).not.toContain("lockedControlsVisible");
});

it("defers Android visibility during recovery until ready samples the foreground", () => {
  expect(media.slice(media.indexOf("fun visibility"), media.indexOf("fun command"))).toContain(
    "actions && phase != Phase.RECOVERING",
  );
  expect(
    media.slice(media.indexOf("private fun ready"), media.indexOf("private fun handleEvent")),
  ).toContain('if (audioIO.foreground()) "foreground" else "background"');
});

it("advances each native drain only to the sequence carried from the audio callback", () => {
  expect(nativeSource(android + "T3HubVoiceModule.kt")).toContain(
    '"seq" to seq, "playedMs" to heardMs',
  );
  expect(media).toContain('maxOf(drainedThrough, payload["seq"] as Int)');
  expect(nativeSource("../ios/T3HubVoiceModule.swift")).toContain(
    ".playoutDrained(generation: gen, seq: seq,",
  );
  expect(nativeSource("../ios/HubMedia.swift")).toContain("max(drainedThrough, seq)");
});
