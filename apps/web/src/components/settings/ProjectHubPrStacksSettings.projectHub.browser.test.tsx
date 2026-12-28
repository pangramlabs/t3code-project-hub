import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG,
  type ProjectHubPrStacksConfig,
  type ProjectHubPrStacksConfigUpdateInput,
} from "@t3tools/contracts/projectHub";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { serverEnvironment } from "../../state/server";
import { ProjectHubPrStacksSettings } from "./ProjectHubPrStacksSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const envId = EnvironmentId.make("env-local");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

const testProviders: ReadonlyArray<ServerProvider> = [
  {
    driver: ProviderDriverKind.make("codex"),
    instanceId: codexInstanceId,
    displayName: "Codex",
    status: "ready",
    enabled: true,
    installed: true,
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-12-16T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "gpt-6-luna",
        name: "GPT-6 Luna",
        isCustom: false,
        capabilities: null,
      },
    ],
  },
  {
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: claudeInstanceId,
    displayName: "Claude",
    status: "ready",
    enabled: true,
    installed: true,
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-12-16T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        isCustom: false,
        capabilities: null,
      },
    ],
  },
];

function setup(options?: {
  readonly supportsConfig?: boolean;
  readonly canRead?: boolean;
  readonly canEdit?: boolean;
  readonly config?: Partial<ProjectHubPrStacksConfig>;
}) {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());

  function seed<A>(atom: Atom.Atom<A>, value: unknown) {
    stack.use(vi.spyOn(atom, "read").mockReturnValue(value as A));
  }

  let currentConfig: ProjectHubPrStacksConfig = {
    ...DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG,
    ...options?.config,
  };
  const calls: Array<{ readonly name: string; readonly input: unknown }> = [];
  const invalidatedHosts: Array<EnvironmentId> = [];

  const serverConfig = {
    environment: {
      environmentId: envId,
      label: "Local",
      capabilities: {
        projectHub: true,
        projectHubPrStacksV1: true,
        ...(options?.supportsConfig !== false ? { projectHubPrStacksConfigV1: true } : {}),
      },
    },
    providers: testProviders,
  };

  seed(environmentCatalog.catalogValueAtom, {
    isReady: true,
    entries: new Map([[envId, { id: envId, target: { label: "Local" }, pinned: false }]]),
  });
  seed(environmentCatalog.networkStatusValueAtom, { online: true });
  seed(localEnvironmentIdAtom, envId);
  seed(
    environmentPresentations.presentationsAtom,
    new Map([
      [
        envId,
        {
          environmentId: envId,
          entry: { id: envId, target: { label: "Local" }, pinned: false },
          connection: { phase: "connected" },
          serverConfig,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            textGenerationModelSelection: {
              instanceId: codexInstanceId,
              model: "gpt-6-luna",
            },
          },
          session: { authenticated: true, permissions: [] },
        },
      ],
    ]),
  );
  seed(environmentPresentations.serverConfigsAtom, new Map([[envId, serverConfig]]));
  seed(environmentPresentations.providersByEnvironmentAtom, new Map([[envId, testProviders]]));
  seed(serverEnvironment.settingsValueAtom(envId), {
    ...DEFAULT_SERVER_SETTINGS,
    textGenerationModelSelection: {
      instanceId: codexInstanceId,
      model: "gpt-6-luna",
    },
  });
  seed(
    serverEnvironment.projectHubPrStacksConfigGet.permissionAtom(envId),
    options?.canRead ?? true,
  );
  seed(
    serverEnvironment.projectHubPrStacksConfigUpdate.permissionAtom(envId),
    options?.canEdit ?? true,
  );
  seed(serverEnvironment.projectHubPrStacks, {
    invalidateHost: (id: EnvironmentId) => {
      invalidatedHosts.push(id);
    },
  });

  stack.use(
    vi
      .spyOn(serverEnvironment.projectHubPrStacksConfigGet, "run")
      .mockImplementation((_reg, payload) => {
        calls.push({ name: "getConfig", input: payload.input });
        return Effect.succeed(currentConfig);
      }),
  );
  stack.use(
    vi
      .spyOn(serverEnvironment.projectHubPrStacksConfigUpdate, "run")
      .mockImplementation((_reg, payload) => {
        const patch = payload.input as ProjectHubPrStacksConfigUpdateInput;
        calls.push({ name: "updateConfig", input: patch });
        currentConfig = {
          modelSelection:
            patch.modelSelection !== undefined
              ? patch.modelSelection
              : currentConfig.modelSelection,
          groupingInstructions:
            patch.groupingInstructions !== undefined
              ? patch.groupingInstructions?.trim() || null
              : currentConfig.groupingInstructions,
          maxPrAgeDays:
            patch.maxPrAgeDays !== undefined ? patch.maxPrAgeDays : currentConfig.maxPrAgeDays,
          updatedAt: "2026-12-16T15:00:00.000Z",
        };
        return Effect.succeed(currentConfig);
      }),
  );

  const ui = (
    <RegistryContext.Provider value={registry}>
      <SettingsScopeProvider search={{}} onChange={() => undefined} singleEnvironment>
        <ProjectHubPrStacksSettings />
      </SettingsScopeProvider>
    </RegistryContext.Provider>
  );

  return {
    ui,
    calls,
    invalidatedHosts,
    [Symbol.dispose]() {
      stack.dispose();
    },
  };
}

