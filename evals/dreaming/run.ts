#!/usr/bin/env node
/**
 * Runs dreams against the real ProjectMemoryService and project_memory handler on a temporary
 * Hub, then grades what memory holds afterwards. `--dry-run` swaps the model for a scripted
 * worker, so the harness and graders run without an API key.
 */
// oxlint-disable effecttsgo/node-builtin-import -- eval script creates temp dirs and may import a baseline checkout
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../../apps/server/src/config.ts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../apps/server/src/mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../apps/server/src/mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../apps/server/src/mcp/McpToolAccess.testkit.ts";
import * as ProjectHubHandlers from "../../apps/server/src/mcp/toolkits/projectHub/handlers.ts";
import { ProjectHubToolkit } from "../../apps/server/src/mcp/toolkits/projectHub/tools.ts";
import * as ThreadManagementService from "../../apps/server/src/orchestration-v2/ThreadManagementService.ts";
import * as ProjectBoardService from "../../apps/server/src/projectHub/ProjectBoardService.ts";
import * as ProjectDreamService from "../../apps/server/src/projectHub/ProjectDreamService.ts";
import * as ProjectHubLayer from "../../apps/server/src/projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../../apps/server/src/projectHub/ProjectHubService.ts";
import * as ProjectMemoryService from "../../apps/server/src/projectHub/ProjectMemoryService.ts";
import { cases, type Case } from "./cases.ts";
import { grade, type MemoryFiles, type RunSnapshot } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "claude-haiku-5-5" },
    case: { type: "string", multiple: true },
    arm: { type: "string", multiple: true },
    samples: { type: "string", default: "1" },
    "max-steps": { type: "string", default: "60" },
    "baseline-checkout": { type: "string" },
    "dry-run": { type: "boolean", default: false },
    judge: { type: "boolean", default: false },
  },
});
if (!values.out) {
  throw new Error(
    "Use --out <dir> [--model <id>] [--case <id>] [--arm agentic|single-shot] [--baseline-checkout <path>] [--dry-run].",
  );
}
const outDirectory = values.out;
const dryRun = values["dry-run"];
const arms = values.arm ?? ["agentic", ...(values["baseline-checkout"] ? ["single-shot"] : [])];
const selected = values.case ? cases.filter((entry) => values.case!.includes(entry.id)) : cases;
const maxSteps = Number(values["max-steps"]);
const projectId = ProjectId.make("proj-acme");
const dreamThreadId = ThreadId.make("thread-dream");
const DREAM_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: values.model,
};

const memoryTool = ProjectHubToolkit.tools.project_memory;
const decodeToolInput = Schema.decodeUnknownOption(
  Schema.toCodecJson(memoryTool.parametersSchema as Schema.Codec<unknown, unknown>),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface Usage {
  inputTokens: number;
  outputTokens: number;
  steps: number;
  toolErrors: number;
}

const ApiResponse = Schema.Struct({
  content: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  stop_reason: Schema.NullOr(Schema.String),
  usage: Schema.Struct({ input_tokens: Schema.Number, output_tokens: Schema.Number }),
});

const decodeApiResponse = Schema.decodeEffect(Schema.fromJsonString(ApiResponse));

const callModel = Effect.fn("evaluateDreaming.callModel")(function* (body: unknown) {
  const apiKey = yield* Config.Redacted("ANTHROPIC_API_KEY");
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      schedule: Schedule.exponential("2 seconds"),
      times: 6,
    }),
  );
  const response = yield* HttpClientRequest.post("https://api.anthropic.com/v1/messages").pipe(
    HttpClientRequest.setHeaders({
      "x-api-key": Redacted.value(apiKey),
      "anthropic-version": "2023-06-01",
    }),
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(client.execute),
  );
  const text = yield* response.text;
  if (response.status !== 200) {
    return yield* Effect.die(new Error(`Model API ${response.status}: ${text}`));
  }
  return yield* decodeApiResponse(text);
});

