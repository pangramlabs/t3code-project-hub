import { assert, it } from "@effect/vitest";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";

const encodeJsonEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.effect("exposes review commit_id as commitId in change request activity", () => {
  const user = { login: "maria" };
  const review = {
    id: 8,
    body: "review body",
    user,
    state: "COMMENT",
    submitted_at: "2026-09-12T00:00:00Z",
    commit_id: "cafe1234",
    html_url: "https://forgejo.test/maria/project/pulls/2#issuecomment-37",
    comments_count: 0,
  };
  const responses: Record<string, unknown> = {
    user,
    "repos/maria/project/issues/2/comments": [],
    "repos/maria/project/pulls/2/reviews": [review],
    "repos/maria/project/pulls/2/reviews/8": review,
    "repos/maria/project/pulls/2/reviews/8/comments": [],
    "repos/maria/project/pulls/2/commits": [],
    "repos/maria/project/issues/2/reactions": [],
    "repos/maria/project/issues/comments/37/reactions": [],
  };

  return Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const activity = yield* provider.getChangeRequestActivity({
      cwd: "/repo",
      repository: "maria/project",
      host: "forgejo.test",
      number: 2,
    });
    const reviewEntry = activity.comments.find((entry) => entry.id === "review:8");
    assert.strictEqual(reviewEntry?.commitId, "cafe1234");
  }).pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          const path = input.path.split("?")[0]!;
          assert.ok(Object.hasOwn(responses, path), `Unexpected Forgejo request: ${path}`);
          const page = Number(new URLSearchParams(input.path.split("?")[1]).get("page"));
          return encodeJsonEffect(page > 1 ? [] : responses[path]).pipe(
            Effect.orDie,
            Effect.map(TestSourceControlHost.processOutput),
          );
        },
      }),
    ),
  );
});
