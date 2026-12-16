import { expect, it } from "vite-plus/test";
import { resolveMobileAppConfig } from "./app.config";

function voiceConfig(env: Record<string, string>) {
  return resolveMobileAppConfig({
    baseEnv: { APP_VARIANT: "development", ...env },
    repoRoot: "/unused",
  });
}

it("ships locked calls and Hub names off", () => {
  expect(voiceConfig({}).extra).toMatchObject({ hubLockedCalls: false, hubLockedCallName: false });
});

it("keeps the widget adapter out of Personal Team builds even during the walk", () => {
  const config = voiceConfig({
    T3CODE_HUB_LOCKED_CALLS: "1",
    T3CODE_IOS_PERSONAL_TEAM: "1",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.personal.hub",
  });
  expect(config.plugins).toContainEqual([
    "./plugins/withHubVoice.cjs",
    { enabled: true, ios: false },
  ]);
  expect(
    config.plugins?.some((plugin) => Array.isArray(plugin) && plugin[0] === "expo-widgets"),
  ).toBe(false);
});