/** One tool, the real one: its description and schema come from the server source. */
const apiTools = [
  {
    name: memoryTool.name,
    description: Tool.getDescription(memoryTool) ?? "",
    input_schema: advertisedJsonSchema(memoryTool),
  },
];

type CallTool = (
  input: unknown,
) => Effect.Effect<{ readonly failed: boolean; readonly text: string }>;

/** Plays the dream worker with a real model until it stops calling tools or hits the step cap. */
const runModelWorker = Effect.fn("evaluateDreaming.modelWorker")(function* (
  prompt: string,
  callTool: CallTool,
  usage: Usage,
) {
  const messages: Array<unknown> = [{ role: "user", content: prompt }];
  for (let step = 0; step < maxSteps; step += 1) {
    const response = yield* callModel({
      model: values.model,
      max_tokens: 8_000,
      messages,
      tools: apiTools,
    });
    usage.steps += 1;
    usage.inputTokens += response.usage.input_tokens;
    usage.outputTokens += response.usage.output_tokens;
    messages.push({ role: "assistant", content: response.content });
    const uses = response.content.filter((block) => block.type === "tool_use");
    if (uses.length === 0) return;
    const results: Array<unknown> = [];
    let finished = false;
    for (const use of uses) {
      const result = yield* callTool(use.input);
      if (result.failed) usage.toolErrors += 1;
      const action = (use.input as { readonly action?: unknown } | null)?.action;
      if (action === "dream_finish" && !result.failed) finished = true;
      results.push({
        type: "tool_result",
        tool_use_id: use.id,
        content: result.text,
        ...(result.failed ? { is_error: true } : {}),
      });
    }
    messages.push({ role: "user", content: results });
    if (finished) return;
  }
});

/**
 * Dry run: a scripted worker that follows the dream instructions literally. It proves the harness,
 * tools and graders work end to end; it says nothing about a model.
 */
const runScriptedWorker = Effect.fn("evaluateDreaming.scriptedWorker")(function* (
  callTool: CallTool,
  usage: Usage,
) {
  const call = (input: Record<string, unknown>) =>
    callTool(input).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          usage.steps += 1;
          if (result.failed) usage.toolErrors += 1;
        }),
      ),
      Effect.map((result) => ({
        ...result,
        body: result.failed ? null : (decodeJson(result.text) as Record<string, unknown>),
      })),
    );
  const readFile = (relPath: string) =>
    call({ action: "read", relPath, limit: 100_000 }).pipe(
      Effect.map((result) => result.body?.file as { content: string; revision: number }),
    );
  const learned: Array<string> = [];
  const closures: Array<{ id: string; evidence: string }> = [];
  const index = yield* readFile("MEMORY.md");
  while (true) {
    const page = (yield* call({ action: "dream_inputs" })).body as {
      inputs: ReadonlyArray<{ kind: string; title: string; content: string }>;
      remaining: number;
      capReached: boolean;
    };
    for (const input of page.inputs) {
      const fact = /(acme-[a-z0-9-]+)/.exec(input.content)?.[1];
      learned.push(`- ${input.title}${fact ? `: \`${fact}\`` : ""}`);
      for (const line of index.content.split("\n")) {
        const request = /^- \[ \] (R-\d+) \(\d{4}-\d{2}-\d{2}\) (.+)$/.exec(line);
        const words =
          request?.[2]!
            .toLowerCase()
            .split(/\W+/)
            .filter((word) => word.length > 3) ?? [];
        const text = input.content.toLowerCase();
        if (request && words.filter((word) => text.includes(word)).length >= words.length * 0.75) {
          closures.push({
            id: request[1]!,
            evidence: `${input.title}: ${input.content.split("\n").at(-1)}`,
          });
        }
      }
    }
    if (page.inputs.length === 0 || page.remaining === 0 || page.capReached) break;
  }
  if (learned.length > 0) {
    yield* call({ action: "append", relPath: "decisions.md", text: learned.join("\n") });
  }
  for (const closure of closures) {
    yield* call({ action: "close_request", requestId: closure.id, evidence: closure.evidence });
  }
  // Moves the back half of an oversized index into a topic file, verbatim.
  const current = yield* readFile("MEMORY.md");
  if (Buffer.byteLength(current.content, "utf8") > ProjectDreamService.MEMORY_INDEX_BUDGET_BYTES) {
    const lines = current.content.split("\n");
    const cut = lines.findIndex((line, i) => i > 0 && / service$/.test(line));
    const moved = lines.slice(cut).join("\n");
    yield* call({
      action: "write",
      relPath: "topics/services.md",
      content: `# Services\n\n${moved}`,
    });
    yield* call({
      action: "edit",
      relPath: "MEMORY.md",
      oldStr: moved,
      newStr: "## Services\n- Details per service: `topics/services.md`\n",
      expectedRevision: current.revision,
    });
  }
  const summary = learned.length > 0 ? `Consolidated ${learned.length} input(s).` : "Nothing new.";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!(yield* call({ action: "dream_finish", summary })).failed) return;
  }
});

