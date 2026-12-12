import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { expect, it } from "vite-plus/test";
import { commandLabel } from "./components/settings/KeybindingsSettings.logic";
import { hubKeybindings, hubTargets } from "./hooks/useHubNavigation";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpIndexFromCommand,
} from "./keybindings";
import type { SidebarHubEntry } from "./sidebarProjectGrouping";

it("numbers All Hubs and eight rows, keeping overflow searchable without a jump", () => {
  const rows = Array.from(
    { length: 10 },
    (_, index) => ({ key: String(index) }) as SidebarHubEntry,
  );
  const targets = hubTargets(rows);
  expect(targets[0]?.destination.to).toBe("/all-hubs");
  expect(targets[8]).toMatchObject({ entry: rows[7], command: "thread.jump.9" });
  expect(targets[9]).toMatchObject({ entry: rows[8], command: null });
  expect(commandLabel("thread.jump.2")).toBe("Jump to sidebar item 2");
});

it("resolves configured Hub jumps and labels without restoring an overridden default", () => {
  const config = hubKeybindings(
    mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ command: "thread.jump.2", key: "mod+j" }]),
    ),
  );
  const options = { platform: "Linux", context: { isDesktop: false, modelPickerOpen: false } };
  const resolve = (key: string) =>
    resolveShortcutCommand(
      { key, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      config,
      options,
    );
  expect(resolve("1")).toBe("thread.jump.1");
  expect(resolve("2")).toBeNull();
  expect(threadJumpIndexFromCommand(resolve("j") ?? "")).toBe(1);
  expect(shortcutLabelForCommand(config, "thread.jump.2", options)).toBe("Ctrl+J");
});
