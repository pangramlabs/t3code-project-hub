import { AnalyticsMcpToolErrorCode } from "@t3tools/contracts/analytics";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { scrubModelId } from "@t3tools/shared/telemetryScrub";
import * as Schema from "effect/Schema";

import { BUNDLED_MODEL_MANIFEST } from "../provider/ModelManifest.ts";

export interface ProviderDimensions {
  readonly provider: string;
  readonly model?: string;
}

/**
 * Provider and catalog model for a model selection. Instance ids are
 * user-defined, so only the driver kind is reported.
 */
export function providerDimensions(
  providers: ReadonlyArray<ServerProvider>,
  selection: Pick<ModelSelection, "instanceId" | "model">,
): ProviderDimensions {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined) return { provider: "unknown" };
  if (selection.model === "") return { provider: provider.driver };
  return {
    provider: provider.driver,
    model: modelLabel(providers, provider.driver, selection.model),
  };
}

const DATED_SNAPSHOT = /-\d{8}$/u;
// Some agents report the model they ran with the effort level appended, as in `gemini-4-neon-low`.
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/u;

const MANIFEST_LABELS: ReadonlyMap<string, string> = new Map(
  Object.values(BUNDLED_MODEL_MANIFEST.providers ?? {}).flatMap((catalog) =>
    catalog.models.flatMap((model) =>
      [model.slug, ...(model.aliases ?? [])].map((name) => [name, model.slug] as const),
    ),
  ),
);

// Drivers with no bundled catalog, whose model lists come from the vendor. OpenCode, Pi, fx,
// and ACP agents list the user's own configuration.
const VENDOR_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["cursor", "grok", "kiro", "muse"]);

// Claude sign-ins that reach the models through a cloud deployment or a gateway.
const CLAUDE_INDIRECT_AUTH: ReadonlySet<string> = new Set(["bedrock", "cloudProvider"]);

// Codex, Claude and Antigravity list the vendor's own models only when the account signs in to
// the vendor itself. Through a gateway, a cloud deployment or an enterprise tenant the list can
// hold names their owner chose. A sign-in with no type is unknown, so it is not trusted. A direct
// sign-in can list early-access models, and those names are reported.
const SIGNS_IN_TO_VENDOR: Readonly<Record<string, (type: string | undefined) => boolean>> = {
  antigravity: (type) => type === "oauth-personal" || type === "gemini-api-key",
  codex: (type) => type === "chatgpt" || type === "apiKey",
  claudeAgent: (type) => type !== undefined && !CLAUDE_INDIRECT_AUTH.has(type),
};

// A custom endpoint serves whatever names its owner chose, and so can one that could not be read.
// A list that is not from a complete, ready probe can still hold such names: the registry keeps
// earlier models when a probe fails.
export const listsVendorModels = ({ driver, auth, status, modelsIncomplete }: ServerProvider) =>
  status === "ready" &&
  modelsIncomplete !== true &&
  auth.endpoint === undefined &&
  auth.endpointUnknown !== true &&
  auth.type !== "customEndpoint" &&
  (VENDOR_CATALOG_DRIVERS.has(driver) ||
    (Object.hasOwn(SIGNS_IN_TO_VENDOR, driver) && SIGNS_IN_TO_VENDOR[driver]!(auth.type)));

const CLAUDE_PLANS: ReadonlySet<string> = new Set(["max", "pro", "team", "enterprise", "free"]);

// The Claude SDK reports a plan by its display name, such as "Claude Max", and one it does not
// know as "Claude subscription".
function claudePlan(subscriptionType: string): string {
  const plan = subscriptionType
    .toLowerCase()
    .replace(/[\s_-]+/gu, "")
    .replace(/^claude/u, "")
    .replace(/(?:subscription|plan)$/u, "")
    .replace(/\d+x?$/u, "");
  return CLAUDE_PLANS.has(plan) ? plan : "subscription";
}

/** The sign-in kind analytics reports, as an identifier. Undefined when it is not known. */
export function providerAuthKind({
  driver,
  auth,
}: Pick<ServerProvider, "driver" | "auth">): string | undefined {
  if (driver === "claudeAgent" && auth.type !== undefined) {
    return auth.type === "apiKey" ||
      auth.type === "customEndpoint" ||
      CLAUDE_INDIRECT_AUTH.has(auth.type)
      ? auth.type
      : claudePlan(auth.type);
  }
  // Codex has no account and needs none when a custom model provider serves it.
  if (
    driver === "codex" &&
    auth.type === undefined &&
    auth.status === "unknown" &&
    auth.endpoint !== undefined
  ) {
    return "customEndpoint";
  }
  return auth.type;
}

