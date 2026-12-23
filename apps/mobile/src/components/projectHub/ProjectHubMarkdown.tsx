import { CommonActions, NavigationContext } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useContext } from "react";

import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { resolveNativeMarkdownTypography } from "../../lib/appearancePreferences";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import {
  SelectableMarkdownText,
  type NativeMarkdownTextStyle,
} from "../../native/SelectableMarkdownText";
import { useLiveThreadLinkLabels } from "../../state/entities";
import { resolveProjectHubMarkdownLinkAction } from "./projectHubLayout";

function useProjectHubMarkdownStyle(compact: boolean): NativeMarkdownTextStyle {
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  if (!compact) return nativeTextStyle;
  const compactTypography = resolveNativeMarkdownTypography(
    Math.max(12, nativeTextStyle.fontSize - 2),
  );
  return {
    ...nativeTextStyle,
    fontSize: compactTypography.fontSize,
    lineHeight: compactTypography.lineHeight,
    headingFontSizes: compactTypography.headingFontSizes,
  };
}

export function ProjectHubMarkdown(props: {
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly compact?: boolean;
  readonly onOpenThreadLink?: (threadId: ThreadId) => void;
  readonly onOpenArtifactLink?: (target: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly artifactId: string;
  }) => void;
  /** Handles a link inside the hub (such as another memory file) and returns true, or false to open it normally. */
  readonly onOpenLocalLink?: (href: string) => boolean;
}) {
  const textStyle = useProjectHubMarkdownStyle(props.compact === true);
  const labeledMarkdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const openThreadLink = useOpenThreadLink(props.environmentId);
  const navigation = useContext(NavigationContext);

  const handleLinkPress = (href: string) => {
    if (props.onOpenLocalLink?.(href)) return;
    const action = resolveProjectHubMarkdownLinkAction(href, props.environmentId);
    if (action.kind === "artifact") {
      if (props.onOpenArtifactLink) {
        props.onOpenArtifactLink(action);
        return;
      }
      navigation?.dispatch(
        CommonActions.navigate({
          name: "ProjectHub",
          params: {
            environmentId: String(action.environmentId),
            projectId: String(action.projectId),
            tab: "artifacts",
            artifactId: action.artifactId,
          },
        }),
      );
      return;
    }
    if (action.kind === "thread") {
      if (props.onOpenThreadLink && action.sameEnvironment) {
        props.onOpenThreadLink(action.threadId);
        return;
      }
      openThreadLink(scopeThreadRef(action.environmentId, action.threadId));
      return;
    }
    void tryOpenWebLink(action.href, "markdown-link");
  };

  return (
    <SelectableMarkdownText
      markdown={labeledMarkdown}
      textStyle={textStyle}
      preserveSoftBreaks
      onLinkPress={handleLinkPress}
    />
  );
}