describe("ProjectHubPrStacksSettings", () => {
  it("renders defaults, saves grouping instructions + stale-PR cutoff, and invalidates host", async () => {
    using app = setup();
    await using screen = await render(app.ui, { router: "/settings/project-hub" });

    await expect.element(screen.getByText("PR Stacks")).toBeVisible();
    await expect
      .element(screen.getByText("Follows the Text Generation model (Codex · GPT-6 Luna)."))
      .toBeVisible();

    const textarea = screen.getByRole("textbox", { name: "Grouping instructions" });
    await userEvent.fill(textarea, "Prefer buckets: evals, verify, misc / cleanup.");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await vi.waitFor(() => {
      expect(app.calls).toContainEqual({
        name: "updateConfig",
        input: { groupingInstructions: "Prefer buckets: evals, verify, misc / cleanup." },
      });
    });
    expect(app.invalidatedHosts).toContain(envId);

    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    await vi.waitFor(() => {
      expect(app.calls).toContainEqual({
        name: "updateConfig",
        input: { groupingInstructions: null },
      });
    });

    await userEvent.click(screen.getByRole("combobox", { name: "Hide stale PRs" }));
    await userEvent.click(screen.getByRole("option", { name: "Older than 14 days" }));
    await vi.waitFor(() => {
      expect(app.calls).toContainEqual({
        name: "updateConfig",
        input: { maxPrAgeDays: 14 },
      });
    });
    expect(app.invalidatedHosts.length).toBeGreaterThanOrEqual(3);
  });

  it("allows resetting an explicit categorizer model override back to Follow Text Generation model", async () => {
    using app = setup({
      config: {
        modelSelection: {
          instanceId: claudeInstanceId,
          model: "claude-haiku-4-5",
        },
      },
    });
    await using screen = await render(app.ui, { router: "/settings/project-hub" });

    const resetButton = screen.getByRole("button", { name: "Follow Text Generation model" });
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);

    await vi.waitFor(() => {
      expect(app.calls).toContainEqual({
        name: "updateConfig",
        input: { modelSelection: null },
      });
    });
    expect(app.invalidatedHosts).toEqual([envId]);
  });

  it("renders read-only controls when the session has read access without operate permission", async () => {
    using app = setup({
      canRead: true,
      canEdit: false,
      config: {
        groupingInstructions: "Keep verify together.",
        maxPrAgeDays: 30,
      },
    });
    await using screen = await render(app.ui, { router: "/settings/project-hub" });

    await expect.element(screen.getByText("PR Stacks")).toBeVisible();
    await expect
      .element(screen.getByRole("textbox", { name: "Grouping instructions" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("combobox", { name: "Hide stale PRs" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" }).query()).toBeNull();
  });

  it("hides the section cleanly on older hosts without projectHubPrStacksConfigV1", async () => {
    using app = setup({ supportsConfig: false });
    await using screen = await render(app.ui, { router: "/settings/project-hub" });

    expect(screen.getByText("PR Stacks").query()).toBeNull();
    expect(app.calls).toHaveLength(0);
  });
});
