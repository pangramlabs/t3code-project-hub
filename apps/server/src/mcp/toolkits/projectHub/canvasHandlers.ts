import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProjectBoardAuthorKind } from "@t3tools/contracts/projectHub";
import { CanvasOp } from "@t3tools/contracts/projectHubCanvas";
import { createCanvasTemplate } from "@t3tools/shared/canvasSchema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectCanvasService from "../../../projectHub/ProjectCanvasService.ts";
import type { ProjectHubDomainError } from "../../../projectHub/ProjectHubErrors.ts";
import type * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import { encodeJson } from "../../../projectHub/projectHubUtils.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import type { Caller } from "../../threadAccess.ts";
import { PROJECT_CANVAS_READ_ACTIONS, type ProjectHubToolkit } from "./tools.ts";

export interface CanvasHandlerContext {
  readonly caller: Caller;
  readonly hub: ProjectHubService.ProjectHubService["Service"];
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | null;
  readonly boardAuthor: ProjectBoardAuthorKind;
  readonly authorLabel: string;
}

export interface CanvasHandlerDeps {
  readonly canvasServiceOpt: Option.Option<ProjectCanvasService.ProjectCanvasService["Service"]>;
  readonly resolveCallerProject: (
    explicitProjectId: ProjectId | undefined,
    mode: "read" | "write",
  ) => Effect.Effect<
    CanvasHandlerContext,
    OrchestratorMcpFailure,
    | McpInvocationContext.McpInvocationContext
    | import("../../../orchestration-v2/ThreadManagementService.ts").ThreadManagementService
    | ProjectHubService.ProjectHubService
  >;
  readonly mapDomainError: (error: ProjectHubDomainError) => OrchestratorMcpFailure;
  readonly writeAccess: Parameters<typeof McpToolAccess.writes>[1];
}

const isReadAction = (action: string): boolean =>
  (PROJECT_CANVAS_READ_ACTIONS as ReadonlyArray<string>).includes(action);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const decodeCanvasOps = Schema.decodeUnknownEffect(Schema.Array(CanvasOp));

const parseCanvasOps = (rawOps: ReadonlyArray<unknown>, field: "ops" | "extraOps") =>
  decodeCanvasOps(rawOps).pipe(
    Effect.mapError((error) => invalid(`Invalid \`${field}\`: ${error.message}`)),
  );

const required = <A>(
  value: A | undefined,
  name: string,
  context: { readonly action: string; readonly detail?: string },
) =>
  value === undefined
    ? Effect.fail(
        invalid(
          `\`${context.action}\` requires \`${name}\`${context.detail ? ` (${context.detail})` : ""}.`,
        ),
      )
    : Effect.succeed(value);