/**
 * The model name analytics reports: the catalog slug of an id, alias or dated snapshot that the
 * bundled manifest knows, or that a trusted vendor list knows. Any other id can name a user, a
 * deployment or a local file, so it reports only the driver as `custom:<driver>`.
 */
export function modelLabel(
  providers: ReadonlyArray<ServerProvider>,
  driver: string,
  model: string,
): string {
  return catalogSlug(providers, driver, model) ?? `custom:${driver}`;
}

/** The ids a catalog can list a reported model under: without its vendor, date or effort. */
export function modelIdCandidates(model: string): ReadonlyArray<string> {
  const leaf = model.slice(model.lastIndexOf("/") + 1);
  return [model, leaf, leaf.replace(DATED_SNAPSHOT, ""), leaf.replace(EFFORT_SUFFIX, "")];
}

function catalogSlug(providers: ReadonlyArray<ServerProvider>, driver: string, model: string) {
  const candidates = modelIdCandidates(model);
  for (const candidate of candidates) {
    const label = MANIFEST_LABELS.get(candidate);
    if (label !== undefined) return label;
  }
  for (const provider of providers) {
    // Only the model's own driver: another vendor's list says nothing about this model.
    if (provider.driver !== driver || !listsVendorModels(provider)) continue;
    const match = provider.models.find(
      (entry) =>
        !entry.isCustom &&
        (candidates.includes(entry.slug) ||
          entry.aliases?.some((alias) => candidates.includes(alias)) === true),
    );
    if (match !== undefined) return match.slug;
  }
  return undefined;
}

/** The thread fields agent analytics reads. Ids are used for lookups, never reported. */
export type AgentThread = Pick<
  OrchestrationV2ThreadShell,
  "modelSelection" | "runtimeMode" | "interactionMode" | "createdBy" | "creationSource" | "lineage"
>;

type Fields = Readonly<Record<string, unknown>>;

const asFields = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {};

const stringField = (fields: Fields, key: string) =>
  typeof fields[key] === "string" ? (fields[key] as string) : undefined;

/** A string from the tool input only when it is one of the schema's literals. */
const oneOf = (value: string | undefined, allowed: ReadonlyArray<string>) =>
  value !== undefined && allowed.includes(value) ? value : undefined;

/**
 * Whether two resolved providers differ. Unresolved selections compare as
 * unknown rather than as a cross-provider handoff.
 */
export const crossProvider = (caller: string, target: string) =>
  caller === "unknown" || target === "unknown" ? undefined : caller !== target;

