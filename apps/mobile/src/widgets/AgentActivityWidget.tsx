import { HStack, Image, Link, Spacer, Text, VStack } from "@expo/ui/swift-ui";
import Constants from "expo-constants";
import {
  buttonStyle,
  containerBackground,
  font,
  foregroundStyle,
  frame,
  layoutPriority,
  lineLimit,
  resizable,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import { createWidget, type WidgetEnvironment } from "expo-widgets";

import type {
  AgentActivityChildrenProps,
  AgentActivityPhase,
  AgentActivityProps,
  AgentActivityRowProps,
} from "./AgentActivity";
import { bindWidgetLayoutDefaultIdentity, resolveWidgetAppIdentity } from "./widgetAppIdentity";

// Home-screen and Lock Screen counterpart of the AgentActivity Live Activity.
// It shares the Live Activity's name, but expo-widgets stores widget and Live
// Activity layouts under different keys, so each needs its own registration.
export function AgentActivityWidget(
  publishedProps: Partial<AgentActivityProps> | undefined,
  environment: WidgetEnvironment,
) {
  "widget";
  // The extension evaluates this function without the app's module scope.
  // Before the app's first publish, the embedded layout renders with no props.
  const props = publishedProps ?? {};
  const text = props.text;
  const family = environment.widgetFamily;
  const accessory = family === "accessoryRectangular";
  const small = family === "systemSmall";
  const monochrome =
    environment.widgetRenderingMode === "accented" ||
    environment.widgetRenderingMode === "vibrant" ||
    environment.isLuminanceReduced === true;
  const isLightScheme = environment.colorScheme === "light";

  type Foreground = Parameters<typeof foregroundStyle>[0];
  const primaryForeground = { type: "hierarchical", style: "primary" } as const;
  const secondaryForeground = { type: "hierarchical", style: "secondary" } as const;
  const phaseTint = (phase: AgentActivityPhase): Foreground => {
    if (monochrome) return primaryForeground;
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

  const loaded = props.activities !== undefined;
  const rows = [...(props.activities ?? [])].sort(
    (a, b) => phasePriority(a.phase) - phasePriority(b.phase),
  );
  const shown = rows.slice(0, accessory || small ? 2 : 4);
  const attentionCount = rows.filter(
    (row) => row.phase === "waiting_for_approval" || row.phase === "waiting_for_input",
  ).length;
  const workingCount = rows.filter(
    (row) => row.phase === "running" || row.phase === "starting",
  ).length;
  const activeCount = props.activeCount ?? workingCount;
  const summary =
    attentionCount > 0
      ? ((small ? text?.needYou : text?.needAttention)?.[String(attentionCount)] ??
        `${attentionCount} need${attentionCount === 1 ? "s" : ""} ${small ? "you" : "attention"}`)
      : workingCount > 0
        ? (text?.active[String(activeCount)] ?? `${activeCount} active`)
        : rows.some((row) => row.phase === "stale")
          ? (text?.outOfDate ?? "Out of date")
          : rows.some((row) => row.phase === "failed")
            ? (text?.failed ?? "Failed")
            : rows.length > 0
              ? (text?.done ?? "Done")
              : "";
  const summaryTint = rows[0] ? phaseTint(rows[0].phase) : secondaryForeground;
  const brandName = props.appName?.trim() || "T3 Code";
  const urlScheme = props.urlScheme?.trim() || "t3code";
  const showBrandLogo = props.showBrandLogo !== false;
  const emptyMessage = loaded
    ? (props.subtitle ?? text?.noActiveAgents ?? "No active agents")
    : `Open ${brandName} to load agent activity`;

  // Widget taps target the containing app's configured URL scheme so personal coexistence builds open themselves.
  const rowDeepLink = (row: AgentActivityRowProps | undefined): string | null =>
    row && row.deepLink.startsWith("/") && !row.deepLink.startsWith("//")
      ? `${urlScheme}://${row.deepLink.slice(1)}`
      : null;
  const deepLink = rowDeepLink(rows[0]);

  const background = accessory ? "clear" : isLightScheme ? "#ffffff" : "#1c1c1e";
  const rootModifiers = [
    containerBackground(background, "widget"),
    ...(deepLink ? [widgetURL(deepLink)] : []),
  ];

  // The template image ignores frame/foregroundStyle applied to itself; size
  // and tint it through a container the resizable image fills.
  const renderLogo = (height: number) => (
    <HStack
      modifiers={[
        frame({ width: showBrandLogo ? height * 1.5 : height, height }),
        foregroundStyle(primaryForeground),
      ]}
    >
      {showBrandLogo ? (
        <Image assetName="T3Mark" modifiers={[resizable()]} />
      ) : (
        <Image systemName="square.grid.2x2.fill" modifiers={[resizable()]} />
      )}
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
    row.phase !== "stale" &&
    row.phase !== "completed" &&
    row.phase !== "failed" &&
    row.children &&
    row.children.activeCount > 0
      ? row.children
      : null;

  const rowSummaryOf = (row: AgentActivityRowProps): string | null => {
    if (row.phase === "stale") return null;
    const trimmed = row.summary?.trim();
    return trimmed ? trimmed : null;
  };

  const renderRow = (row: AgentActivityRowProps, key: string) => {
    const rowChildren = activeChildrenOf(row);
    const rowSummary = rowSummaryOf(row);
    const showWaitingChildren = rowChildren !== null && rowChildren.waitingCount > 0;
    if (small || accessory) {
      return (
        <VStack key={key} alignment="leading" spacing={1}>
          <Text
            modifiers={[
              font({ weight: "semibold", size: accessory ? 13 : 12 }),
              foregroundStyle(primaryForeground),
              lineLimit(1),
            ]}
          >
            {row.threadTitle}
          </Text>
          <Text
            modifiers={[
              font({ weight: "medium", size: 11 }),
              foregroundStyle(phaseTint(row.phase)),
              lineLimit(1),
            ]}
          >
            {showWaitingChildren
              ? `${row.status} · ${formatChildrenPrefix(rowChildren)}`
              : rowSummary !== null
                ? `${row.status} · ${rowSummary}`
                : rowChildren !== null
                  ? `${row.status} · ${formatChildrenPrefix(rowChildren)}`
                  : row.status}
          </Text>
        </VStack>
      );
    }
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
    const header = (
      <HStack key={secondary ? undefined : key} spacing={7} alignment="center">
        <Text
          modifiers={[
            font({ weight: "semibold", size: 13 }),
            foregroundStyle(primaryForeground),
            lineLimit(1),
          ]}
        >
          {row.threadTitle}
        </Text>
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
    if (!secondary) return header;
    return (
      <VStack key={key} alignment="leading" spacing={2}>
        {header}
        {secondary}
      </VStack>
    );
  };

  // Only the medium family supports a link per row; the others open widgetURL.
  const renderLinkedRow = (row: AgentActivityRowProps, key: string) => {
    const destination = small || accessory ? null : rowDeepLink(row);
    return destination ? (
      <Link key={key} destination={destination} modifiers={[buttonStyle("plain")]}>
        {renderRow(row, key)}
      </Link>
    ) : (
      renderRow(row, key)
    );
  };

  return (
    <VStack alignment="leading" spacing={accessory ? 2 : 8} modifiers={rootModifiers}>
      <HStack spacing={6} alignment="center">
        {accessory ? null : renderLogo(13)}
        <Text
          modifiers={[
            font({ weight: "semibold", size: 12 }),
            foregroundStyle(accessory ? primaryForeground : summaryTint),
            lineLimit(1),
          ]}
        >
          {summary || (accessory ? brandName : "")}
        </Text>
        <Spacer minLength={0} />
      </HStack>
      {shown.length > 0 ? (
        <VStack alignment="leading" spacing={accessory ? 1 : small ? 6 : 5}>
          {shown.map((row, index) => renderLinkedRow(row, `${row.threadId}:${index}`))}
        </VStack>
      ) : (
        <Text modifiers={[font({ size: 12 }), foregroundStyle(secondaryForeground), lineLimit(2)]}>
          {emptyMessage}
        </Text>
      )}
      {accessory ? null : <Spacer minLength={0} />}
    </VStack>
  );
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

export default createWidget<Partial<AgentActivityProps>>(
  "AgentActivity",
  bindWidgetLayoutDefaultIdentity(AgentActivityWidget, defaultWidgetIdentity),
);
