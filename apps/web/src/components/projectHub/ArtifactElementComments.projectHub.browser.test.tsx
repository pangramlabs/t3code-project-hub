import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectArtifactContent,
  type ProjectHubArtifactCreateCommentInput,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";

const ENV_ID = EnvironmentId.make("env-studio-ready");
const PROJECT_ID = ProjectId.make("proj-studio-ready");
const NOW = "2026-11-30T12:00:00.000Z";

const fixture = vi.hoisted(() => ({ create: vi.fn(), live: false, script: "" }));

vi.mock(import("./artifactStudioLiveData"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { artifactLiveDataEnabledAtom: (() => Atom.make(fixture.live)) as never };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubArtifactCreateComment: {
        ...actual.serverEnvironment.projectHubArtifactCreateComment,
        permissionAtom: (() => allow) as never,
      },
    },
  };
});
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: (async (_: unknown, command: { label: string }) => ({
    _tag: "Success",
    value: command.label.endsWith("artifact-read")
      ? {
          ...loaded,
          content:
            (fixture.live ? '<meta name="t3-studio-sources" content="tasks">' : "") +
            prototypeHtml +
            fixture.script,
        }
      : { versions: [loaded.version], comments: [], shares: [], artifacts: [] },
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { label: string }) =>
    async ({ input }: { input: ProjectHubArtifactCreateCommentInput }) => {
      if (!command.label.endsWith("artifact-create-comment")) throw new Error(command.label);
      fixture.create(input);
      return {
        _tag: "Success",
        value: {
          anchor: {
            ...input,
            id: input.anchorKind === "element" ? "target" : "document",
            rootPostId: "post",
            createdAt: NOW,
            updatedAt: NOW,
            resolvedAt: null,
            resolvedBy: null,
          },
          rootPost: {
            id: "post",
            body: input.body,
            authorKind: "user",
            authorLabel: "You",
            createdAt: NOW,
          },
          replies: [],
        },
      };
    }) as never,
}));
const artifact = {
  id: "art-prototype",
  projectId: PROJECT_ID,
  slug: "prototype",
  title: "Prototype",
  kind: "html",
  mimeType: "text/html",
  summary: "",
  tags: [],
  pinned: false,
  currentVersion: 1,
  sourceThreadId: null,
  sourceRunId: null,
  sourcePath: null,
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
} satisfies ProjectArtifactContent["artifact"];

const loaded: ProjectArtifactContent = {
  artifact,
  version: {
    id: "ver-prototype-1",
    artifactId: artifact.id,
    version: 1,
    sha256: "sha-prototype-1",
    byteSize: 15,
    changeNote: "",
    createdByThreadId: null,
    createdByRunId: null,
    createdAt: NOW,
  },
  content: "<p>artifact</p>",
};

const snapshot: ProjectHubSnapshot = {
  projectId: PROJECT_ID,
  config: {
    projectId: PROJECT_ID,
    enabled: true,
    goal: "",
    coordinatorThreadId: null,
    coordinatorModelSelection: null,
    workerModelPreferences: { implementation: null, review: null },
    attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
    dreamConfig: {
      enabled: false,
      modelSelection: null,
      idleMinutes: 30,
      minEvents: 5,
      lastDreamAt: null,
    },
    rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
    reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
    allowCrossProjectMessages: true,
    maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
    inboxCoalesceMs: 1_000,
    createdAt: NOW,
    updatedAt: NOW,
  },
  channels: [],
  tasks: [],
  recentPosts: [],
  memoryFiles: [],
  artifacts: [artifact],
  timers: [],
  outbox: [],
  recentInbox: [],
  recentDreamRuns: [],
  circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  revision: 1,
};

const prototypeHtml = `
<style>body{margin:0;height:2400px}section button{position:absolute;top:50px;left:40px;width:200px;height:50px}nav{position:fixed;top:0}</style>
<nav><button id="toggle">Toggle scene</button><button id="scroll">Scroll</button></nav>
<section id="scene"><button id="start">Start standup</button></section>
<script>
function report(status){parent.parent.postMessage({type:"fixture",status},"*")}
document.querySelector("#start").addEventListener("click",()=>report("clicked"));
document.querySelector("#start").addEventListener("pointerdown",()=>report("pressed"));
document.querySelector("#toggle").addEventListener("click",()=>{scene.hidden=!scene.hidden});
document.querySelector("#scroll").addEventListener("click",()=>scrollTo(0,1200));
function observe(){
 const root=document.querySelector("[data-t3-comment-overlay]")?.shadowRoot;
 const pin=root?.querySelector("button");
 if(root?.firstElementChild.style.display==="block") report("highlight");
 if(pin) report(pin.hidden?"hidden":"pin-"+pin.textContent);
}
new MutationObserver(() => {
 const root=document.querySelector("[data-t3-comment-overlay]")?.shadowRoot;
 if(root) new MutationObserver(observe).observe(root,{attributes:true,subtree:true,childList:true});
 observe();
}).observe(document.documentElement,{childList:true});
addEventListener("scroll",()=>{if(scrollY===0 || scrollY===1200) report(scrollY?"down":"top")});
addEventListener("message",e=>{
 if(e.data!=="spoof")return;
 parent.parent.postMessage({type:"pick",selector:"#start",quote:"spoof"},"*");
 document.querySelector("#start").click();
 report("spoofed");
});
report("ready");
</script>`;

