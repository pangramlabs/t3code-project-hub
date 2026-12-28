import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildNewThreadLink,
  parseNewThreadLink,
  parseThreadLinkPrompt,
  promptLinkAppPath,
  promptLinkDeepLink,
  promptLinkRepositoryName,
  type PromptLinkSourceControl,
  sanitizeLinkedPrompt,
  withoutPromptLinkParams,
} from "./promptLinks.ts";
import { hostedThreadLink } from "./threadLinks.ts";

describe("sanitizeLinkedPrompt", () => {
  it("removes characters a reader cannot see and counts them", () => {
    const tagged = "rate me" + String.fromCodePoint(0xe0041, 0xe0042);
    expect(sanitizeLinkedPrompt(`a\u200Bb\u202Ec\uFEFF${tagged}`)).toEqual({
      text: "abcrate me",
      hiddenCharacters: 5,
    });
    expect(sanitizeLinkedPrompt("a\u2028b\u2029c")).toEqual({
      text: "a\nb\nc",
      hiddenCharacters: 0,
    });
  });

  it("keeps the first line's indentation of a multiline prompt", () => {
    expect(sanitizeLinkedPrompt('\n    if ready:\n        print("go")\n')).toEqual({
      text: '    if ready:\n        print("go")',
      hiddenCharacters: 0,
    });
    expect(sanitizeLinkedPrompt("  Rate me  ").text).toBe("Rate me");
  });
});

const noSourceControl: PromptLinkSourceControl = {
  repository: () => null,
  pullRequest: () => null,
};

describe("parseNewThreadLink", () => {
  it("reads a shared prompt with its optional model", () => {
    expect(
      parseNewThreadLink("?prompt=Rate+me&provider=Codex&model=gpt-5", noSourceControl),
    ).toEqual({
      ok: true,
      value: {
        kind: "new",
        prompt: { text: "Rate me", hiddenCharacters: 0 },
        repository: null,
        provider: "codex",
        model: "gpt-5",
      },
    });
  });

  it("expands GitHub short forms and reads full URLs as written", () => {
    const seen: Array<string> = [];
    const recording: PromptLinkSourceControl = {
      repository: (url) => (seen.push(url), null),
      pullRequest: (url) => (seen.push(url), null),
    };
    for (const search of [
      "?prompt=x&repo=octocat/Hello-World.git",
      "?prompt=x&repo=mona_acme/tool",
      "?prompt=x&repo=https://bitbucket.org/a/b",
      "?pr=octocat/Hello-World/4",
      "?pr=octocat/Hello-World%234",
      "?pr=mona_acme/tool%2342",
      "?pr=https://bitbucket.org/a/b/pull-requests/4",
    ]) {
      parseNewThreadLink(search, recording);
    }
    expect(seen).toEqual([
      "https://github.com/octocat/Hello-World",
      "https://github.com/mona_acme/tool",
      "https://bitbucket.org/a/b",
      "https://github.com/octocat/Hello-World/pull/4",
      "https://github.com/octocat/Hello-World/pull/4",
      "https://github.com/mona_acme/tool/pull/42",
      "https://bitbucket.org/a/b/pull-requests/4",
    ]);
  });

  it("refuses links it cannot open safely", () => {
    expect(parseNewThreadLink("?repo=a/b", noSourceControl).ok).toBe(false);
    expect(parseNewThreadLink("?prompt=%E2%80%8B", noSourceControl).ok).toBe(false);
    expect(parseThreadLinkPrompt("?prompt=%E2%80%8B").ok).toBe(false);
    expect(parseNewThreadLink("?prompt=x&repo=a/b", noSourceControl).ok).toBe(false);
    expect(parseNewThreadLink("?pr=a/b/1", noSourceControl).ok).toBe(false);
    expect(parseNewThreadLink(`?prompt=${"x".repeat(8_001)}`, noSourceControl).ok).toBe(false);
    const acceptAll: PromptLinkSourceControl = {
      ...noSourceControl,
      repository: (url) => ({ host: "github.com", path: "a/b", url }),
    };
    for (const owner of ["_foo", "foo_", "a".repeat(40)]) {
      expect(parseNewThreadLink(`?prompt=x&repo=${owner}/tool`, acceptAll).ok, owner).toBe(false);
    }
  });
});

describe("promptLinkRepositoryName", () => {
  it("names a repository off GitHub with its host", () => {
    const repository = (host: string) => ({ host, path: "a/b", url: `https://${host}/a/b` });
    expect(promptLinkRepositoryName(repository("github.com"))).toBe("a/b");
    expect(promptLinkRepositoryName(repository("bitbucket.org"))).toBe("bitbucket.org/a/b");
  });
});

describe("thread links", () => {
  it("reads the prompt and leaves other parameters in place", () => {
    expect(parseThreadLinkPrompt("?prompt=Fix+it")).toEqual({
      ok: true,
      value: { text: "Fix it", hiddenCharacters: 0 },
    });
    expect(parseThreadLinkPrompt("?panel=diff")).toEqual({ ok: true, value: null });
    expect(withoutPromptLinkParams("?prompt=x&panel=diff")).toBe("?panel=diff");
  });
});

