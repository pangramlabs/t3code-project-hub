const { withAndroidManifest, withPodfile } = require("expo/config-plugins");
const fs = require("node:fs");
const path = require("node:path");

// Activity attributes are internal to ExpoWidgets. Compile the tiny update adapter in
// that pod, without editing node_modules, adding a second extension or changing signing.
const adapter = `
    if installer.pods_project.targets.any? { |t| t.name.include?('ExpoWidgetsTarget') }
      installer.pods_project.targets.select { |t| t.name == 'ExpoWidgets' }.each do |target|
        source = File.expand_path('../modules/t3-hub-voice/widget/HubActivityBridge.swift', __dir__)
        if File.exist?(source) && !target.source_build_phase.files_references.any? { |f| f.path == source }
          ref = installer.pods_project.main_group.new_file(source)
          target.source_build_phase.add_file_reference(ref)
        end
      end
    end
`;

module.exports = function withHubVoice(config, { enabled, ios }) {
  if (!enabled) return config;
  config = withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    const application = manifest.application?.[0];
    if (!application) return mod;
    const permissions = (manifest["uses-permission"] ??= []);
    for (const permission of [
      "RECORD_AUDIO",
      "POST_NOTIFICATIONS",
      "FOREGROUND_SERVICE",
      "FOREGROUND_SERVICE_MICROPHONE",
      "FOREGROUND_SERVICE_MEDIA_PLAYBACK",
    ]) {
      const name = "android.permission." + permission;
      if (!permissions.some((p) => p.$["android:name"] === name))
        permissions.push({ $: { "android:name": name } });
    }
    const services = (application.service ??= []);
    const name = "expo.modules.t3hubvoice.HubCallService";
    if (!services.some((s) => s.$["android:name"] === name))
      services.push({
        $: {
          "android:name": name,
          "android:exported": "false",
          "android:foregroundServiceType": "microphone|mediaPlayback",
        },
      });
    return mod;
  });
  if (!ios) return config;
  return withPodfile(config, (mod) => {
    const podfile = mod.modResults;
    const root = path.join(mod.modRequest.projectRoot, "node_modules/expo-widgets/ios");
    const supports = (file, pattern) => {
      const filename = path.join(root, file);
      return fs.existsSync(filename) && fs.readFileSync(filename, "utf8").includes(pattern);
    };
    if (
      supports("Widgets/AppIntent.swift", "LiveActivityUserInteraction: LiveActivityIntent") &&
      supports("WidgetsModule.swift", '"onExpoWidgetsUserInteraction"') &&
      supports(
        "Widgets/WidgetLiveActivity.swift",
        "struct LiveActivityAttributes: ActivityAttributes",
      ) &&
      !podfile.contents.includes("HubActivityBridge.swift")
    ) {
      podfile.contents = podfile.contents.replace(
        "post_install do |installer|\n",
        "post_install do |installer|\n" + adapter,
      );
    }
    return mod;
  });
};