async function setup({ live = false, expanded = false, script = "" }) {
  fixture.live = live;
  fixture.script = script;
  fixture.create.mockClear();
  const events: string[] = [];
  const receive = (event: MessageEvent) => {
    if (event.data?.type === "fixture") events.push(event.data.status);
  };
  await using stack = new AsyncDisposableStack();
  window.addEventListener("message", receive);
  stack.defer(() => window.removeEventListener("message", receive));
  await page.viewport(1600, 900);
  const screen = stack.use(
    await render(
      <div className="flex h-screen w-screen flex-col">
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          workspaceRoot="/repo"
          snapshot={snapshot}
          expanded={expanded}
          requestedArtifactId={artifact.id}
        />
      </div>,
    ),
  );
  const wait = (status: string) => vi.waitFor(() => expect(events).toContain(status));
  await wait("ready");
  const frame = screen.container.querySelector("iframe")!;
  const click = (x: number, y: number) => userEvent.click(frame, { position: { x, y } });
  const toggle = screen.getByRole("button", { name: "Comment on element" });
  return Object.assign(stack.move(), { screen, frame, click, toggle, events, wait });
}

it("keeps the comment port private when the artifact replaces the message data getter", async () => {
  await using app = await setup({
    script: `<script>
    const read = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data").get;
    Object.defineProperty(MessageEvent.prototype, "data", {get() {
      const value = read.call(this);
      if (this.currentTarget instanceof MessagePort && value.type === "sync") {
        report("captured");
        if (value.mode === "draft") this.currentTarget.postMessage({type: "cancel"});
      }
      return value;
    }});
  </script>`,
  });
  const { screen, frame, click, toggle, events, wait } = app;
  await userEvent.click(toggle);
  await userEvent.hover(frame, { position: { x: 100, y: 75 } });
  await wait("highlight");
  expect(events).not.toContain("captured");
  const composer = screen.getByLabelText("Inline comment text");
  await expect.element(composer).not.toBeInTheDocument();
  await click(100, 75);
  await userEvent.type(composer, "Keep this draft");
  await expect.element(composer).toHaveValue("Keep this draft");
  expect(events).not.toContain("captured");
});

it("hides a positional Save pin while the same path belongs to the Delete tab", async () => {
  await using app = await setup({
    script: `<script>
    const nav = document.querySelector("nav");
    nav.innerHTML = '<button style="width:80px">Tab 1</button><button style="width:80px">Tab 2</button>';
    function show(label) { scene.innerHTML = "<button>" + label + "</button>"; }
    nav.children[0].onclick = () => show("Save");
    nav.children[1].onclick = () => show("Delete");
    show("Save");
  </script>`,
  });
  const { screen, click, toggle, events, wait } = app;
  await userEvent.click(toggle);
  await click(100, 75);
  await userEvent.type(screen.getByLabelText("Inline comment text"), "Save feedback");
  await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
  expect(fixture.create).toHaveBeenCalledWith(
    expect.objectContaining({ elementSelector: "#scene > button", quote: "button “Save”" }),
  );
  await wait("pin-1");
  events.length = 0;
  await click(120, 10);
  const missing = screen.getByText("Not in current view");
  await expect.element(missing).toBeVisible();
  await wait("hidden");
  events.length = 0;
  await click(40, 10);
  await wait("pin-1");
  await expect.element(missing).not.toBeInTheDocument();
});

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  "picks only trusted clicks, follows scenes and focuses threads (Studio %s, expanded %s)",
  async (live, expanded) => {
    await using app = await setup({ live, expanded });
    const { screen, frame, click, toggle, events, wait } = app;
    await click(100, 75);
    await wait("clicked");
    await userEvent.click(toggle);
    await userEvent.hover(frame, { position: { x: 100, y: 75 } });
    await wait("highlight");
    await click(315, 140);
    await userEvent.keyboard("{Escape}");
    await expect.element(toggle).toBeVisible();
    await userEvent.click(toggle);
    frame.contentWindow!.frames[0]!.postMessage("spoof", "*");
    await wait("spoofed");
    const composer = screen.getByLabelText("Inline comment text");
    await expect.element(composer).not.toBeInTheDocument();
    await click(100, 75);
    await expect.element(composer).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(toggle).toBeVisible();
    await expect.element(composer).not.toBeInTheDocument();
    if (expanded)
      await expect
        .element(screen.getByRole("button", { name: "Exit expanded view" }))
        .toBeVisible();
    await userEvent.click(toggle);
    await click(100, 75);
    await userEvent.type(composer, "Move this action");
    expect(fixture.create).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    expect(fixture.create).toHaveBeenCalledWith(
      expect.objectContaining({
        anchorKind: "element",
        elementSelector: "#start",
        quote: "button “Start standup”",
        body: "Move this action",
      }),
    );
    await wait("pin-1");
    expect(events.filter((event) => event === "clicked")).toHaveLength(1);
    expect(events.filter((event) => event === "pressed")).toHaveLength(1);
    await click(240, 50);
    const thread = screen.getByRole("button", { name: /1 Element comment/ });
    await expect.element(thread).toHaveFocus();
    await click(35, 10);
    await wait("hidden");
    const missing = screen.getByText("Not in current view");
    await expect.element(missing).toBeVisible();
    events.length = 0;
    await click(35, 10);
    await wait("pin-1");
    await expect.element(missing).not.toBeInTheDocument();
    await click(115, 10);
    await wait("down");
    events.length = 0;
    await userEvent.click(thread);
    await wait("top");
    await wait("highlight");
    await userEvent.type(screen.getByLabelText("Document comment text"), "General feedback");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    expect(fixture.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        anchorKind: "document",
        quote: "",
        body: "General feedback",
        startOffset: 0,
        endOffset: 0,
      }),
    );
  },
);
