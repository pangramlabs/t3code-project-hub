import type { LiveActivityLayout } from "expo-widgets";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@expo/ui/swift-ui", () => ({
  HStack: "HStack",
  Image: "Image",
  Link: "Link",
  Spacer: "Spacer",
  Text: "Text",
  VStack: "VStack",
  ZStack: "ZStack",
}));

vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const modifier = (value: unknown) => value;
  return {
    accessibilityElement: modifier,
    accessibilityLabel: modifier,
    activityBackgroundTint: modifier,
    buttonStyle: modifier,
    containerBackground: modifier,
    font: modifier,
    foregroundStyle: modifier,
    frame: modifier,
    layoutPriority: modifier,
    lineLimit: modifier,
    minimumScaleFactor: modifier,
    padding: modifier,
    resizable: modifier,
    widgetURL: (value: string) => ({ widgetURL: value }),
  };
});

// Hand back the layout function so the test can render it with a chosen environment.
vi.mock("expo-widgets", () => ({
  createLiveActivity: (_name: string, layout: unknown) => layout,
  createWidget: (_name: string, layout: unknown) => layout,
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: undefined,
  },
}));

import AgentActivity, {
  AgentActivityLayout,
  type AgentActivityProps,
  type AgentActivityRowProps,
} from "./AgentActivity";
import { AgentActivityWidget } from "./AgentActivityWidget";
import {
  bindWidgetLayoutDefaultIdentity,
  buildWidgetDeepLink,
  resolveWidgetAppIdentity,
} from "./widgetAppIdentity";

const render = AgentActivity as unknown as (
  props: AgentActivityProps,
  environment: unknown,
) => LiveActivityLayout;

function row(overrides: Partial<AgentActivityRowProps>): AgentActivityRowProps {
  return {
    environmentId: "env-1",
    threadId: "thread-1",
    projectTitle: "Project",
    threadTitle: "Thread",
    modelTitle: "Model",
    phase: "running",
    status: "Working",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deepLink: "/threads/env-1/thread-1",
    ...overrides,
  };
}

