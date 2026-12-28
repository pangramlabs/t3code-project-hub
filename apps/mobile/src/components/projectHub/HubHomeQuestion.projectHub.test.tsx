import { createProjectHubHome } from "@t3tools/client-runtime/project-hub-home";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectHubRequestError, type ProjectHubHomeQuestion } from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { HubHomeQuestion } from "./HubHomeQuestion";

vi.mock("react-native", () => ({
  StyleSheet: { hairlineWidth: 1 },
  View: "div",
  Pressable: ({
    children,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    disabled: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("expo-glass-effect", () => ({ GlassView: "div" }));
vi.mock("uniwind", () => ({ withUniwind: () => "div" }));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: ({ projectTitle, size }: { projectTitle: string; size?: number }) => (
    <i data-favicon={projectTitle} data-size={size} />
  ),
}));
vi.mock("../ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-symbol={name} />,
}));
vi.mock("../ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children, numberOfLines }: { children: ReactNode; numberOfLines?: number }) => (
    <span data-lines={numberOfLines}>{children}</span>
  ),
  AppTextInput: ({
    value,
    onChangeText,
  }: {
    value: string;
    onChangeText: (text: string) => void;
  }) => <textarea value={value} onInput={(e) => onChangeText(e.currentTarget.value)} readOnly />,
}));

const projectRef = {
  environmentId: EnvironmentId.make("mobile"),
  projectId: ProjectId.make("project"),
};
const project = {
  environmentId: projectRef.environmentId,
  title: "Infra + ML Ops",
  workspaceRoot: "/infra",
  faviconPath: null,
  projectIcon: null,
};
const question: ProjectHubHomeQuestion = {
  id: "question",
  title: "Ship?",
  bodyPreview: "### Ready\n- **Checks** passed for `runbook` ([PR](https://example.com)) and",
  createdAt: "2026-01-01T00:00:00.000Z",
  truncated: true,
  answerRevision: 7,
  level: "urgent",
  action: {
    kind: "inline",
    options: [
      { id: "yes", label: "Yes", recommended: true },
      { id: "no", label: "No" },
    ],
  },
};
async function setup(code: "conflict" | "invalid_request", operate = true) {
  const answer = vi
    .fn<Parameters<typeof createProjectHubHome>[0]["answer"]>()
    .mockResolvedValue(
      AsyncResult.failure(Cause.fail(new ProjectHubRequestError({ code, message: code }))),
    );
  const read = vi.fn(async () =>
    AsyncResult.success({
      asOf: question.createdAt,
      hubs: [
        {
          projectId: projectRef.projectId,
          needs: [question],
          motion: [],
          nextQ: null,
          nextT: null,
        },
      ],
    }),
  );
  const home = createProjectHubHome({
    watchAccess: (_, update) => {
      update({ kind: "granted", epoch: "session", online: true, operate });
      return () => {};
    },
    watchSummaries: () => () => {},
    read,
    answer,
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const open = vi.fn();
  const mount = async (key: string) =>
    act(async () => {
      home.show([projectRef]);
      await read.mock.results.at(-1)?.value;
      root.render(
        <HubHomeQuestion
          key={key}
          home={home}
          project={project}
          hubLabel={project.title}
          question={question}
          projectRef={projectRef}
          onOpen={open}
        />,
      );
    });
  await mount("cover");
  const press = async (label: string) =>
    act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((b) => b.textContent === label)!
        .click();
    });
  return {
    container,
    press,
    home,
    read,
    mount,
    answer,
    open,
    [Symbol.dispose]() {
      act(() => root.unmount());
      home.show([]);
      vi.unstubAllGlobals();
    },
  };
}

it("renders Hub metadata header, strips Markdown in clamped previews, and guards one-tap answers by revision", async () => {
  using screen = await setup("conflict");
  expect(
    screen.container.querySelector('[data-favicon="Infra + ML Ops"][data-size="16"]'),
  ).not.toBeNull();
  expect(screen.container.textContent).toContain("Infra + ML Ops");
  expect(screen.container.querySelector('[data-symbol="arrow.up.right"]')).not.toBeNull();
  expect(
    Array.from(screen.container.querySelectorAll("button")).filter(
      (b) => b.textContent === "Open in Hub",
    ),
  ).toHaveLength(1);
  const preview = screen.container.querySelector('[data-lines="3"]');
  expect(preview?.textContent).toBe("Ready\nChecks passed for runbook (PR) and…");
  expect(preview?.textContent).not.toMatch(/###|\*\*|`/);
  expect(
    screen.container.querySelector(
      'button[aria-label="Yes, recommended"] [data-symbol="star.fill"]',
    ),
  ).not.toBeNull();
  await screen.press("Open in Hub");
  expect(screen.open).toHaveBeenCalledOnce();
  await screen.press("Yes");
  expect(screen.answer).toHaveBeenCalledWith(projectRef.environmentId, {
    projectId: projectRef.projectId,
    messageId: "question",
    optionId: "yes",
    answerChannel: "in_app",
    expectedRevision: 7,
  });
  expect(screen.container.textContent).not.toContain("Yes");
  await screen.press("Open in Hub");
  expect(screen.open).toHaveBeenCalledTimes(2);
});

it("retains Other through a fold and rejected send, preserving whitespace only in the editor", async () => {
  using screen = await setup("invalid_request");
  expect(
    screen.container.querySelector('button[aria-label="Other…"] [data-symbol="ellipsis.bubble"]'),
  ).not.toBeNull();
  await screen.press("Other…");
  await act(async () => {
    const input = screen.container.querySelector("textarea")!;
    input.value = "  tomorrow  ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => screen.home.show([]));
  await screen.mount("duo");
  expect(screen.container.querySelector("textarea")?.value).toBe("  tomorrow  ");
  await screen.press("Send reply");
  expect(screen.answer).toHaveBeenCalledWith(
    projectRef.environmentId,
    expect.objectContaining({ optionId: "__other__", customText: "tomorrow", expectedRevision: 7 }),
  );
  expect(screen.container.querySelector("textarea")?.value).toBe("  tomorrow  ");
});

it("keeps Open in Hub stable for read-only sessions during background refreshes", async () => {
  using screen = await setup("conflict", false);
  expect(screen.container.textContent).toContain("Open in Hub");
  expect(screen.container.textContent).not.toContain("Yes");
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof screen.read>>>();
  screen.read.mockReturnValueOnce(pending.promise);
  await act(async () => screen.home.refresh(projectRef.environmentId));
  expect(screen.home.page(projectRef.environmentId).kind).toBe("loading");
  expect(screen.container.textContent).toContain("Open in Hub");
  expect(screen.container.textContent).not.toContain("Yes");
  await act(async () =>
    pending.resolve(
      AsyncResult.success({
        asOf: question.createdAt,
        hubs: [
          {
            projectId: projectRef.projectId,
            needs: [question],
            motion: [],
            nextQ: null,
            nextT: null,
          },
        ],
      }),
    ),
  );
  expect(screen.container.textContent).toContain("Open in Hub");
});
