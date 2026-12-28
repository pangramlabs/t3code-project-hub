import type { ArtifactCommentAnchorSelector } from "@t3tools/contracts/artifactCommentAnchors";
import {
  isValidArtifactCommentAnchor,
  type ProjectArtifactCommentThread,
} from "@t3tools/contracts/projectHub";
import { ARTIFACT_FRAME_COMMENTS_MESSAGE_TYPE } from "@t3tools/shared/artifactFrame";
import { useLayoutEffect, useRef, type RefObject } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { isTrustedStudioMessageEvent, parseArtifactStudioSever } from "./artifactStudioBridge";

export interface ArtifactDraftSelector extends ArtifactCommentAnchorSelector {
  readonly elementSelector?: string;
}

export function elementPins(
  threads: ReadonlyArray<ProjectArtifactCommentThread>,
  showResolved: boolean,
) {
  const pins = [];
  let number = 0;
  for (const { anchor } of threads) {
    if (
      anchor.anchorKind === "element" &&
      anchor.elementSelector &&
      (!anchor.resolvedAt || showResolved)
    ) {
      pins.push({
        id: anchor.id,
        selector: anchor.elementSelector,
        quote: anchor.quote,
        number: anchor.resolvedAt ? null : ++number,
      });
    }
  }
  return pins;
}

export interface ElementComments {
  readonly mode: "interact" | "commenting" | "draft";
  readonly pins: Readonly<ReturnType<typeof elementPins>>;
  readonly focused: string | null;
  readonly scrollTarget: { readonly threadId: string; readonly nonce: number } | null;
  readonly onPick: (selector: string, quote: string) => void;
  readonly onSelect: (id: string) => void;
  readonly onCancel: () => void;
  readonly onMissing: (ids: ReadonlySet<string>) => void;
}

export function isCommentHandshake(
  event: MessageEvent,
  frame: HTMLIFrameElement | null,
  token: string,
) {
  return (
    isTrustedStudioMessageEvent(event, frame) &&
    event.data?.type === ARTIFACT_FRAME_COMMENTS_MESSAGE_TYPE &&
    event.data.bridgeToken === token &&
    event.ports.length === 1
  );
}

export function handleElementMessage(data: unknown, comments: ElementComments) {
  if (!data || typeof data !== "object" || !("type" in data)) return;
  switch (data.type) {
    case "pick":
      if (
        comments.mode !== "commenting" ||
        !("selector" in data) ||
        typeof data.selector !== "string" ||
        !("quote" in data) ||
        typeof data.quote !== "string"
      )
        return;
      if (
        isValidArtifactCommentAnchor({
          anchorKind: "element",
          elementSelector: data.selector,
          quote: data.quote,
          startOffset: 0,
          endOffset: 0,
        })
      )
        comments.onPick(data.selector, data.quote);
      break;
    case "cancel":
      if (comments.mode !== "interact") comments.onCancel();
      break;
    case "select":
      if (
        "id" in data &&
        typeof data.id === "string" &&
        comments.pins.some((pin) => pin.id === data.id && pin.number !== null)
      )
        comments.onSelect(data.id);
      break;
    case "missing": {
      if (!("ids" in data) || !Array.isArray(data.ids) || data.ids.length > comments.pins.length)
        return;
      const known = new Set(comments.pins.map((pin) => pin.id));
      if (data.ids.every((id) => typeof id === "string" && known.has(id)))
        comments.onMissing(new Set(data.ids));
    }
  }
}

export function useElementComments(
  frame: RefObject<HTMLIFrameElement | null>,
  token: string,
  comments?: ElementComments,
) {
  const port = useRef<MessagePort | null>(null);
  const sync = useStableCallback(() => {
    if (!comments) return;
    const { mode, pins, focused } = comments;
    port.current?.postMessage({
      type: "sync",
      mode,
      pins,
      focused: pins.some((pin) => pin.id === focused) ? focused : null,
    });
  });
  const focus = useStableCallback(() => {
    const pin = comments?.pins.find((pin) => pin.id === comments.scrollTarget?.threadId);
    if (pin) port.current?.postMessage({ type: "focus", selector: pin.selector, quote: pin.quote });
  });
  const receive = useStableCallback((event: MessageEvent) => {
    if (comments) handleElementMessage(event.data, comments);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind the one-use port before the sandbox runs, independently of Studio's live-data permission.
  useLayoutEffect(() => {
    function close() {
      window.removeEventListener("message", connect);
      port.current?.close();
      port.current = null;
    }
    function connect(event: MessageEvent) {
      if (!isTrustedStudioMessageEvent(event, frame.current)) return;
      if (parseArtifactStudioSever(event.data)?.bridgeToken === token) return close();
      if (port.current || !isCommentHandshake(event, frame.current, token)) return;
      const channel = event.ports[0]!;
      port.current = channel;
      channel.onmessage = receive;
      sync();
      focus();
    }
    window.addEventListener("message", connect);
    return close;
  }, [frame, token, receive, sync, focus]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Send only pin metadata and interaction state into the opaque frame.
  useLayoutEffect(sync, [sync, comments?.mode, comments?.pins, comments?.focused]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A rail click requests one scroll, even for the already focused thread.
  useLayoutEffect(focus, [focus, comments?.scrollTarget]);
}