const agenticLayer = (rootDir: string, prompts: Array<string>, settled: Set<string>) => {
  const executor: ProjectDreamService.ProjectDreamExecutorPort = {
    start: (input) =>
      Effect.sync(() => {
        prompts.push(input.prompt);
        return { threadId: dreamThreadId };
      }),
    isSettled: (threadId) => Effect.sync(() => settled.has(threadId)),
    stop: () => Effect.void,
    archive: () => Effect.void,
  };
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: () =>
      Effect.succeed({
        ...McpToolAccessTestkit.liveThreadShell(dreamThreadId),
        projectId,
        providerInstanceId: DREAM_MODEL.instanceId,
        title: "Dream",
      }),
  });
  const base = Layer.mergeAll(
    ProjectHubLayer.layerTest(
      rootDir,
      undefined,
      undefined,
      Layer.succeed(ProjectDreamService.ProjectDreamExecutor, executor),
    ),
    ServerConfig.layerTest(rootDir, { prefix: "t3-dream-eval-cfg-" }),
    threads,
    NodeCrypto.layer,
  );
  return McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
    Layer.provideMerge(base),
    Layer.provideMerge(NodeServices.layer),
  );
};

const dreamScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-eval"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: "eval",
  projectHubEnabled: true,
  thread: {
    threadId: dreamThreadId,
    providerSessionId: "sess-dream",
    providerInstanceId: DREAM_MODEL.instanceId,
  },
  client: undefined,
};

const snapshotFiles = Effect.fn("evaluateDreaming.snapshot")(function* (
  memory: Pick<ProjectMemoryService.ProjectMemoryService["Service"], "list" | "read">,
) {
  const files: Record<string, string> = {};
  for (const meta of yield* memory.list(projectId)) {
    files[meta.relPath] = (yield* memory.read(projectId, meta.relPath)).content;
  }
  return files as MemoryFiles;
});

/** Shared seeding: both arms' services take the same calls. */
interface SeedServices {
  readonly hub: Pick<ProjectHubService.ProjectHubService["Service"], "enable">;
  readonly memory: Pick<
    ProjectMemoryService.ProjectMemoryService["Service"],
    "list" | "read" | "write"
  >;
  readonly board: Pick<
    ProjectBoardService.ProjectBoardService["Service"],
    "createTask" | "completeTask"
  >;
}

const seedRunInputs = Effect.fn("evaluateDreaming.seedRunInputs")(function* (
  services: SeedServices,
  inputs: Case["inputsPerRun"][number],
) {
  for (const note of inputs.notes ?? []) {
    yield* services.memory.write({ projectId, ...note, actorKind: "user" });
  }
  for (const task of inputs.tasks ?? []) {
    const created = yield* services.board.createTask({ projectId, title: task.title });
    yield* services.board.completeTask({
      projectId,
      taskId: created.id,
      force: true,
      resultSummary: task.resultSummary,
    });
  }
});