describe("link round trips", () => {
  it("builds a link that parses back to the same prompt", () => {
    const link = buildNewThreadLink({
      prompt: "Swear count & rating?",
      repository: {
        host: "bitbucket.org",
        path: "pingdotgg/t3code",
        url: "https://bitbucket.org/pingdotgg/t3code",
      },
      provider: "claudeAgent",
      model: "opus",
    });
    const path = promptLinkAppPath(link);
    expect(path).toBe(new URL(link).pathname + new URL(link).search);
    expect(new URL(link).searchParams.get("repo")).toBe("https://bitbucket.org/pingdotgg/t3code");
    const parsed = parseNewThreadLink(new URL(link).search, {
      ...noSourceControl,
      repository: (url) => ({ host: "bitbucket.org", path: "pingdotgg/t3code", url }),
    });
    expect(parsed.ok && parsed.value.kind === "new" && parsed.value.prompt.text).toBe(
      "Swear count & rating?",
    );
  });

  it("opens a copied thread link in the app at that thread", () => {
    const link = hostedThreadLink({
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("mcp:1"),
    });
    const path = promptLinkAppPath(link);
    expect(path).toBe("/env-1/mcp%3A1");
    const deepLink = promptLinkDeepLink(path!);
    expect(deepLink).toBe("t3code://threads/env-1/mcp%3A1");
    expect(promptLinkAppPath(deepLink)).toBe(path);
  });

  it("maps app scheme and hosted links to in-app paths, and nothing else", () => {
    expect(promptLinkAppPath("t3code://new?prompt=hi")).toBe("/new?prompt=hi");
    expect(promptLinkAppPath("t3code-dev://threads/env-1/thread-1")).toBe("/env-1/thread-1");
    expect(promptLinkAppPath("t3code://project-hub/env-1/proj-1")).toBe(
      "/project-hub/env-1/proj-1",
    );
    expect(promptLinkAppPath("t3code-dev://project-hub/env-1/proj-1?tab=overview")).toBe(
      "/project-hub/env-1/proj-1?tab=overview",
    );
    expect(promptLinkAppPath("t3code-hub://project-hub/env-1/proj-1?tab=overview")).toBe(
      "/project-hub/env-1/proj-1?tab=overview",
    );
    expect(promptLinkAppPath("t3code-hub-2://threads/env-1/thread-1")).toBe("/env-1/thread-1");
    expect(promptLinkAppPath("projecthub://project-hub/env-1/proj-1")).toBe(
      "/project-hub/env-1/proj-1",
    );
    expect(promptLinkAppPath("project-hub://threads/env-1/thread-1")).toBeNull();
    expect(promptLinkDeepLink("/project-hub/env-1/proj-1?tab=overview")).toBe(
      "t3code://project-hub/env-1/proj-1?tab=overview",
    );
    expect(promptLinkDeepLink("/project-hub/env-1/proj-1?tab=overview", "t3code-hub")).toBe(
      "t3code-hub://project-hub/env-1/proj-1?tab=overview",
    );
    // Ordinary hosted Project Hub routes must not be hijacked by the prompt-link landing interceptor.
    expect(promptLinkAppPath("https://app.b3hub.dev/project-hub/env-1/proj-1")).toBeNull();
    expect(
      promptLinkAppPath("https://app.b3hub.dev/project-hub/env-1/proj-1?tab=board"),
    ).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/env-1")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/../proj-1")).toBeNull();
    // Malformed percent-escapes, whitespace-only decoded IDs, and encoded traversal/separator segments are rejected cleanly.
    expect(promptLinkAppPath("t3code://project-hub/%E0%A4%A/proj-1")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/env-1/%ZZ")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/%2e%2e/proj-1")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/env-1/a%2Fb")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/%20/proj-1")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/%09/proj-1")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/%20%20/proj-1")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/env-1/%20")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/env-1/%09")).toBeNull();
    expect(promptLinkAppPath("t3code://project-hub/env-1/%20%20")).toBeNull();
    expect(promptLinkAppPath("t3code-hub://project-hub/%20/proj-1?tab=overview")).toBeNull();
    expect(promptLinkAppPath("t3code-hub://project-hub/env-1/%20%09?tab=overview")).toBeNull();
    expect(promptLinkAppPath("t3code://threads/%E0%A4%A/thread-1")).toBeNull();
    expect(promptLinkAppPath("t3code://threads/env-1/%ZZ")).toBeNull();
    expect(promptLinkAppPath("t3code://threads/%20/thread-1")).toBeNull();
    expect(promptLinkAppPath("t3code://threads/env-1/%20%20")).toBeNull();
    expect(promptLinkAppPath("https://app.b3hub.dev/env-1/thread-1?prompt=go")).toBe(
      "/env-1/thread-1?prompt=go",
    );
    expect(promptLinkAppPath("https://app.b3hub.dev/threads/env-1/thread-1")).toBe(
      "/env-1/thread-1",
    );
    expect(promptLinkAppPath("https://app.b3hub.dev/threads/env-1/thread-1?prompt=go")).toBe(
      "/env-1/thread-1?prompt=go",
    );
    // The web app's own thread route, reloaded, is no link.
    expect(promptLinkAppPath("https://app.b3hub.dev/env-1/thread-1")).toBeNull();
    expect(promptLinkAppPath("https://app.b3hub.dev/threads/env-1")).toBeNull();
    expect(promptLinkAppPath("https://app.b3hub.dev/settings/general")).toBeNull();
    expect(promptLinkAppPath("https://evil.test/new?prompt=hi")).toBeNull();
    expect(promptLinkAppPath("t3code://app/index.html")).toBeNull();
  });

  it("maps links in browsers without URL.canParse, such as Safari before 17", () => {
    const canParse = URL.canParse;
    Reflect.deleteProperty(URL, "canParse");
    try {
      expect(promptLinkAppPath("https://app.b3hub.dev/new?prompt=hi")).toBe("/new?prompt=hi");
      expect(promptLinkAppPath("https://app.b3hub.dev/")).toBeNull();
      expect(promptLinkAppPath("not a url")).toBeNull();
    } finally {
      URL.canParse = canParse;
    }
  });
});
