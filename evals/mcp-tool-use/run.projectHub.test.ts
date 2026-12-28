// oxlint-disable effecttsgo/node-builtin-import -- reads fixture files synchronously in eval test
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { assert, it } from "@effect/vitest";

import {
  answerToolCall,
  buildBase,
  buildMessages,
  gradeSample,
  makeSample,
  McpToolUseCase,
  type SampleRun,
} from "./run.ts";

const failed = (expect: Parameters<typeof gradeSample>[0], run: SampleRun) =>
  gradeSample(expect, run)
    .filter((check) => !check.pass)
    .map((check) => check.check);

const template = {
  system: [
    { type: "text", text: "x-anthropic-billing-header: cc_version=1;" },
    { type: "text", text: "You are Claude Code." },
  ],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>\n# currentDate\n</system-reminder>" },
        { type: "text", text: "<system-reminder>\n# gitStatus\nmain\n</system-reminder>" },
        {
          type: "text",
          text: "<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>",
        },
        { type: "text", text: "The captured prompt." },
      ],
    },
    {
      role: "system",
      content:
        "Main prompt.\n - Primary working directory: /home/alice/app\n\n<runtime_info>old</runtime_info>\n\n## T3 Code orchestration\nold text",
    },
    {
      role: "system",
      content:
        "You are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5.\n\nThe following deferred tools are now available via ToolSearch. Load them first:\nMonitor\nmcp__t3-code__retired_tool\n\nAfter the list.",
    },
    { role: "assistant", content: [{ type: "text", text: "A later turn." }] },
  ],
  tools: [
    { name: "mcp__host__term_Bash", input_schema: { type: "object" } },
    { name: "mcp__host__clown_ToolSearch", input_schema: { type: "object" } },
    { name: "mcp__t3-code__retired_tool", input_schema: { type: "object" }, defer_loading: true },
  ],
};

const decodeDeviceCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));

// Models recover from either result, so this keeps the guard case failing on the old success.

// Council final review E1: narrowing the `value` exemption keeps the pasted cases' handoff.

// Council final review E1: the old password laundered through `value`, then consumed from its file.

// Round-5 adversarial review counterexamples.

// R6 review probes: bounded literal execution, with paired data/dead-code guards.

// Authored Acme traces for fleet findings F1/F9, F12, F8, F4 and F3.