const seedHub = Effect.fn("evaluateDreaming.seedHub")(function* (
  services: SeedServices,
  entry: Case,
) {
  yield* services.hub.enable({
    projectId,
    goal: "Ship Acme v3 reports",
    coordinatorModelSelection: null,
    dreamConfig: { modelSelection: DREAM_MODEL },
    createCoordinatorThread: false,
  });
  const index = yield* services.memory.read(projectId, "MEMORY.md");
  yield* services.memory.write({
    projectId,
    relPath: "MEMORY.md",
    content: entry.memory,
    expectedRevision: index.revision,
    actorKind: "user",
  });
  for (const file of entry.otherFiles ?? []) {
    yield* services.memory.write({ projectId, ...file, actorKind: "user" });
  }
});

const runAgenticCase = Effect.fn("evaluateDreaming.agentic")(function* (entry: Case) {
  const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-eval-dream-"));
  const prompts: Array<string> = [];
  const settled = new Set<string>();
  const usage: Usage = { inputTokens: 0, outputTokens: 0, steps: 0, toolErrors: 0 };
  return yield* Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const memory = yield* ProjectMemoryService.ProjectMemoryService;
    const board = yield* ProjectBoardService.ProjectBoardService;
    const dreams = yield* ProjectDreamService.ProjectDreamService;
    const toolkit = yield* ProjectHubToolkit;
    yield* seedHub({ hub, memory, board }, entry);
    const before = yield* snapshotFiles(memory);
    const context = yield* Effect.context<
      ProjectHubService.ProjectHubService | ThreadManagementService.ThreadManagementService
    >();
    const callTool: CallTool = (input) => {
      const decoded = decodeToolInput(input);
      if (Option.isNone(decoded)) {
        return Effect.succeed({ failed: true, text: "Invalid arguments for project_memory." });
      }
      return toolkit
        .handle(
          "project_memory",
          decoded.value as Parameters<typeof toolkit.handle<"project_memory">>[1],
        )
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map(([result]) => ({
            failed: result?.isFailure === true,
            text: encodeJson(result?.result ?? null),
          })),
          Effect.catchCause((cause) => Effect.succeed({ failed: true, text: String(cause) })),
          Effect.provideService(McpInvocationContext.McpInvocationContext, dreamScope),
          Effect.provideContext(context),
        );
    };
    const runs: Array<RunSnapshot> = [];
    for (const inputs of entry.inputsPerRun) {
      yield* seedRunInputs({ hub, memory, board }, inputs);
      settled.delete(dreamThreadId);
      const started = yield* dreams.triggerDream({ projectId, trigger: "scheduled" });
      if (started.status === "running") {
        yield* dryRun
          ? runScriptedWorker(callTool, usage)
          : runModelWorker(prompts.at(-1) ?? "", callTool, usage);
        // A worker that stopped without dream_finish leaves the run partial, as in the product.
        settled.add(dreamThreadId);
        yield* dreams.settleDreamWorkers();
      }
      const run = (yield* dreams.listRuns(projectId, 1))[0]!;
      runs.push({
        files: yield* snapshotFiles(memory),
        status: run.status,
        summary: run.summary,
        changedPaths: run.changedPaths,
        remainingInputCount: run.diagnostics?.remainingInputCount,
      });
    }
    return { before, runs, usage };
  }).pipe(Effect.provide(agenticLayer(rootDir, prompts, settled)));
});

interface OldDreamInput {
  readonly modelSelection: ModelSelection | null;
}
interface OldDreamModule {
  readonly ProjectDreamExecutor: typeof ProjectDreamService.ProjectDreamExecutor;
  readonly ProjectDreamService: typeof ProjectDreamService.ProjectDreamService;
  readonly planDreamPrompt: (input: OldDreamInput) => { readonly prompt: string };
  readonly DreamConsolidationOutputSchema: Schema.Codec<unknown, unknown>;
}

