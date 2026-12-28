import { HStack, Image, Link, Spacer, Text, VStack, ZStack } from "@expo/ui/swift-ui";
import Constants from "expo-constants";
import type { ComponentProps } from "react";
import {
  accessibilityElement,
  accessibilityLabel,
  activityBackgroundTint,
  buttonStyle,
  font,
  foregroundStyle,
  frame,
  layoutPriority,
  lineLimit,
  minimumScaleFactor,
  padding,
  resizable,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import {
  createLiveActivity,
  type LiveActivityComponent,
  type LiveActivityLayout,
} from "expo-widgets";

import { bindWidgetLayoutDefaultIdentity, resolveWidgetAppIdentity } from "./widgetAppIdentity";

type LiveActivityEnvironment = Parameters<LiveActivityComponent<AgentActivityProps>>[1];

export type AgentActivityPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export interface AgentActivityChildrenProps {
  readonly activeCount: number;
  readonly titles: ReadonlyArray<string>;
  readonly waitingCount: number;
}

export interface AgentActivityRowProps {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly modelTitle: string;
  readonly phase: AgentActivityPhase;
  readonly status: string;
  readonly summary?: string;
  readonly updatedAt: string;
  readonly deepLink: string;
  readonly children?: AgentActivityChildrenProps;
}

export interface AgentActivityChildrenTemplates {
  readonly locale?: string;
  readonly working: Readonly<Record<string, string>>;
  readonly waiting: Readonly<Record<string, string>>;
  readonly mixed: Readonly<Record<string, string>>;
}

/**
 * Copy for the widget extension, which runs without the app's catalogs. Count-keyed tables and
 * plural-category templates are also baked into the registered Live Activity layout so remote
 * APNs updates render in the user's active UI language.
 */
export interface AgentActivityText {
  readonly outOfDate: string;
  readonly failed: string;
  readonly done: string;
  readonly workFailed: string;
  readonly workCompleted: string;
  readonly statusOutOfDate: string;
  readonly approval: string;
  readonly input: string;
  readonly noActiveAgents: string;
  readonly activeAgents: Readonly<Record<string, string>>;
  readonly active: Readonly<Record<string, string>>;
  readonly needAttention: Readonly<Record<string, string>>;
  readonly needYou: Readonly<Record<string, string>>;
  readonly childrenLabels?: Readonly<Record<string, string>>;
  readonly childrenTemplates?: AgentActivityChildrenTemplates;
}

export interface AgentActivityProps {
  readonly text?: AgentActivityText;
  readonly urlScheme?: string;
  readonly appName?: string;
  readonly showBrandLogo?: boolean;
  readonly title: string;
  readonly subtitle: string;
  readonly activeCount: number;
  readonly updatedAt: string;
  readonly activities: ReadonlyArray<AgentActivityRowProps>;
}

// Widget serialization excludes module helpers; use only imported view/modifier factories.
function AgentActivity(
  props: AgentActivityProps,
  environment: LiveActivityEnvironment,
): LiveActivityLayout {
  "widget";

  const text = props.text;
  // Hierarchical foregrounds inherit system tint and vibrancy.
  type Foreground = Parameters<typeof foregroundStyle>[0];
  const primaryForeground = { type: "hierarchical", style: "primary" } as const;
  const secondaryForeground = { type: "hierarchical", style: "secondary" } as const;
  const monochrome =
    environment.widgetRenderingMode === "accented" || environment.widgetRenderingMode === "vibrant";

  // iPhone uses dark Live Activity material, macOS light; choose the web palette variant by color scheme.
  const isLightScheme = environment.colorScheme === "light";
  const phaseTint = (phase: AgentActivityPhase | undefined): Foreground => {
    if (environment.isLuminanceReduced) {
      return secondaryForeground;
    }
    if (monochrome) {
      return primaryForeground;
    }
    switch (phase) {
      case "waiting_for_approval":
        return isLightScheme ? "#d97706" : "#fcd34d";
      case "waiting_for_input":
        return isLightScheme ? "#4f46e5" : "#a5b4fc";
      case "failed":
        return isLightScheme ? "#dc2626" : "#fca5a5";
      case "completed":
        return isLightScheme ? "#059669" : "#6ee7b7";
      case "stale":
        return secondaryForeground;
      case "starting":
      case "running":
      default:
        return isLightScheme ? "#0284c7" : "#7dd3fc";
    }
  };

  const phasePriority = (phase: AgentActivityPhase): number => {
    if (phase === "waiting_for_approval" || phase === "waiting_for_input") return 0;
    if (phase === "failed") return 1;
    if (phase === "running" || phase === "starting") return 2;
    return 3;
  };
  // Mark in-flight rows stale after expiry so they cannot claim agents still work.
  const activities: ReadonlyArray<AgentActivityRowProps> = environment.isStale
    ? props.activities.map((row) =>
        row.phase === "completed" || row.phase === "failed"
          ? row
          : { ...row, phase: "stale", status: text?.outOfDate ?? "Out of date" },
      )
    : props.activities;
  const ordered = [...activities].sort((a, b) => phasePriority(a.phase) - phasePriority(b.phase));
  const row0 = ordered[0];
  const row1 = ordered[1];
  const row2 = ordered[2];
  const row3 = ordered[3];
  const row4 = ordered[4];

  const attentionRows = activities.filter(
    (row) => row.phase === "waiting_for_approval" || row.phase === "waiting_for_input",
  );
  const attentionRow = attentionRows[0];
  const failedRow = activities.find((row) => row.phase === "failed");
  const heroRow = attentionRow ?? failedRow ?? row0;
  const tint = phaseTint(heroRow?.phase);
  const headerTint = attentionRow
    ? phaseTint(attentionRow.phase)
    : failedRow
      ? phaseTint(failedRow.phase)
      : tint;

  const allDone = props.activeCount === 0;
  const doneLabel = failedRow ? (text?.failed ?? "Failed") : (text?.done ?? "Done");
  const outcomeLabel = failedRow
    ? (text?.workFailed ?? "Agent work failed")
    : (text?.workCompleted ?? "Agent work completed");

  const agentWord = props.activeCount === 1 ? "agent" : "agents";
  const agentsLabel = allDone
    ? outcomeLabel
    : environment.isStale
      ? (text?.statusOutOfDate ?? "Agent status out of date")
      : (text?.activeAgents[String(props.activeCount)] ??
        `${props.activeCount} active ${agentWord}`);
  const attentionSuffix =
    attentionRows.length > 0
      ? (text?.needAttention[String(attentionRows.length)] ??
        `${attentionRows.length} need${attentionRows.length === 1 ? "s" : ""} attention`)
      : "";
  const activeLabel = allDone
    ? doneLabel
    : environment.isStale
      ? (text?.outOfDate ?? "Out of date")
      : (text?.active[String(props.activeCount)] ?? `${props.activeCount} active`);
  const showCompactGlyph = !attentionRow && !failedRow && !allDone && !environment.isStale;
  const summary = attentionSuffix || activeLabel;

  // Widget taps target the containing app's configured URL scheme so personal coexistence builds open themselves.
  const urlScheme = props.urlScheme?.trim() || "t3code";
  const showBrandLogo = props.showBrandLogo !== false;
  const rowDeepLink = (row: AgentActivityRowProps | undefined): string | null =>
    row && row.deepLink.startsWith("/") && !row.deepLink.startsWith("//")
      ? `${urlScheme}://${row.deepLink.slice(1)}`
      : null;
  const deepLink = rowDeepLink(attentionRow ?? row0);
  const linkModifiers = deepLink ? [widgetURL(deepLink)] : [];

  type SFName = NonNullable<ComponentProps<typeof Image>["systemName"]>;
  const phaseSymbol = (phase: AgentActivityPhase): SFName => {
    switch (phase) {
      case "waiting_for_approval":
        return "exclamationmark.circle.fill";
      case "waiting_for_input":
        return "questionmark.circle.fill";
      case "failed":
        return "xmark.octagon.fill";
      case "completed":
        return "checkmark.circle.fill";
      case "starting":
        return "circle.dotted";
      case "stale":
        return "clock.arrow.circlepath";
      case "running":
      default:
        // Matches the thread list's Working indicator.
        return "circle.dashed";
    }
  };

  // SF Symbols, like the logo, ignore frame/foregroundStyle applied directly to
  // the image; size + tint them through a container the resizable symbol fills.
  const renderGlyph = (
    systemName: SFName,
    size: number,
    color: Foreground,
    modifiers: typeof linkModifiers = [],
  ) => (
    <HStack
      modifiers={[frame({ width: size, height: size }), foregroundStyle(color), ...modifiers]}
    >
      <Image systemName={systemName} modifiers={[resizable()]} />
    </HStack>
  );

  const pluralCategory = (count: number, loc: string | undefined): string => {
    if (typeof Intl !== "undefined" && typeof Intl.PluralRules === "function") {
      try {
        return new Intl.PluralRules(loc || "en").select(count);
      } catch {
        // Fall through to simple singular/plural fallback.
      }
    }
    return count === 1 ? "one" : "other";
  };

  const formatChildrenPrefix = (children: AgentActivityChildrenProps): string => {
    const key = `${children.activeCount}:${children.waitingCount}`;
    const exact = text?.childrenLabels?.[key];
    if (exact) return exact;
    const templates = text?.childrenTemplates;
    if (templates) {
      const activeCat = pluralCategory(children.activeCount, templates.locale);
      if (children.waitingCount === 0) {
        const pattern = templates.working[activeCat] ?? templates.working.other;
        if (pattern) return pattern.replace("{count}", String(children.activeCount));
      } else if (children.waitingCount >= children.activeCount) {
        const pattern = templates.waiting[activeCat] ?? templates.waiting.other;
        if (pattern) return pattern.replace("{count}", String(children.activeCount));
      } else {
        const waitingCat = pluralCategory(children.waitingCount, templates.locale);
        const pattern =
          templates.mixed[`${activeCat}:${waitingCat}`] ??
          templates.mixed[`${activeCat}:other`] ??
          templates.mixed[`other:${waitingCat}`] ??
          templates.mixed["other:other"];
        if (pattern) {
          return pattern
            .replace("{activeCount}", String(children.activeCount))
            .replace("{waitingCount}", String(children.waitingCount));
        }
      }
    }
    const childWord = children.activeCount === 1 ? "agent" : "agents";
    return children.waitingCount === 0
      ? `${children.activeCount} ${childWord} working`
      : children.waitingCount >= children.activeCount
        ? `${children.activeCount} ${childWord} waiting`
        : `${children.activeCount} ${childWord} · ${children.waitingCount} waiting`;
  };

  const formatChildrenSummary = (children: AgentActivityChildrenProps): string => {
    const prefix = formatChildrenPrefix(children);
    if (children.titles.length === 0) return prefix;
    const suffix = children.activeCount > children.titles.length ? "…" : "";
    return `${prefix} · ${children.titles.join(", ")}${suffix}`;
  };

  const activeChildrenOf = (row: AgentActivityRowProps): AgentActivityChildrenProps | null =>
    !environment.isStale &&
    row.phase !== "completed" &&
    row.phase !== "failed" &&
    row.children &&
    row.children.activeCount > 0
      ? row.children
      : null;

  const rowSummaryOf = (row: AgentActivityRowProps): string | null => {
    if (environment.isStale && row.phase !== "completed" && row.phase !== "failed") {
      return null;
    }
    const trimmed = row.summary?.trim();
    return trimmed ? trimmed : null;
  };

  const renderCompactRowContent = (row: AgentActivityRowProps) => {
    const rowChildren = activeChildrenOf(row);
    const rowSummary = rowSummaryOf(row);
    const header = (
      <HStack spacing={7} alignment="center">
        <Text
          modifiers={[
            font({ weight: "semibold", size: 13 }),
            foregroundStyle(primaryForeground),
            lineLimit(1),
          ]}
        >
          {row.threadTitle}
        </Text>
        {/* Bare texts share shrinkage proportionally; project frames or layoutPriority would prevent balanced truncation. */}
        <Text modifiers={[font({ size: 11 }), foregroundStyle(secondaryForeground), lineLimit(1)]}>
          {row.projectTitle}
        </Text>
        <Spacer minLength={8} />
        <Text
          modifiers={[
            font({ weight: "semibold", size: 11 }),
            foregroundStyle(phaseTint(row.phase)),
            layoutPriority(1),
          ]}
        >
          {row.status}
        </Text>
      </HStack>
    );
    const showWaitingChildren = rowChildren !== null && rowChildren.waitingCount > 0;
    const secondary = showWaitingChildren ? (
      <Text
        modifiers={[
          font({ weight: "medium", size: 11 }),
          foregroundStyle(phaseTint("waiting_for_input")),
          lineLimit(1),
        ]}
      >
        {formatChildrenSummary(rowChildren)}
      </Text>
    ) : rowSummary !== null ? (
      <Text modifiers={[font({ size: 11 }), foregroundStyle(secondaryForeground), lineLimit(1)]}>
        {rowSummary}
      </Text>
    ) : rowChildren !== null ? (
      <Text
        modifiers={[
          font({ weight: "regular", size: 11 }),
          foregroundStyle(secondaryForeground),
          lineLimit(1),
        ]}
      >
        {formatChildrenSummary(rowChildren)}
      </Text>
    ) : null;
    if (!secondary) return header;
    return (
      <VStack alignment="leading" spacing={2}>
        {header}
        {secondary}
      </VStack>
    );
  };

  // widgetURL covers the whole card, so each row links to its own thread.
  const renderCompactRow = (row: AgentActivityRowProps) => {
    const destination = rowDeepLink(row);
    return destination ? (
      <Link destination={destination} modifiers={[buttonStyle("plain")]}>
        {renderCompactRowContent(row)}
      </Link>
    ) : (
      renderCompactRowContent(row)
    );
  };

  // Image views only honor `resizable` directly (frame/foregroundStyle are
  // dropped), so we size it via a container frame the resizable image fills and
  // tint it through the container's foreground style, which the template image
  // inherits.
  const renderLogo = (height: number, color: Foreground, modifiers: typeof linkModifiers = []) => (
    <HStack
      modifiers={[
        frame({ width: showBrandLogo ? height * 1.5 : height, height }),
        foregroundStyle(color),
        ...modifiers,
      ]}
    >
      {showBrandLogo ? (
        <Image assetName="T3Mark" modifiers={[resizable()]} />
      ) : (
        <Image systemName="square.grid.2x2.fill" modifiers={[resizable()]} />
      )}
    </HStack>
  );

  return {
    banner: (
      <VStack
        alignment="leading"
        spacing={6}
        modifiers={[
          padding({ all: 14 }),
          // A clear tint reveals iOS 26's glass material; older hosts keep the standard surface.
          activityBackgroundTint(environment.isLiquidGlassAvailable ? "clear" : null),
          ...(deepLink ? [widgetURL(deepLink)] : []),
        ]}
      >
        <ZStack>
          <HStack spacing={0} alignment="center">
            {renderLogo(13, primaryForeground)}
            <Spacer minLength={0} />
          </HStack>
          <HStack spacing={6} alignment="center">
            <Spacer minLength={0} />
            <Text
              modifiers={[
                font({ weight: "semibold", size: 13 }),
                foregroundStyle(allDone ? headerTint : primaryForeground),
                lineLimit(1),
              ]}
            >
              {agentsLabel}
            </Text>
            {attentionSuffix ? (
              <Text modifiers={[font({ size: 13 }), foregroundStyle(secondaryForeground)]}>·</Text>
            ) : null}
            {attentionSuffix ? (
              <Text
                modifiers={[
                  font({ weight: "semibold", size: 13 }),
                  foregroundStyle(headerTint),
                  lineLimit(1),
                ]}
              >
                {attentionSuffix}
              </Text>
            ) : null}
            <Spacer minLength={0} />
          </HStack>
        </ZStack>
        {row0 ? renderCompactRow(row0) : null}
        {row1 ? renderCompactRow(row1) : null}
        {row2 ? renderCompactRow(row2) : null}
        {row3 ? renderCompactRow(row3) : null}
        {row4 ? renderCompactRow(row4) : null}
      </VStack>
    ),
    bannerSmall: (
      <VStack alignment="leading" spacing={5} modifiers={[padding({ all: 10 })]}>
        <HStack spacing={7} alignment="center">
          {renderLogo(14, primaryForeground)}
          <Text
            modifiers={[
              font({ weight: "bold", size: 13 }),
              foregroundStyle(headerTint),
              lineLimit(1),
            ]}
          >
            {attentionRows.length > 0 ? summary : activeLabel}
          </Text>
          <Spacer minLength={6} />
        </HStack>
        {row0 ? (
          <VStack alignment="leading" spacing={2}>
            <HStack spacing={7} alignment="center">
              <Text
                modifiers={[
                  font({ weight: "semibold", size: 12 }),
                  foregroundStyle(primaryForeground),
                  lineLimit(1),
                ]}
              >
                {row0.threadTitle}
              </Text>
              <Spacer minLength={6} />
              <Text modifiers={[font({ size: 11 }), foregroundStyle(phaseTint(row0.phase))]}>
                {row0.status}
              </Text>
            </HStack>
            {activeChildrenOf(row0) && activeChildrenOf(row0)!.waitingCount > 0 ? (
              <Text
                modifiers={[
                  font({ weight: "medium", size: 10 }),
                  foregroundStyle(phaseTint("waiting_for_input")),
                  lineLimit(1),
                ]}
              >
                {formatChildrenSummary(activeChildrenOf(row0)!)}
              </Text>
            ) : rowSummaryOf(row0) ? (
              <Text
                modifiers={[font({ size: 10 }), foregroundStyle(secondaryForeground), lineLimit(1)]}
              >
                {rowSummaryOf(row0)}
              </Text>
            ) : activeChildrenOf(row0) ? (
              <Text
                modifiers={[
                  font({ weight: "regular", size: 10 }),
                  foregroundStyle(secondaryForeground),
                  lineLimit(1),
                ]}
              >
                {formatChildrenSummary(activeChildrenOf(row0)!)}
              </Text>
            ) : null}
          </VStack>
        ) : null}
      </VStack>
    ),
    compactLeading: renderLogo(14, tint, linkModifiers),
    // While agents are only working, stay quiet: the thread list's Working
    // glyph marks the activity without a count. Labels appear only for
    // attention or outcomes.
    compactTrailing: showCompactGlyph ? (
      <HStack
        modifiers={[
          accessibilityElement("ignore"),
          accessibilityLabel(agentsLabel),
          ...linkModifiers,
        ]}
      >
        {renderGlyph(phaseSymbol(heroRow?.phase ?? "running"), 14, tint)}
      </HStack>
    ) : (
      <Text
        modifiers={[
          font({ weight: "semibold", size: 11 }),
          foregroundStyle(tint),
          lineLimit(1),
          minimumScaleFactor(0.5),
          ...linkModifiers,
        ]}
      >
        {attentionRow
          ? attentionRow.phase === "waiting_for_approval"
            ? // oxlint-disable-next-line t3code/no-untranslated-copy -- fallback for a Live Activity without translated text
              (text?.approval ?? "Approval")
            : // oxlint-disable-next-line t3code/no-untranslated-copy -- fallback for a Live Activity without translated text
              (text?.input ?? "Input")
          : failedRow
            ? // oxlint-disable-next-line t3code/no-untranslated-copy -- fallback for a Live Activity without translated text
              (text?.failed ?? "Failed")
            : activeLabel}
      </Text>
    ),
    minimal: heroRow
      ? renderGlyph(phaseSymbol(heroRow.phase), 13, phaseTint(heroRow.phase), linkModifiers)
      : renderLogo(11, tint, linkModifiers),
    expandedLeading: (
      <HStack spacing={5} alignment="center" modifiers={[padding({ leading: 4, vertical: 4 })]}>
        {renderLogo(15, tint)}
        <Text modifiers={[font({ weight: "bold", size: 13 }), foregroundStyle(tint)]}>
          {allDone || environment.isStale ? activeLabel : `${props.activeCount}`}
        </Text>
      </HStack>
    ),
    expandedCenter: null,
    expandedTrailing: null,
    expandedBottom: (
      <VStack
        alignment="leading"
        spacing={5}
        modifiers={
          deepLink
            ? [padding({ vertical: 2, horizontal: 8 }), widgetURL(deepLink)]
            : [padding({ vertical: 2, horizontal: 8 })]
        }
      >
        {row0 ? renderCompactRow(row0) : null}
        {row1 ? renderCompactRow(row1) : null}
        {row2 ? renderCompactRow(row2) : null}
      </VStack>
    ),
  };
}

const runtimeEnv = typeof process !== "undefined" ? process.env : undefined;
const defaultWidgetIdentity = resolveWidgetAppIdentity(Constants?.expoConfig, {
  urlScheme:
    process.env.EXPO_PUBLIC_T3_WIDGET_URL_SCHEME ??
    runtimeEnv?.T3CODE_MOBILE_URL_SCHEME ??
    runtimeEnv?.T3_MOBILE_URL_SCHEME,
  appName:
    process.env.EXPO_PUBLIC_T3_WIDGET_APP_NAME ??
    runtimeEnv?.T3CODE_MOBILE_APP_NAME ??
    runtimeEnv?.T3_MOBILE_APP_NAME,
  personalOverlay:
    process.env.EXPO_PUBLIC_T3_WIDGET_PERSONAL_OVERLAY ??
    runtimeEnv?.T3CODE_MOBILE_PERSONAL_OVERLAY ??
    runtimeEnv?.T3_MOBILE_PERSONAL_OVERLAY,
  allowOfficialScheme:
    runtimeEnv?.T3CODE_MOBILE_ALLOW_OFFICIAL_SCHEME ?? runtimeEnv?.T3_MOBILE_ALLOW_OFFICIAL_SCHEME,
});

export {
  AgentActivity as AgentActivityLayout,
  defaultWidgetIdentity as defaultAgentActivityWidgetIdentity,
};

export default createLiveActivity<AgentActivityProps>(
  "AgentActivity",
  bindWidgetLayoutDefaultIdentity(AgentActivity, defaultWidgetIdentity),
);
