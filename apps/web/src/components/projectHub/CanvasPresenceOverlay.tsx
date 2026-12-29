import type { B3CanvasDocumentV1 } from "@t3tools/contracts/projectHubCanvas";
import type { CanvasPresenceActor } from "@t3tools/contracts/projectHubCanvasLive";
import { T, useGT, Var } from "gt-react";
import { BotIcon } from "lucide-react";

import { Badge } from "../ui/badge";

const MAX_VISIBLE_HUMAN_PEERS = 4;

export interface CanvasPresenceViewportTransform {
  readonly scrollX: number;
  readonly scrollY: number;
  readonly zoom: number;
}

export function CanvasPresenceToolbarStrip({
  peers,
}: {
  readonly peers: ReadonlyArray<CanvasPresenceActor>;
}) {
  const gt = useGT();
  if (peers.length === 0) return null;

  const agentPeers = peers.filter((peer) => peer.actorKind === "agent");
  const humanPeers = peers.filter((peer) => peer.actorKind === "human");
  const visibleHumans = humanPeers.slice(0, MAX_VISIBLE_HUMAN_PEERS);
  const overflowCount = Math.max(0, humanPeers.length - visibleHumans.length);
  const primaryAgent = agentPeers[0];

  return (
    <div
      data-testid="canvas-presence-strip"
      className="flex flex-wrap items-center gap-1.5"
      aria-label={gt`Active canvas collaborators`}
    >
      {primaryAgent !== undefined ? (
        <Badge variant="info" size="sm" data-testid="canvas-agent-editing-badge">
          <BotIcon className="size-3 shrink-0" />
          <span>
            <T>Agent is editing...</T>
          </span>
          {primaryAgent.statusLabel ? (
            <span className="max-w-36 truncate opacity-80">· {primaryAgent.statusLabel}</span>
          ) : null}
        </Badge>
      ) : null}

      {visibleHumans.length > 0 ? (
        <div className="flex items-center gap-1">
          {visibleHumans.map((peer) => (
            <span
              key={peer.actorId}
              data-canvas-peer-chip={peer.actorId}
              className="inline-flex max-w-28 items-center gap-1.5 rounded-full border border-border bg-card px-2 py-0.5 text-2xs font-medium text-foreground"
            >
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: peer.color }}
              />
              <span className="truncate">{peer.label}</span>
            </span>
          ))}
          {overflowCount > 0 ? (
            <Badge variant="secondary" size="sm">
              +<Var>{overflowCount}</Var>
            </Badge>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function CanvasPresenceViewportOverlay({
  peers,
  document,
  viewport,
}: {
  readonly peers: ReadonlyArray<CanvasPresenceActor>;
  readonly document: B3CanvasDocumentV1;
  readonly viewport: CanvasPresenceViewportTransform;
}) {
  if (peers.length === 0) return null;

  const selectionRings: Array<{
    readonly actor: CanvasPresenceActor;
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  }> = [];

  const cursors: Array<{
    readonly actor: CanvasPresenceActor;
    readonly x: number;
    readonly y: number;
  }> = [];

  for (const actor of peers) {
    if (actor.selectedElementId && Object.hasOwn(document.elements, actor.selectedElementId)) {
      const el = document.elements[actor.selectedElementId];
      if (el && el.type !== "edge") {
        selectionRings.push({
          actor,
          left: (el.x + viewport.scrollX) * viewport.zoom,
          top: (el.y + viewport.scrollY) * viewport.zoom,
          width: Math.max(16, el.w * viewport.zoom),
          height: Math.max(16, el.h * viewport.zoom),
        });
      }
    }
    if (actor.cursor) {
      cursors.push({
        actor,
        x: (actor.cursor.x + viewport.scrollX) * viewport.zoom,
        y: (actor.cursor.y + viewport.scrollY) * viewport.zoom,
      });
    }
  }

  if (selectionRings.length === 0 && cursors.length === 0) return null;

  return (
    <div
      data-testid="canvas-presence-overlay"
      className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
    >
      {selectionRings.map(({ actor, left, top, width, height }) => (
        <div
          key={`sel:${actor.actorId}`}
          data-canvas-peer-selection={actor.selectedElementId ?? undefined}
          data-canvas-peer-actor={actor.actorId}
          className="absolute top-0 left-0 rounded-md border-2"
          style={{
            borderColor: actor.color,
            width: `${width}px`,
            height: `${height}px`,
            transform: `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`,
          }}
        >
          <span
            className="absolute -top-5 left-0 max-w-40 truncate rounded px-1.5 py-0.5 text-2xs font-semibold text-white shadow-xs"
            style={{ backgroundColor: actor.color }}
          >
            {actor.actorKind === "agent" && actor.statusLabel
              ? `${actor.label} · ${actor.statusLabel}`
              : actor.label}
          </span>
        </div>
      ))}

      {cursors.map(({ actor, x, y }) => (
        <div
          key={`cur:${actor.actorId}`}
          data-canvas-peer-cursor={actor.actorId}
          className="absolute top-0 left-0"
          style={{
            transform: `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`,
          }}
        >
          <svg
            width="16"
            height="18"
            viewBox="0 0 16 18"
            fill="none"
            aria-hidden="true"
            className="drop-shadow-xs"
          >
            <path
              d="M1 1L6.2 16L8.7 10.2L14.5 7.7L1 1Z"
              fill={actor.color}
              stroke="var(--color-zinc-25)"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
          <span
            className="ml-3 -mt-1 inline-block max-w-32 truncate rounded px-1.5 py-0.5 text-2xs font-semibold text-white shadow-xs"
            style={{ backgroundColor: actor.color }}
          >
            {actor.label}
          </span>
        </div>
      ))}
    </div>
  );
}