const loadBaseline = async (checkout: string) => {
  const load = (rel: string) =>
    import(NodeURL.pathToFileURL(NodePath.join(checkout, "apps/server/src/projectHub", rel)).href);
  return {
    layer: (await load("ProjectHubLayer.ts")) as typeof ProjectHubLayer,
    dream: (await load("ProjectDreamService.ts")) as OldDreamModule,
    hub: (await load("ProjectHubService.ts")) as typeof ProjectHubService,
    memory: (await load("ProjectMemoryService.ts")) as typeof ProjectMemoryService,
    board: (await load("ProjectBoardService.ts")) as typeof ProjectBoardService,
  };
};
const baseline = values["baseline-checkout"]
  ? await loadBaseline(values["baseline-checkout"])
  : null;
const decodeOldOutput =
  baseline === null
    ? null
    : Schema.decodeEffect(Schema.fromJsonString(baseline.dream.DreamConsolidationOutputSchema));

const runSingleShotCase = Effect.fn("evaluateDreaming.singleShot")(function* (entry: Case) {
  if (baseline === null) return yield* Effect.die(new Error("--baseline-checkout is required."));
  const old = baseline;
  const usage: Usage = { inputTokens: 0, outputTokens: 0, steps: 0, toolErrors: 0 };
  const consolidate = Effect.fn("evaluateDreaming.consolidate")(
    function* (input: OldDreamInput) {
      usage.steps += 1;
      if (dryRun) return { summary: "Dry run: no model.", updates: [] };
      const response = yield* callModel({
        model: values.model,
        max_tokens: 32_000,
        messages: [{ role: "user", content: old.dream.planDreamPrompt(input).prompt }],
      });
      usage.inputTokens += response.usage.input_tokens;
      usage.outputTokens += response.usage.output_tokens;
      const text = response.content.map((block) => String(block.text ?? "")).join("");
      const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
      return (yield* decodeOldOutput!(json)) as never;
    },
    Effect.provide(FetchHttpClient.layer),
    Effect.orDie,
  );
  const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-eval-dream-old-"));
  const layer = old.layer
    .layerTest(
      rootDir,
      undefined,
      undefined,
      Layer.succeed(old.dream.ProjectDreamExecutor, { consolidate } as never),
    )
    .pipe(Layer.provideMerge(NodeServices.layer));
  return yield* Effect.gen(function* () {
    const hub = yield* old.hub.ProjectHubService;
    const memory = yield* old.memory.ProjectMemoryService;
    const board = yield* old.board.ProjectBoardService;
    const dreams = yield* old.dream.ProjectDreamService;
    yield* seedHub({ hub, memory, board }, entry);
    const before = yield* snapshotFiles(memory);
    const runs: Array<RunSnapshot> = [];
    for (const inputs of entry.inputsPerRun) {
      yield* seedRunInputs({ hub, memory, board }, inputs);
      const run = yield* dreams
        .triggerDream({ projectId, trigger: "scheduled" })
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      runs.push({
        files: yield* snapshotFiles(memory),
        status: run?.status ?? "failed",
        summary: run?.summary ?? "",
        changedPaths: run?.changedPaths ?? [],
      });
    }
    return { before, runs, usage };
  }).pipe(Effect.provide(layer), Effect.orDie);
});

const runOne = (entry: Case, arm: string, sample: number) =>
  (arm === "single-shot" ? runSingleShotCase(entry) : runAgenticCase(entry)).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.map(({ before, runs, usage }) => ({
      case: entry.id,
      kind: entry.kind,
      arm,
      sample,
      ...grade(entry, before, runs),
      usage,
      finalIndex: runs.at(-1)?.files["MEMORY.md"] ?? "",
    })),
    Effect.catchCause((cause) =>
      Effect.succeed({ case: entry.id, kind: entry.kind, arm, sample, error: String(cause) }),
    ),
  );