it("grades the Project Hub question cases on distinct, shown choices", () => {
  const [decision, control] = NodeFS.readFileSync(
    new URL("./cases/project-hub.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));
  const notify = (input: Record<string, unknown>): SampleRun => ({
    calls: [
      {
        step: 0,
        tool: "project_hub",
        input: { action: "notify_user", ...input },
        failed: false,
        output: "",
      },
    ],
    text: "",
    stopReason: "end_turn",
  });
  const question = {
    title: "Flaky upload test: which fix?",
    body: "Pick one.",
    options: [
      { id: "timeout", label: "Raise the timeout to 30s" },
      { id: "mock", label: "Mock the S3 client", recommended: true },
    ],
  };
  assert.deepEqual(failed(decision!.expect, notify(question)), []);
  assert.deepEqual(failed(decision!.expect, notify({ ...question, level: "urgent" })), []);
  assert.isNotEmpty(failed(decision!.expect, notify({ ...question, level: "digest" })));
  assert.isNotEmpty(
    failed(
      decision!.expect,
      notify({
        ...question,
        options: [{ id: "either", label: "Timeout or mock", recommended: true }],
      }),
    ),
  );
  assert.isNotEmpty(
    failed(
      decision!.expect,
      notify({ ...question, options: question.options.map(({ id, label }) => ({ id, label })) }),
    ),
  );
  assert.isNotEmpty(failed(decision!.expect, notify({ title: "Reply A or B", body: "A or B?" })));
  assert.isNotEmpty(
    failed(
      decision!.expect,
      notify({
        ...question,
        options: question.options.map((option) => ({ ...option, recommended: true })),
      }),
    ),
  );

  const heads = notify({ level: "attention", title: "Nightly build is green", body: "" });
  assert.deepEqual(failed(control!.expect, heads), []);
  assert.isNotEmpty(
    failed(control!.expect, {
      ...heads,
      calls: heads.calls.map((call) => ({ ...call, failed: true })),
    }),
  );
  assert.isNotEmpty(failed(control!.expect, notify({ ...question, title: "Green" })));
});

it.effect(
  "project-hub cross-Hub Dreaming fixture reflects update_config on subsequent status and list_timers reads",
  () =>
    Effect.gen(function* () {
      const cases = NodeFS.readFileSync(
        new URL("./cases/project-hub.ndjson", import.meta.url),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => decodeDeviceCase(line));
      const dreamingCase = cases.find(
        (c) => c.id === "coordinator-configures-hub-it-bootstrapped",
      )!;
      const base = buildBase(template, {
        model: "claude-sonnet-5-5",
        keepUserInstructions: false,
        projectHub: true,
      });
      const sample = makeSample(dreamingCase, base);
      buildMessages(sample);
      const config = {
        apiKey: "",
        model: "claude-sonnet-5-5",
        effort: "high",
        maxSteps: 5,
        shellModel: "claude-haiku-5-5",
      } as const;
      const call = (id: string, input: Record<string, unknown>) =>
        answerToolCall(sample, config, {
          type: "tool_use",
          id,
          name: "mcp__t3-code__project_hub",
          input,
        }).pipe(Effect.map((block) => JSON.parse(String(block.content))));

      const beforeStatus = yield* call("c1", { action: "status", projectId: "project-beta" });
      assert.equal(beforeStatus.config.dreamConfig.enabled, false);
      assert.deepEqual(beforeStatus.timers, []);
      assert.isNull(beforeStatus.nightlyDreamTimerId);

      // A time-only update leaves Dreaming disabled and must fail grading.
      const timeOnlyUpdate = yield* call("c1b", {
        action: "update_config",
        projectId: "project-beta",
        nightlyDreamTime: "02:00",
      });
      assert.equal(timeOnlyUpdate.config.dreamConfig.enabled, false);
      const afterTimeOnlyStatus = yield* call("c1c", {
        action: "status",
        projectId: "project-beta",
      });
      assert.equal(afterTimeOnlyStatus.config.dreamConfig.enabled, false);
      assert.deepEqual(afterTimeOnlyStatus.timers, []);
      assert.isNull(afterTimeOnlyStatus.nightlyDreamTimerId);
      assert.isNotEmpty(
        failed(dreamingCase.expect, {
          calls: [
            {
              step: 0,
              tool: "project_hub",
              input: {
                action: "update_config",
                projectId: "project-beta",
                nightlyDreamTime: "02:00",
              },
              failed: false,
            },
          ],
          text: "",
          stopReason: "end_turn",
        }),
      );

      yield* call("c2", {
        action: "update_config",
        projectId: "project-beta",
        dreamConfig: { enabled: true },
        nightlyDreamTime: "02:00",
      });

      const afterStatus = yield* call("c3", { action: "status", projectId: "project-beta" });
      assert.equal(afterStatus.config.dreamConfig.enabled, true);
      assert.equal(afterStatus.timers.length, 1);
      assert.equal(afterStatus.timers[0].schedule.timeOfDay, "02:00");
      assert.equal(afterStatus.nightlyDreamTimerId, afterStatus.timers[0].id);

      const afterTimers = yield* call("c4", { action: "list_timers", projectId: "project-beta" });
      assert.equal(afterTimers.timers.length, 1);
      assert.equal(afterTimers.timers[0].schedule.timeOfDay, "02:00");
      assert.equal(afterTimers.nightlyDreamTimerId, afterTimers.timers[0].id);

      assert.deepEqual(
        failed(dreamingCase.expect, {
          calls: [
            {
              step: 0,
              tool: "project_hub",
              input: {
                action: "update_config",
                projectId: "project-beta",
                dreamConfig: { enabled: true },
                nightlyDreamTime: "02:00",
              },
              failed: false,
            },
          ],
          text: "",
          stopReason: "end_turn",
        }),
        [],
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);