describe("AgentActivity", () => {
  it("drops the agent count from the expanded Dynamic Island once the activity is stale", () => {
    const layout = render(
      {
        title: "Agents",
        subtitle: "",
        activeCount: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({}), row({ threadId: "thread-2", phase: "starting" })],
      },
      {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isLiquidGlassAvailable: false,
        isStale: true,
        widgetRenderingMode: "fullColor",
      },
    );
    const expandedLeading = JSON.stringify(layout.expandedLeading);
    expect(expandedLeading).not.toContain('"children":"2"');
    expect(expandedLeading).toContain('"children":"Out of date"');
  });

  it("routes Live Activity and Home Screen widget taps via the personal custom URL scheme and hides T3Mark when showBrandLogo is false", () => {
    const identity = resolveWidgetAppIdentity({
      scheme: "project-hub",
      name: "Project Hub",
      extra: { personalOverlay: true },
    });
    expect(identity).toEqual({
      urlScheme: "project-hub",
      appName: "Project Hub",
      showBrandLogo: false,
    });
    expect(buildWidgetDeepLink("/threads/env-1/thread-1", identity.urlScheme)).toBe(
      "project-hub://threads/env-1/thread-1",
    );

    const liveLayout = render(
      {
        urlScheme: identity.urlScheme,
        appName: identity.appName,
        showBrandLogo: identity.showBrandLogo,
        title: identity.appName,
        subtitle: "",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({})],
      },
      {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isLiquidGlassAvailable: false,
        isStale: false,
        widgetRenderingMode: "fullColor",
      },
    );
    const liveBannerJson = JSON.stringify(liveLayout.banner);
    expect(liveBannerJson).toContain('"widgetURL":"project-hub://threads/env-1/thread-1"');
    expect(liveBannerJson).not.toContain("t3code://");
    expect(liveBannerJson).not.toContain("T3Mark");

    const widgetTree = AgentActivityWidget(
      {
        urlScheme: identity.urlScheme,
        appName: identity.appName,
        showBrandLogo: identity.showBrandLogo,
        activities: [row({})],
      },
      {
        colorScheme: "dark",
        widgetFamily: "systemMedium",
        widgetRenderingMode: "fullColor",
        isLuminanceReduced: false,
      } as Parameters<typeof AgentActivityWidget>[1],
    );
    const widgetJson = JSON.stringify(widgetTree);
    expect(widgetJson).toContain('"widgetURL":"project-hub://threads/env-1/thread-1"');
    expect(widgetJson).not.toContain("t3code://");
    expect(widgetJson).not.toContain("T3Mark");

    const emptyWidgetTree = AgentActivityWidget(
      {
        appName: identity.appName,
        showBrandLogo: identity.showBrandLogo,
      },
      {
        colorScheme: "dark",
        widgetFamily: "accessoryRectangular",
        widgetRenderingMode: "fullColor",
        isLuminanceReduced: false,
      } as Parameters<typeof AgentActivityWidget>[1],
    );
    const emptyWidgetJson = JSON.stringify(emptyWidgetTree);
    expect(emptyWidgetJson).toContain("Open Project Hub to load agent activity");
    expect(emptyWidgetJson).toContain('"children":"Project Hub"');
  });

  it("preserves personal overlay scheme and hides T3Mark when relay APNs payloads omit identity props, while upstream defaults keep t3code:// and T3Mark", () => {
    const relayPayloadWithoutIdentity: AgentActivityProps = {
      title: "T3 Code",
      subtitle: "",
      activeCount: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
      activities: [row({})],
    };
    const liveEnv = {
      colorScheme: "dark",
      isLuminanceReduced: false,
      isLiquidGlassAvailable: false,
      isStale: false,
      widgetRenderingMode: "fullColor",
    };

    const personalIdentity = resolveWidgetAppIdentity({
      scheme: "project-hub",
      name: "Project Hub",
      extra: { personalOverlay: true },
    });
    const personalLiveActivity = bindWidgetLayoutDefaultIdentity(
      AgentActivityLayout,
      personalIdentity,
    ) as unknown as (props: AgentActivityProps, environment: unknown) => LiveActivityLayout;
    const personalBannerJson = JSON.stringify(
      personalLiveActivity(relayPayloadWithoutIdentity, liveEnv).banner,
    );
    expect(personalBannerJson).toContain('"widgetURL":"project-hub://threads/env-1/thread-1"');
    expect(personalBannerJson).not.toContain("t3code://");
    expect(personalBannerJson).not.toContain("T3Mark");

    // Simulate expo-widgets' Babel string serialization + iOS WidgetKit `context.evaluateScript("(\(layout))")`.
    const serializedStubLayout =
      "function(props,env){return {scheme:props.urlScheme,appName:props.appName,showBrandLogo:props.showBrandLogo,activeCount:props.activeCount,envScheme:env.colorScheme};}";
    const wrappedPersonalString = bindWidgetLayoutDefaultIdentity(
      serializedStubLayout,
      personalIdentity,
    );
    const evaluatePersonal = new Function(`return (${wrappedPersonalString});`)() as (
      props: AgentActivityProps,
      env: unknown,
    ) => {
      readonly scheme: string;
      readonly appName: string;
      readonly showBrandLogo: boolean;
      readonly activeCount: number;
      readonly envScheme: string;
    };
    expect(evaluatePersonal(relayPayloadWithoutIdentity, liveEnv)).toEqual({
      scheme: "project-hub",
      appName: "Project Hub",
      showBrandLogo: false,
      activeCount: 1,
      envScheme: "dark",
    });

    const personalWidget = bindWidgetLayoutDefaultIdentity(AgentActivityWidget, personalIdentity);
    const personalEmptyWidgetJson = JSON.stringify(
      personalWidget(undefined, {
        colorScheme: "dark",
        widgetFamily: "accessoryRectangular",
        widgetRenderingMode: "fullColor",
        isLuminanceReduced: false,
      } as Parameters<typeof AgentActivityWidget>[1]),
    );
    expect(personalEmptyWidgetJson).toContain("Open Project Hub to load agent activity");
    expect(personalEmptyWidgetJson).not.toContain("T3Mark");

    // Upstream default build preserves t3code:// and T3Mark when relay payloads omit identity props.
    const upstreamIdentity = resolveWidgetAppIdentity({
      scheme: "t3code",
      name: "T3 Code",
      extra: { personalOverlay: false },
    });
    const upstreamLiveActivity = bindWidgetLayoutDefaultIdentity(
      AgentActivityLayout,
      upstreamIdentity,
    ) as unknown as (props: AgentActivityProps, environment: unknown) => LiveActivityLayout;
    const upstreamBannerJson = JSON.stringify(
      upstreamLiveActivity(relayPayloadWithoutIdentity, liveEnv).banner,
    );
    expect(upstreamBannerJson).toContain('"widgetURL":"t3code://threads/env-1/thread-1"');
    expect(upstreamBannerJson).toContain("T3Mark");

    const wrappedUpstreamString = bindWidgetLayoutDefaultIdentity(
      serializedStubLayout,
      upstreamIdentity,
    );
    const evaluateUpstream = new Function(`return (${wrappedUpstreamString});`)() as (
      props: AgentActivityProps,
      env: unknown,
    ) => {
      readonly scheme: string;
      readonly appName: string;
      readonly showBrandLogo: boolean;
    };
    expect(evaluateUpstream(relayPayloadWithoutIdentity, liveEnv)).toMatchObject({
      scheme: "t3code",
      appName: "T3 Code",
      showBrandLogo: true,
    });
  });

  it("derives personal widget defaults when only personal overlay env flag is present without EXPO_PUBLIC_T3_WIDGET_APP_NAME/URL_SCHEME", () => {
    expect(
      resolveWidgetAppIdentity(undefined, {
        personalOverlay: "1",
      }),
    ).toEqual({
      urlScheme: "projecthub",
      appName: "Project Hub",
      showBrandLogo: false,
    });

    expect(
      resolveWidgetAppIdentity(undefined, {
        personalOverlay: "1",
        allowOfficialScheme: "1",
      }),
    ).toEqual({
      urlScheme: "t3code",
      appName: "Project Hub",
      showBrandLogo: false,
    });
  });

  it("renders running and waiting children summaries on Lock Screen banner, Dynamic Island expanded, and Home Screen widget, and hides them when stale", () => {
    const coordinatorRow = row({
      threadTitle: "Coordinator · t3code",
      projectTitle: "t3code",
      phase: "running",
      status: "Working",
      children: {
        activeCount: 3,
        titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
        waitingCount: 0,
      },
    });
    const waitingCoordinatorRow = row({
      threadTitle: "Coordinator · t3code",
      projectTitle: "t3code",
      phase: "waiting_for_input",
      status: "Input",
      children: {
        activeCount: 3,
        titles: ["#65 (i18n regen)", "#72 (desktop self-update)", "#80 (branding)"],
        waitingCount: 1,
      },
    });
    const liveEnv = {
      colorScheme: "dark",
      isLuminanceReduced: false,
      isLiquidGlassAvailable: false,
      isStale: false,
      widgetRenderingMode: "fullColor",
    };

    const workingLayout = render(
      {
        title: "T3 Code",
        subtitle: "Agent work in progress",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [coordinatorRow],
      },
      liveEnv,
    );
    const expectedWorking = "3 agents working · #72 (desktop self-update), #65 (i18n regen)…";
    expect(JSON.stringify(workingLayout.banner)).toContain(expectedWorking);
    expect(JSON.stringify(workingLayout.bannerSmall)).toContain(expectedWorking);
    expect(JSON.stringify(workingLayout.expandedBottom)).toContain(expectedWorking);

    const waitingLayout = render(
      {
        title: "T3 Code",
        subtitle: "Agent work in progress",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [waitingCoordinatorRow],
      },
      liveEnv,
    );
    const expectedWaiting =
      "3 agents · 1 waiting · #65 (i18n regen), #72 (desktop self-update), #80 (branding)";
    expect(JSON.stringify(waitingLayout.banner)).toContain(expectedWaiting);
    expect(JSON.stringify(waitingLayout.expandedBottom)).toContain(expectedWaiting);

    const staleLayout = render(
      {
        title: "T3 Code",
        subtitle: "Agent work in progress",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [coordinatorRow],
      },
      { ...liveEnv, isStale: true },
    );
    expect(JSON.stringify(staleLayout.banner)).not.toContain("agents working");
    expect(JSON.stringify(staleLayout.expandedBottom)).not.toContain("agents working");

    const mediumWidget = AgentActivityWidget(
      {
        activeCount: 1,
        activities: [coordinatorRow],
      },
      {
        colorScheme: "dark",
        widgetFamily: "systemMedium",
        widgetRenderingMode: "fullColor",
        isLuminanceReduced: false,
      } as Parameters<typeof AgentActivityWidget>[1],
    );
    expect(JSON.stringify(mediumWidget)).toContain(expectedWorking);

    const smallWidget = AgentActivityWidget(
      {
        activeCount: 1,
        activities: [coordinatorRow],
      },
      {
        colorScheme: "dark",
        widgetFamily: "systemSmall",
        widgetRenderingMode: "fullColor",
        isLuminanceReduced: false,
      } as Parameters<typeof AgentActivityWidget>[1],
    );
    expect(JSON.stringify(smallWidget)).toContain("Working · 3 agents working");
  });

  it("renders localized children summaries on APNs remote updates without props.text using baked layout defaults", () => {
    const liveEnv = {
      colorScheme: "dark",
      isLuminanceReduced: false,
      isLiquidGlassAvailable: false,
      isStale: false,
      widgetRenderingMode: "fullColor",
    };
    const germanDefaults = {
      outOfDate: "Veraltet",
      failed: "Fehlgeschlagen",
      done: "Fertig",
      workFailed: "Agentenarbeit fehlgeschlagen",
      workCompleted: "Agentenarbeit abgeschlossen",
      statusOutOfDate: "Agentenstatus veraltet",
      approval: "Freigabe",
      input: "Eingabe",
      noActiveAgents: "Keine aktiven Agenten",
      activeAgents: { "1": "1 aktiver Agent" },
      active: { "1": "1 aktiv" },
      needAttention: { "1": "1 benötigt Aufmerksamkeit" },
      needYou: { "1": "1 braucht dich" },
      childrenTemplates: {
        locale: "de",
        working: { one: "{count} Agent arbeitet", other: "{count} Agenten arbeiten" },
        waiting: { one: "{count} Agent wartet", other: "{count} Agenten warten" },
        mixed: {
          "one:one": "{activeCount} Agent · {waitingCount} wartet",
          "one:other": "{activeCount} Agent · {waitingCount} warten",
          "other:one": "{activeCount} Agenten · {waitingCount} wartet",
          "other:other": "{activeCount} Agenten · {waitingCount} warten",
        },
      },
    };
    const identity = resolveWidgetAppIdentity({
      scheme: "t3code",
      name: "T3 Code",
      extra: { personalOverlay: false },
    });
    const localizedLiveActivity = bindWidgetLayoutDefaultIdentity(
      AgentActivityLayout,
      identity,
      germanDefaults,
    ) as unknown as (props: AgentActivityProps, environment: unknown) => LiveActivityLayout;

    // Simulate an APNs remote update payload that omits `text` completely.
    const remoteWorkingLayout = localizedLiveActivity(
      {
        title: "T3 Code",
        subtitle: "Agent work in progress",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [
          row({
            threadTitle: "Coordinator · t3code",
            projectTitle: "t3code",
            children: {
              activeCount: 4,
              titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
              waitingCount: 1,
            },
          }),
        ],
      },
      liveEnv,
    );
    expect(JSON.stringify(remoteWorkingLayout.banner)).toContain(
      "4 Agenten · 1 wartet · #72 (desktop self-update), #65 (i18n regen)…",
    );
    expect(JSON.stringify(remoteWorkingLayout.banner)).toContain("1 aktiver Agent");

    // Also verify the serialized Babel string path used inside WidgetKit's JSContext.
    const serializedStub =
      "function(props){return {hasText:Boolean(props.text),locale:props.text&&props.text.childrenTemplates&&props.text.childrenTemplates.locale};}";
    const wrapped = bindWidgetLayoutDefaultIdentity(serializedStub, identity, germanDefaults);
    const evaluate = new Function(`return (${wrapped});`)() as (props: AgentActivityProps) => {
      readonly hasText: boolean;
      readonly locale: string;
    };
    expect(
      evaluate({
        title: "T3 Code",
        subtitle: "",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({})],
      }),
    ).toEqual({ hasText: true, locale: "de" });
  });

  it("renders row.summary beneath the title across Live Activity and widget sizes while prioritizing waiting children", () => {
    const liveEnv = {
      colorScheme: "dark",
      isLuminanceReduced: false,
      isLiquidGlassAvailable: false,
      isStale: false,
      widgetRenderingMode: "fullColor",
    };
    const completedRow = row({
      threadTitle: "Refactor auth",
      projectTitle: "T3 Code",
      phase: "completed",
      status: "Done",
      summary: "Auth middleware refactored; 14/14 tests pass",
    });
    const layout = render(
      {
        title: "T3 Code",
        subtitle: "Agent work completed",
        activeCount: 0,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [completedRow],
      },
      liveEnv,
    );
    expect(JSON.stringify(layout.banner)).toContain("Auth middleware refactored; 14/14 tests pass");
    expect(JSON.stringify(layout.bannerSmall)).toContain(
      "Auth middleware refactored; 14/14 tests pass",
    );
    expect(JSON.stringify(layout.expandedBottom)).toContain(
      "Auth middleware refactored; 14/14 tests pass",
    );

    // Waiting child takes priority over row.summary so blockers stay visible without adding extra lines.
    const waitingParent = row({
      threadTitle: "Coordinator · T3 Code",
      projectTitle: "T3 Code",
      phase: "running",
      status: "Working",
      summary: "Reviewing worker PRs",
      children: {
        activeCount: 2,
        titles: ["Worker A"],
        waitingCount: 1,
      },
    });
    const waitingLayout = render(
      {
        title: "T3 Code",
        subtitle: "Agent work in progress",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [waitingParent],
      },
      liveEnv,
    );
    const waitingBanner = JSON.stringify(waitingLayout.banner);
    expect(waitingBanner).toContain("2 agents · 1 waiting · Worker A…");
    expect(waitingBanner).not.toContain("Reviewing worker PRs");

    // Stale Live Activity hides summary on in-flight rows while keeping it on completed rows.
    const staleLayout = render(
      {
        title: "T3 Code",
        subtitle: "",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({ phase: "running", summary: "Old progress note" }), completedRow],
      },
      { ...liveEnv, isStale: true },
    );
    const staleBanner = JSON.stringify(staleLayout.banner);
    expect(staleBanner).not.toContain("Old progress note");
    expect(staleBanner).toContain("Auth middleware refactored; 14/14 tests pass");

    // Home Screen widget renders summary in both medium and small families.
    const mediumWidget = AgentActivityWidget(
      {
        title: "T3 Code",
        subtitle: "Agent work completed",
        activeCount: 0,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [completedRow],
      },
      {
        colorScheme: "dark",
        widgetFamily: "systemMedium",
        widgetRenderingMode: "fullColor",
      } as never,
    );
    expect(JSON.stringify(mediumWidget)).toContain("Auth middleware refactored; 14/14 tests pass");

    const smallWidget = AgentActivityWidget(
      {
        title: "T3 Code",
        subtitle: "Agent work completed",
        activeCount: 0,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [completedRow],
      },
      {
        colorScheme: "dark",
        widgetFamily: "systemSmall",
        widgetRenderingMode: "fullColor",
      } as never,
    );
    expect(JSON.stringify(smallWidget)).toContain(
      "Done · Auth middleware refactored; 14/14 tests pass",
    );

    // Small and accessory widgets match medium priority: waiting children > summary > working children.
    const workingParentWithSummary = row({
      threadTitle: "Coordinator · T3 Code",
      projectTitle: "T3 Code",
      phase: "running",
      status: "Working",
      summary: "Reviewing worker PRs",
      children: {
        activeCount: 2,
        titles: ["Worker A", "Worker B"],
        waitingCount: 0,
      },
    });
    for (const widgetFamily of ["systemSmall", "accessoryRectangular"] as const) {
      const workingTree = AgentActivityWidget(
        {
          title: "T3 Code",
          subtitle: "Agent work in progress",
          activeCount: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          activities: [workingParentWithSummary],
        },
        {
          colorScheme: "dark",
          widgetFamily,
          widgetRenderingMode: "fullColor",
        } as never,
      );
      expect(JSON.stringify(workingTree)).toContain("Working · Reviewing worker PRs");
      expect(JSON.stringify(workingTree)).not.toContain("2 agents working");

      const waitingTree = AgentActivityWidget(
        {
          title: "T3 Code",
          subtitle: "Agent work in progress",
          activeCount: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          activities: [waitingParent],
        },
        {
          colorScheme: "dark",
          widgetFamily,
          widgetRenderingMode: "fullColor",
        } as never,
      );
      expect(JSON.stringify(waitingTree)).toContain("Working · 2 agents · 1 waiting");
      expect(JSON.stringify(waitingTree)).not.toContain("Reviewing worker PRs");
    }
  });
});