const defined = (entries: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

/**
 * How deep a thread sits in a delegation tree: 0 for a top-level thread, 1 for
 * its subagent, and so on. Forks are top-level threads of their own. Depth is
 * counted by walking parents, capped so a corrupt lineage cannot loop.
 */
export const MAX_REPORTED_DEPTH = 5;

/**
 * Who started the work that made this call. Scheduled runs keep the task
 * creator's provenance, so the run's message marks them instead.
 */
function callerOrigin(input: {
  readonly thread: Pick<AgentThread, "createdBy">;
  readonly scheduledRun: boolean;
}) {
  if (input.scheduledRun) return "scheduler";
  if (input.thread.createdBy === "agent") return "agent";
  return input.thread.createdBy === "system" ? "system" : "user";
}

/**
 * Settings for a handoff, recorded only as closed enums and booleans derived
 * from the tool's arguments and result. Prompts, titles, and ids are never
 * recorded.
 */
export function handoffSettings(tool: string, args: unknown, result: unknown): Fields {
  const input = asFields(args);
  const output = asFields(result);
  switch (tool) {
    case "delegate_task":
      return defined({
        targetChosen: input.target !== undefined,
        // Rejected calls are recorded too, so input strings must match a literal.
        mode: oneOf(stringField(input, "mode"), ["async", "wait"]) ?? "async",
        ...(output.waitTimedOut === true ? { waitTimedOut: true } : {}),
      });
    case "create_threads": {
      const threads = Array.isArray(input.threads) ? input.threads : [];
      return {
        batchSize: threads.length,
        targetChosen: threads.some((thread) => asFields(thread).target !== undefined),
      };
    }
    case "t3_thread_launch":
      return defined({
        targetChosen: input.modelSelection !== undefined,
        workspace:
          input.scratch === true
            ? "scratch"
            : (oneOf(stringField(asFields(input.workspaceStrategy), "type"), [
                "root",
                "worktree",
                "existing_worktree",
              ]) ?? "root"),
      });
    case "t3_thread_send":
      return defined({
        delivery: oneOf(stringField(output, "delivery"), [
          "started",
          "queued",
          "steered",
          "restarted",
        ]),
      });
    case "t3_thread_send_attachments":
      return { delivery: "auto" };
    case "schedule_task": {
      // Omitting the input lets the server decide, so read the saved task.
      const bound = output.boundThreadId;
      return bound === null || typeof bound === "string"
        ? { bindToCurrentThread: bound !== null }
        : {};
    }
    default:
      return {};
  }
}

const isMcpToolErrorCode = Schema.is(AnalyticsMcpToolErrorCode);

const PREVIEW_UNAVAILABLE_TAGS: ReadonlySet<string> = new Set([
  "PreviewAutomationUnavailableError",
  "PreviewAutomationNoAvailableHostError",
  "PreviewAutomationUnsupportedClientError",
  "PreviewAutomationClientDisconnectedError",
]);

const DEVICE_UNAVAILABLE_TAGS: ReadonlySet<string> = new Set([
  "DeviceToolUnavailableError",
  "DeviceHostUnavailableError",
  "DevicePlatformUnavailableError",
  "DeviceActionUnavailableError",
]);

function mapMcpToolErrorCode(
  code: string | undefined,
  tag: string | undefined,
): AnalyticsMcpToolErrorCode {
  if (code !== undefined && isMcpToolErrorCode(code)) {
    return code;
  }
  if (tag !== undefined) {
    if (tag === "McpCapabilityUnavailableError") return "capability_unavailable";
    if (tag === "ToolParameterValidationError") return "invalid_parameters";
    if (PREVIEW_UNAVAILABLE_TAGS.has(tag)) return "preview_unavailable";
    if (tag === "PreviewAutomationTimeoutError") return "preview_timeout";
    if (tag === "PreviewAutomationExecutionError") return "preview_execution_error";
    if (
      tag.startsWith("PreviewAutomation") ||
      tag.startsWith("PreviewSnapshot") ||
      tag.startsWith("PreviewScreenshot")
    ) {
      return "preview_error";
    }
    if (DEVICE_UNAVAILABLE_TAGS.has(tag)) return "device_unavailable";
    if (tag === "DeviceOperationError") return "device_operation_error";
    if (tag.startsWith("Device")) return "device_error";
    if (tag.startsWith("PullRequest")) return "pull_request_error";
    if (tag.startsWith("Issue")) return "issue_error";
  }
  return "unknown";
}

function parseTextBlockError(text: string): AnalyticsMcpToolErrorCode | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = asFields(JSON.parse(trimmed));
      const nested = asFields(parsed.error);
      const code = stringField(parsed, "code") ?? stringField(nested, "code");
      const tag = stringField(nested, "_tag") ?? stringField(parsed, "_tag");
      if (code !== undefined || tag !== undefined) {
        return mapMcpToolErrorCode(code, tag);
      }
    } catch {
      // Non-JSON error text stays out of analytics; only closed patterns below apply.
    }
  }
  if (
    trimmed.includes("ToolParameterValidationError") ||
    trimmed.startsWith("Unknown argument ") ||
    trimmed.startsWith("Invalid arguments")
  ) {
    return "invalid_parameters";
  }
  return undefined;
}

function classifyMcpFailureErrorCode(failure: unknown): AnalyticsMcpToolErrorCode {
  for (
    let current: unknown = failure, depth = 0;
    depth < 6 && current !== undefined && current !== null;
    depth += 1
  ) {
    if (Schema.isSchemaError(current)) {
      return "invalid_parameters";
    }
    if (typeof current !== "object") break;
    const record = asFields(current);
    const tag = stringField(record, "_tag");
    const code = stringField(record, "code");
    if (tag === "InvalidParams" || tag === "ToolParameterValidationError" || tag === "ParseError") {
      return "invalid_parameters";
    }
    if (tag === "AiError" && record.reason !== undefined) {
      const reasonTag = stringField(asFields(record.reason), "_tag");
      if (reasonTag === "ToolParameterValidationError") {
        return "invalid_parameters";
      }
    }
    if (code !== undefined || tag !== undefined) {
      const mapped = mapMcpToolErrorCode(code, tag);
      if (mapped !== "unknown") {
        return mapped;
      }
    }
    current = record.cause;
  }
  return "exception";
}

/**
 * Outcome of a tool call, with a closed-enum failure code when the call failed. `declared` is the
 * code its handler failed with: the result of a declared failure carries only the message.
 */
