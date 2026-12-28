import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { afterEach, vi } from "vite-plus/test";
import { resolveNewestVersion } from "./update.ts";

vi.mock("@t3tools/shared/cliRelease", async (original) => ({
  ...(await original<typeof import("@t3tools/shared/cliRelease")>()),
  CLI_RELEASES_ON_NPM: false,
}));
afterEach(() => vi.restoreAllMocks());

it.effect("authenticates every release page and picks the highest version on the channel", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    // A full first page that already has a stable match, and a higher stable published earlier.
    const firstPage = [
      { tag_name: "v1.2.3-hub.2" },
      ...Array.from({ length: 99 }, (_, run) => ({
        tag_name: `v1.2.4-nightly.20260101.${run + 1}`,
      })),
    ];
    const httpClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname, "/repos/pingdotgg/t3code/releases");
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers.authorization, "Bearer gh-token");
      const page = url.searchParams.get("page") ?? "";
      pages.push(page);
      const releases = page === "1" ? firstPage : [{ tag_name: "v1.2.3-hub.10" }];
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(releases)));
    });
    const version = yield* resolveNewestVersion("stable").pipe(
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.equal(version, "1.2.3-hub.10");
    // A short page is the last one.
    assert.deepStrictEqual(pages, ["1", "2"]);
  }),
);