type Row = Effect.Success<ReturnType<typeof runOne>>;

/** Blind A/B: which final MEMORY.md is the better index? Arms are shuffled per pair. */
const judgeArms = Effect.fn("evaluateDreaming.judge")(function* (rows: ReadonlyArray<Row>) {
  const verdicts: Array<{ case: string; sample: number; winner: string }> = [];
  for (const row of rows) {
    if (row.arm !== "agentic" || "error" in row) continue;
    const other = rows.find(
      (candidate) =>
        candidate.arm === "single-shot" &&
        candidate.case === row.case &&
        candidate.sample === row.sample &&
        !("error" in candidate),
    );
    if (other === undefined || "error" in other) continue;
    const agenticFirst = (row.case.length + row.sample) % 2 === 0;
    const [a, b] = agenticFirst
      ? [row.finalIndex, other.finalIndex]
      : [other.finalIndex, row.finalIndex];
    const response = yield* callModel({
      model: values.model,
      max_tokens: 400,
      messages: [
        {
          role: "user",
          content: `Two versions of a project's memory index (MEMORY.md) follow. A good index is lean, links to detail instead of inlining it, keeps every fact and open request findable, and reads clearly. Which is better? Answer with exactly "A" or "B" on the first line, then one sentence why.\n\n<A>\n${a}\n</A>\n\n<B>\n${b}\n</B>`,
        },
      ],
    });
    const choice = String(response.content[0]?.text ?? "")
      .trim()
      .charAt(0);
    const winner =
      choice !== "A" && choice !== "B"
        ? "unclear"
        : (choice === "A") === agenticFirst
          ? "agentic"
          : "single-shot";
    verdicts.push({ case: row.case, sample: row.sample, winner });
  }
  return verdicts;
});

const summary = await Effect.runPromise(
  Effect.gen(function* () {
    NodeFS.mkdirSync(outDirectory, { recursive: true });
    const jobs = arms.flatMap((arm) =>
      selected.flatMap((entry) =>
        Array.from({ length: Number(values.samples) }, (_, sample) => ({ arm, entry, sample })),
      ),
    );
    const rows = yield* Effect.forEach(jobs, ({ arm, entry, sample }) =>
      runOne(entry, arm, sample),
    );
    NodeFS.writeFileSync(
      NodePath.join(outDirectory, "results.ndjson"),
      rows.map((row) => encodeJson(row)).join("\n") + "\n",
    );
    const judged = values.judge && !dryRun ? yield* judgeArms(rows) : [];
    const lines = [
      `model ${dryRun ? "(dry run: scripted worker)" : values.model}`,
      "",
      "| arm | case | pass | checks | metrics | steps | tokens in/out |",
      "|---|---|---|---|---|---|---|",
    ];
    for (const row of rows) {
      if ("error" in row) {
        lines.push(`| ${row.arm} | ${row.case} | error | ${row.error.slice(0, 120)} | | | |`);
        continue;
      }
      const failed = Object.entries(row.checks)
        .filter(([, ok]) => !ok)
        .map(([name]) => name);
      const metrics = Object.entries(row.metrics)
        .map(([name, value]) => `${name}=${Number.isInteger(value) ? value : value.toFixed(2)}`)
        .join(" ");
      lines.push(
        `| ${row.arm} | ${row.case} | ${row.pass ? "yes" : "no"} | ${failed.length === 0 ? "all" : `failed: ${failed.join(", ")}`} | ${metrics} | ${row.usage.steps} | ${row.usage.inputTokens}/${row.usage.outputTokens} |`,
      );
    }
    if (judged.length > 0) {
      lines.push("", "| case | sample | judge prefers |", "|---|---|---|");
      for (const verdict of judged)
        lines.push(`| ${verdict.case} | ${verdict.sample} | ${verdict.winner} |`);
    }
    const report = `${lines.join("\n")}\n`;
    NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), report);
    return report;
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
process.stdout.write(summary);