export function toolOutcome(
  result:
    | {
        readonly isError?: boolean | undefined;
        readonly structuredContent?: unknown;
        readonly content?: ReadonlyArray<{
          readonly type?: string | undefined;
          readonly text?: string | undefined;
        }>;
      }
    | undefined,
  failure?: unknown,
  declared?: string,
):
  | { readonly outcome: "ok" }
  | { readonly outcome: "error"; readonly errorCode: AnalyticsMcpToolErrorCode } {
  const declaredCode = declared ?? (typeof failure === "string" ? failure : undefined);
  if (result === undefined) {
    if (declaredCode !== undefined) {
      const mapped = mapMcpToolErrorCode(declaredCode, declaredCode);
      if (mapped !== "unknown") {
        return { outcome: "error", errorCode: mapped };
      }
    }
    return {
      outcome: "error",
      errorCode:
        failure === undefined || typeof failure === "string"
          ? "exception"
          : classifyMcpFailureErrorCode(failure),
    };
  }
  const content = asFields(result.structuredContent);
  const nestedError = asFields(content.error);
  // T3 tool failures are declared errors whose payload carries a closed `code` or `_tag`.
  // The handler's own declared code is more exact than a generic wrapper `_tag`.
  const structuredCode = stringField(content, "code") ?? stringField(nestedError, "code");
  const structuredTag = stringField(nestedError, "_tag") ?? stringField(content, "_tag");
  if (
    result.isError === true ||
    (content._tag !== undefined && (structuredCode ?? declaredCode) !== undefined)
  ) {
    if (structuredCode !== undefined) {
      const mapped = mapMcpToolErrorCode(structuredCode, undefined);
      if (mapped !== "unknown") {
        return { outcome: "error", errorCode: mapped };
      }
    }
    if (declaredCode !== undefined) {
      const mapped = mapMcpToolErrorCode(declaredCode, declaredCode);
      if (mapped !== "unknown") {
        return { outcome: "error", errorCode: mapped };
      }
    }
    if (structuredTag !== undefined) {
      return {
        outcome: "error",
        errorCode: mapMcpToolErrorCode(undefined, structuredTag),
      };
    }
    // Effect's McpServer.toolkit serializes declared failures as JSON inside text content blocks.
    if (Array.isArray(result.content)) {
      for (const block of result.content) {
        if (block?.type === "text" && typeof block.text === "string") {
          const parsedCode = parseTextBlockError(block.text);
          if (parsedCode !== undefined) {
            return { outcome: "error", errorCode: parsedCode };
          }
        }
      }
    }
    return { outcome: "error", errorCode: "unknown" };
  }
  return { outcome: "ok" };
}

/**
 * Event properties for an agent tool call: the calling agent, and when the call
 * handed work to other threads, the agents running them. Each target counts
 * once, so a create_threads batch on two providers reports both.
 */
export function agentToolProperties(input: {
  readonly tool: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly caller: AgentThread | undefined;
  readonly callerProviderInstanceId?: ModelSelection["instanceId"];
  readonly callerDepth?: number;
  readonly callerScheduledRun?: boolean;
  readonly targets: ReadonlyArray<AgentThread>;
  readonly outcome: Fields;
  readonly settings?: Fields;
  readonly durationMs?: number;
}): ReadonlyArray<Readonly<Record<string, unknown>>> {
  const caller =
    input.caller !== undefined
      ? providerDimensions(input.providers, input.caller.modelSelection)
      : input.callerProviderInstanceId !== undefined
        ? {
            provider: providerDimensions(input.providers, {
              instanceId: input.callerProviderInstanceId,
              model: "",
            }).provider,
          }
        : { provider: "unknown" };
  const base = defined({
    tool: input.tool,
    callerProvider: caller.provider,
    callerModel: caller.model,
    // Raw model names are Full only: `eventProjection.ts` drops them at Minimal.
    callerRawModel:
      input.caller === undefined ? undefined : scrubModelId(input.caller.modelSelection.model),
    callerOrigin:
      input.caller === undefined
        ? undefined
        : callerOrigin({
            thread: input.caller,
            scheduledRun: input.callerScheduledRun === true,
          }),
    callerDepth:
      input.callerDepth === undefined ? undefined : Math.min(input.callerDepth, MAX_REPORTED_DEPTH),
    durationMs: input.durationMs,
    ...input.outcome,
    ...input.settings,
  });
  if (input.targets.length === 0) return [base];
  return input.targets.map((thread) => {
    const target = providerDimensions(input.providers, thread.modelSelection);
    return defined({
      ...base,
      targetProvider: target.provider,
      targetModel: target.model,
      targetRawModel: scrubModelId(thread.modelSelection.model),
      targetRuntimeMode: thread.runtimeMode,
      targetInteractionMode: thread.interactionMode,
      crossProvider: crossProvider(caller.provider, target.provider),
    });
  });
}