export const makeProjectCanvasHandler = (
  deps: CanvasHandlerDeps,
): McpToolAccess.Handlers<typeof ProjectHubToolkit.tools>["project_canvas"] => {
  const requireCanvasService = Effect.fn("ProjectCanvasMcp.requireCanvasService")(function* () {
    const runtimeOpt = yield* Effect.serviceOption(ProjectCanvasService.ProjectCanvasService);
    const serviceOpt = Option.isSome(runtimeOpt) ? runtimeOpt : deps.canvasServiceOpt;
    if (Option.isSome(serviceOpt)) {
      return serviceOpt.value;
    }
    return yield* invalid("Project canvas service is unavailable on this server.");
  });

  return McpToolAccess.either(
    (input) => isReadAction(input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projectId } = yield* deps.resolveCallerProject(input.projectId, "read");
        const canvas = yield* requireCanvasService();
        const key = yield* required(
          input.artifactIdOrSlug ?? input.artifactId ?? input.slug,
          "artifactIdOrSlug",
          { action: `project_canvas ${input.action}`, detail: "canvas artifact UUID or slug" },
        );

        if (input.action === "inspect") {
          const result = yield* canvas
            .inspect({
              projectId,
              artifactIdOrSlug: key,
              ...(input.version === undefined ? {} : { version: input.version }),
              ...(input.frameId === undefined ? {} : { frameId: input.frameId }),
              ...(input.onlyActionable === undefined
                ? {}
                : { onlyActionable: input.onlyActionable }),
              ...(input.includeAnnotations === undefined
                ? {}
                : { includeAnnotations: input.includeAnnotations }),
              ...(input.fullBody === undefined ? {} : { fullBody: input.fullBody }),
            })
            .pipe(Effect.mapError(deps.mapDomainError));
          return {
            artifact: result.artifact,
            version: result.version,
            inspection: result.inspection,
          };
        }

        if (input.action === "render") {
          const result = yield* canvas
            .render({
              projectId,
              artifactIdOrSlug: key,
              ...(input.version === undefined ? {} : { version: input.version }),
              ...(input.frameId === undefined ? {} : { frameId: input.frameId }),
              ...(input.elementIds === undefined ? {} : { elementIds: input.elementIds }),
              ...(input.maxWidthPx === undefined ? {} : { maxWidthPx: input.maxWidthPx }),
              ...(input.theme === undefined ? {} : { theme: input.theme }),
            })
            .pipe(Effect.mapError(deps.mapDomainError));
          return {
            artifact: result.artifact,
            version: result.version,
            imagePath: result.imagePath,
            mimeType: result.mimeType,
            width: result.width,
            height: result.height,
            byteSize: result.byteSize,
          };
        }

        // action === "diff"
        const fromVersion = yield* required(input.fromVersion, "fromVersion", {
          action: "project_canvas diff",
          detail: "starting positive version number",
        });
        const toVersion = yield* required(input.toVersion, "toVersion", {
          action: "project_canvas diff",
          detail: "ending positive version number",
        });
        const diffed = yield* canvas
          .diff({
            projectId,
            artifactIdOrSlug: key,
            fromVersion,
            toVersion,
            hideGeometryOnly: input.hideGeometryOnly ?? true,
            ...(input.moveThresholdPx === undefined
              ? {}
              : { moveThresholdPx: input.moveThresholdPx }),
          })
          .pipe(Effect.mapError(deps.mapDomainError));
        return {
          artifactId: diffed.artifactId,
          fromVersion: diffed.fromVersion,
          toVersion: diffed.toVersion,
          diff: diffed.diff,
        };
      }),
    ),
    McpToolAccess.writes(
      (input) =>
        Effect.gen(function* () {
          const { caller, hub, projectId, threadId, boardAuthor, authorLabel } =
            yield* deps.resolveCallerProject(input.projectId, "write");

          if (input.action === "create") {
            const slug = yield* required(input.slug, "slug", {
              action: "project_canvas create",
            });
            const title = yield* required(input.title, "title", {
              action: "project_canvas create",
            });
            const template = input.template ?? "blank";
            const doc = createCanvasTemplate(template);
            const published = yield* hub.artifacts
              .publish({
                projectId,
                slug,
                title,
                kind: "canvas",
                ...(input.summary === undefined ? {} : { summary: input.summary }),
                ...(input.tags === undefined ? {} : { tags: input.tags }),
                ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
                content: encodeJson(doc),
                changeNote: input.changeNote?.trim() || `Created canvas (${template})`,
                sourceThreadId: threadId,
                createOnly: true,
              })
              .pipe(Effect.mapError(deps.mapDomainError));
            return {
              artifact: published.artifact,
              version: published.version,
              link: McpInvocationContext.artifactLinkFor(
                caller.scope,
                projectId,
                published.artifact.id,
                published.artifact.title,
              ),
            };
          }

          const canvas = yield* requireCanvasService();
          const key = yield* required(
            input.artifactIdOrSlug ?? input.artifactId ?? input.slug,
            "artifactIdOrSlug",
            { action: `project_canvas ${input.action}`, detail: "canvas artifact UUID or slug" },
          );

          if (input.action === "patch") {
            const rawOps = yield* required(input.ops, "ops", {
              action: "project_canvas patch",
              detail: "non-empty array of CanvasOp mutations",
            });
            const ops = yield* parseCanvasOps(rawOps, "ops");
            const patched = yield* canvas
              .patch({
                projectId,
                artifactIdOrSlug: key,
                ...(input.expectedVersion === undefined
                  ? {}
                  : { expectedVersion: input.expectedVersion }),
                ops,
                changeNote: input.changeNote?.trim() || "Canvas patch",
                actorThreadId: threadId,
                ...(input.force === undefined ? {} : { force: input.force }),
              })
              .pipe(Effect.mapError(deps.mapDomainError));
            return {
              artifact: patched.artifact,
              version: patched.version,
              createdIds: patched.createdIds,
              updatedIds: patched.updatedIds,
              deletedIds: patched.deletedIds,
              conflicts: patched.conflicts,
            };
          }

          if (input.action === "layout") {
            const algorithm = yield* required(input.algorithm, "algorithm", {
              action: "project_canvas layout",
              detail: "dag_lr | dag_tb | grid | swimlane",
            });
            const scope =
              input.scope ?? (input.frameId !== undefined ? { frameId: input.frameId } : "all");
            const laidOut = yield* canvas
              .layout({
                projectId,
                artifactIdOrSlug: key,
                scope,
                algorithm,
                ...(input.expectedVersion === undefined
                  ? {}
                  : { expectedVersion: input.expectedVersion }),
                ...(input.changeNote === undefined ? {} : { changeNote: input.changeNote }),
                actorThreadId: threadId,
              })
              .pipe(Effect.mapError(deps.mapDomainError));
            return {
              artifact: laidOut.artifact,
              version: laidOut.version,
              movedIds: laidOut.movedIds,
            };
          }

          // action === "resolve_proposal"
          const proposalId = yield* required(input.proposalId, "proposalId", {
            action: "project_canvas resolve_proposal",
          });
          const decision = yield* required(input.decision, "decision", {
            action: "project_canvas resolve_proposal",
            detail: "accept | reject",
          });
          const rawExtraOps = input.extraOps ?? input.ops;
          const extraOps =
            rawExtraOps === undefined
              ? undefined
              : yield* parseCanvasOps(
                  rawExtraOps,
                  input.extraOps !== undefined ? "extraOps" : "ops",
                );
          const resolved = yield* canvas
            .resolveProposal({
              projectId,
              artifactIdOrSlug: key,
              proposalId,
              decision,
              ...(input.replyBody === undefined ? {} : { replyBody: input.replyBody }),
              ...(extraOps === undefined ? {} : { extraOps }),
              ...(input.changeNote === undefined ? {} : { changeNote: input.changeNote }),
              ...(input.expectedVersion === undefined
                ? {}
                : { expectedVersion: input.expectedVersion }),
              actorThreadId: threadId,
              authorKind: boardAuthor,
              authorLabel,
            })
            .pipe(Effect.mapError(deps.mapDomainError));
          return {
            artifact: resolved.artifact,
            version: resolved.version,
            proposalId: resolved.proposalId,
            decision: resolved.decision,
            resolvedAnchorId: resolved.resolvedAnchorId,
          };
        }),
      deps.writeAccess,
    ),
  );
};
