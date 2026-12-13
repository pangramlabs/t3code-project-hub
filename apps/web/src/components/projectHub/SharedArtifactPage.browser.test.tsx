import type {
  RelayPublicShareComment,
  RelayPublicShareCommentsListResponse,
  RelayPublicShareViewResponse,
} from "@t3tools/contracts/relay";
import {
  buildSharedArtifactSandboxFrameHtml,
  buildSharedArtifactSandboxHeaders,
} from "@t3tools/shared/artifactFrame";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { ArtifactCommentRail } from "./ArtifactCommentRail";
import { SharedArtifactPageContent, type SharedArtifactAuthController } from "./SharedArtifactPage";

const RELAY_URL = "https://relay.example.test";
const SANDBOX_ORIGIN = "https://sandbox.b3tunnels.dev";

function makeAuth(overrides?: Partial<SharedArtifactAuthController>): SharedArtifactAuthController {
  return {
    isLoaded: true,
    isSignedIn: false,
    getToken: vi.fn(async () => null),
    signIn: vi.fn(),
    signOut: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeShare(overrides: Partial<RelayPublicShareViewResponse>): RelayPublicShareViewResponse {
  return {
    shareId: "share-1",
    slug: "arch-spec",
    title: "Architecture Spec",
    kind: "markdown",
    mimeType: "text/markdown",
    summary: "System architecture overview",
    tags: ["design"],
    ownerDisplayName: "Ben",
    accessMode: "public",
    effectiveRole: "viewer",
    publishedVersion: 2,
    snapshotSeq: 2,
    contentByteSize: 120,
    content: "# Architecture\n\nCloud snapshots stay online when the devbox sleeps.",
    hasBlob: false,
    createdAt: "2026-12-08T01:00:00.000Z",
    updatedAt: "2026-12-08T01:30:00.000Z",
    ...overrides,
  };
}

it("renders markdown artifact with persistent UGC banner and submits abuse reports", async () => {
  const reportBodies: Array<unknown> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-md") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify(makeShare({ effectiveRole: "commenter" })), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/shares/tok-md/comments") && (!init?.method || init.method === "GET")) {
      const payload: RelayPublicShareCommentsListResponse = {
        shareId: "share-1",
        effectiveRole: "commenter",
        canComment: false,
        isSignedIn: false,
        comments: [],
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/shares/tok-md/report") && init?.method === "POST") {
      reportBodies.push(JSON.parse(String(init.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true, reportId: "rep-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-md"
      auth={makeAuth()}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );

  await expect.element(screen.getByText("Architecture Spec")).toBeVisible();
  const banner = document.querySelector<HTMLElement>('header[role="banner"]');
  expect(banner).not.toBeNull();
  await expect
    .element(screen.getByText("User-generated content. Not affiliated with B3 Project Hub."))
    .toBeVisible();
  await expect
    .element(screen.getByText("Cloud snapshots stay online when the devbox sleeps."))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Sign in to comment" })).toBeVisible();

  // Full metadata (summary, slug, badges, owner) lives in the Artifact details popover.
  await userEvent.click(screen.getByRole("button", { name: "Artifact details" }));
  await expect.element(page.getByText("Commenter", { exact: true })).toBeVisible();
  await expect.element(page.getByText("System architecture overview")).toBeVisible();
  await expect.element(page.getByText("arch-spec", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Version v2")).toBeVisible();
  await expect.element(page.getByText("Shared by Ben")).toBeVisible();
  await userEvent.keyboard("{Escape}");

  await userEvent.click(screen.getByRole("button", { name: "Report abuse" }));
  await expect
    .element(page.getByText(/Flag this shared artifact if it contains phishing/i))
    .toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Submit report" }));
  await expect
    .element(page.getByText("Thank you. Your abuse report has been recorded for review."))
    .toBeVisible();
  expect(reportBodies).toEqual([{ reason: "phishing", details: "" }]);
});

it("embeds HTML artifacts inside the strict cross-eTLD+1 sandbox iframe", async () => {
  const fetchImpl = vi.fn(
    async () =>
      new Response(
        JSON.stringify(
          makeShare({
            kind: "html",
            mimeType: "text/html",
            title: "Interactive Chart",
            content: "<html><body><h1>Chart</h1></body></html>",
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-html"
      auth={makeAuth()}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );

  await expect.element(screen.getByText("Interactive Chart")).toBeVisible();
  const banner = document.querySelector<HTMLElement>('header[role="banner"]');
  const iframe = document.querySelector("iframe");
  expect(banner).not.toBeNull();
  expect(iframe).not.toBeNull();
  expect(banner?.contains(iframe!)).toBe(false);
  expect(iframe?.closest(".max-w-5xl")).toBeNull();
  expect(iframe?.closest('[data-slot="scroll-area-viewport"]')).toBeNull();
  expect(iframe?.className).toContain("h-full");
  expect(iframe?.className).toContain("w-full");
  expect(iframe?.className).not.toContain("h-[72vh]");
  expect(iframe?.getAttribute("src")).toMatch(
    /^https:\/\/sandbox\.b3tunnels\.dev\/frame#nonce=[0-9a-f]{32}$/u,
  );
  expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
});

it("completes the real opaque-origin MessagePort handshake and mounts HTML inside sandbox=allow-scripts", async () => {
  const sandboxHtml = buildSharedArtifactSandboxFrameHtml([window.location.origin]);
  const sandboxBlobUrl = URL.createObjectURL(new Blob([sandboxHtml], { type: "text/html" }));

  let mounted: {
    readonly text: string;
    readonly frameOrigin: string;
    readonly eventOrigin: string;
  } | null = null;
  const onMounted = (event: MessageEvent) => {
    const data = event.data as {
      readonly type?: unknown;
      readonly text?: unknown;
      readonly origin?: unknown;
    } | null;
    if (data?.type !== "test:artifact-mounted") return;
    mounted = {
      text: String(data.text ?? ""),
      frameOrigin: String(data.origin ?? ""),
      eventOrigin: event.origin,
    };
  };
  window.addEventListener("message", onMounted);

  const artifactHtml = `<!doctype html>
<html>
  <body>
    <h1 id="mounted-heading">Opaque Sandbox Mounted OK</h1>
    <script>
      window.parent.postMessage(
        {
          type: "test:artifact-mounted",
          text: document.getElementById("mounted-heading").textContent,
          origin: window.origin,
        },
        "*"
      );
    </script>
  </body>
</html>`;

  const fetchImpl = vi.fn(
    async () =>
      new Response(
        JSON.stringify(
          makeShare({
            kind: "html",
            mimeType: "text/html",
            title: "Live Opaque Sandbox Demo",
            content: artifactHtml,
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );

  try {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-html-live"
        auth={makeAuth()}
        relayUrl={RELAY_URL}
        sandboxFrameUrl={sandboxBlobUrl}
        fetchImpl={fetchImpl}
      />,
    );

    await expect.element(screen.getByText("Live Opaque Sandbox Demo")).toBeVisible();
    const iframe = document.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("src")).toMatch(/^blob:.*#nonce=[0-9a-f]{32}$/u);

    await vi.waitFor(() => {
      expect(mounted).toEqual({
        text: "Opaque Sandbox Mounted OK",
        frameOrigin: "null",
        eventOrigin: "null",
      });
    });
  } finally {
    window.removeEventListener("message", onMounted);
    URL.revokeObjectURL(sandboxBlobUrl);
  }
});

it("allows inline data: and blob: video in shared HTML sandbox CSP while blocking external network media", async () => {
  // 2x2 single-frame VP8 WebM video fixture.
  const TINY_WEBM_BASE64 =
    "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHNTbuMU6uEElTDZ1OsggET7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpyrXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMBZUrmvBrgEAAAAAAAA414EBc8WITcqKK7P5+G+cgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4ImwgQK6gQKagQISVMNn2HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjAuMTYuMTAwc3OyY8CLY8WITcqKK7P5+G9nyKFFo4dFTkNPREVSRIeUTGF2YzYwLjMxLjEwMiBsaWJ2cHgfQ7Z1p+eBAKOigQAAgBACAJ0BKgIAAgALxwiFhYiFhIg/ggAMDWAA/ua1AA==";

  // Enforce the exact fetch/resource directives from buildSharedArtifactSandboxHeaders via <meta>
  // (frame-ancestors and sandbox are header-only directives; <iframe sandbox="allow-scripts"> enforces sandbox).
  const rawCsp =
    buildSharedArtifactSandboxHeaders([window.location.origin])["Content-Security-Policy"] ?? "";
  expect(rawCsp).toContain("media-src data: blob:");
  const metaCsp = rawCsp
    .split(";")
    .map((segment) => segment.trim())
    .filter(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith("frame-ancestors") &&
        !segment.startsWith("sandbox"),
    )
    .join("; ");

  const sandboxHtml = buildSharedArtifactSandboxFrameHtml([window.location.origin]);
  const sandboxBlobUrl = URL.createObjectURL(new Blob([sandboxHtml], { type: "text/html" }));

  let report: Record<string, unknown> | null = null;
  const onMessage = (event: MessageEvent) => {
    if (event.data?.type === "test:shared-media-report") {
      report = event.data as Record<string, unknown>;
    }
  };
  window.addEventListener("message", onMessage);

  const artifactHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${metaCsp}">
  </head>
  <body>
    <video id="data-vid" controls autoplay loop muted playsinline>
      <source src="data:video/webm;base64,${TINY_WEBM_BASE64}" type="video/webm">
    </video>
    <video id="blob-vid" muted playsinline></video>
    <script>
      (function () {
        var violations = [];
        window.addEventListener("securitypolicyviolation", function (e) {
          violations.push({
            effectiveDirective: e.effectiveDirective,
            blockedURI: e.blockedURI,
          });
        });
        function waitMeta(el) {
          return new Promise(function (resolve, reject) {
            if (el.readyState >= 1) return resolve({ width: el.videoWidth, readyState: el.readyState });
            el.addEventListener("loadedmetadata", function () {
              resolve({ width: el.videoWidth, readyState: el.readyState });
            }, { once: true });
            el.addEventListener("error", function () {
              reject(new Error("media-error"));
            }, { once: true });
          });
        }
        var raw = atob(${JSON.stringify(TINY_WEBM_BASE64)});
        var bytes = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        var blobUrl = URL.createObjectURL(new Blob([bytes], { type: "video/webm" }));
        var blobVid = document.getElementById("blob-vid");
        blobVid.src = blobUrl;

        Promise.all([
          waitMeta(document.getElementById("data-vid")),
          waitMeta(blobVid),
        ]).then(function (results) {
          var violationsBeforeExternal = violations.slice();
          var blockedPromise = new Promise(function (resolve) {
            window.addEventListener("securitypolicyviolation", function onExt(e) {
              if (e.effectiveDirective === "media-src") {
                window.removeEventListener("securitypolicyviolation", onExt);
                resolve({ effectiveDirective: e.effectiveDirective, blockedURI: e.blockedURI });
              }
            });
          });
          var ext = document.createElement("video");
          ext.src = "https://example.invalid/evil.mp4";
          document.body.appendChild(ext);
          return blockedPromise.then(function (externalViolation) {
            window.parent.postMessage({
              type: "test:shared-media-report",
              dataVideo: results[0],
              blobVideo: results[1],
              violationsBeforeExternal: violationsBeforeExternal,
              externalViolation: externalViolation,
            }, "*");
          });
        });
      })();
    </script>
  </body>
</html>`;

  const fetchImpl = vi.fn(
    async () =>
      new Response(
        JSON.stringify(
          makeShare({
            kind: "html",
            mimeType: "text/html",
            title: "Shared Video Artifact",
            content: artifactHtml,
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );

  try {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-html-video"
        auth={makeAuth()}
        relayUrl={RELAY_URL}
        sandboxFrameUrl={sandboxBlobUrl}
        fetchImpl={fetchImpl}
      />,
    );

    await expect.element(screen.getByText("Shared Video Artifact")).toBeVisible();
    await vi.waitFor(() => {
      expect(report).not.toBeNull();
    });

    expect(report).toMatchObject({
      dataVideo: { width: 2 },
      blobVideo: { width: 2 },
      violationsBeforeExternal: [],
      externalViolation: {
        effectiveDirective: "media-src",
        blockedURI: "https://example.invalid/evil.mp4",
      },
    });
    expect(
      (report!.dataVideo as { readonly readyState: number }).readyState,
    ).toBeGreaterThanOrEqual(1);
    expect(
      (report!.blobVideo as { readonly readyState: number }).readyState,
    ).toBeGreaterThanOrEqual(1);
  } finally {
    window.removeEventListener("message", onMessage);
    URL.revokeObjectURL(sandboxBlobUrl);
  }
});

it("renders Clerk sign-in gate on 401 and access denied on 403", async () => {
  const signIn = vi.fn();
  const fetch401 = vi.fn(
    async () => new Response(JSON.stringify({ error: "sign_in_required" }), { status: 401 }),
  );

  {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-private"
        auth={makeAuth({ signIn })}
        relayUrl={RELAY_URL}
        sandboxOrigin={SANDBOX_ORIGIN}
        fetchImpl={fetch401}
      />,
    );

    await expect.element(screen.getByText("Sign in to view this artifact")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(signIn).toHaveBeenCalledOnce();
  }

  const fetch403 = vi.fn(
    async () => new Response(JSON.stringify({ error: "access_denied" }), { status: 403 }),
  );
  {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-private"
        auth={makeAuth({ isSignedIn: true })}
        relayUrl={RELAY_URL}
        sandboxOrigin={SANDBOX_ORIGIN}
        fetchImpl={fetch403}
      />,
    );
    await expect.element(screen.getByText("Access denied")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Switch account" })).toBeVisible();
  }
});

it("renders pretty-printed JSON and authenticated image blobs", async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const authHeaders: Array<string | null> = [];
  const fetchImg = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    authHeaders.push(headers.get("authorization"));
    if (url.endsWith("/blob")) {
      return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.endsWith("/comments")) {
      const payload: RelayPublicShareCommentsListResponse = {
        shareId: "share-1",
        effectiveRole: "viewer",
        canComment: false,
        isSignedIn: true,
        comments: [],
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify(
        makeShare({
          kind: "image",
          mimeType: "image/png",
          title: "Launch Screenshot",
          content: null,
          hasBlob: true,
          accessMode: "email_list",
        }),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-img"
      auth={makeAuth({ isSignedIn: true, getToken: async () => "clerk-jwt-xyz" })}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImg}
    />,
  );

  const img = screen.getByAltText("Launch Screenshot");
  await expect.element(img).toBeVisible();
  const imgEl = document.querySelector<HTMLImageElement>('img[alt="Launch Screenshot"]');
  expect(imgEl).not.toBeNull();
  expect(imgEl?.closest(".max-w-5xl")).toBeNull();
  expect(imgEl?.className).toContain("max-h-full");
  expect(imgEl?.className).toContain("max-w-full");
  expect(imgEl?.className).not.toContain("max-h-[75vh]");
  expect(authHeaders.length).toBeGreaterThanOrEqual(2);
  expect(authHeaders.every((header) => header === "Bearer clerk-jwt-xyz")).toBe(true);
});

it("supports Phase 2 hosted Markdown comments, document comments on JSON, and owner moderation", async () => {
  const createdBodies: Array<unknown> = [];
  const moderatedCalls: Array<unknown> = [];
  const comments: Array<RelayPublicShareComment> = [
    {
      id: "cloud-1",
      shareId: "share-1",
      seq: 1,
      parentCommentId: null,
      origin: "external",
      anchorKind: "text_range",
      artifactVersion: 2,
      quote: "Cloud snapshots stay online",
      prefixContext: "# Architecture\n\n",
      suffixContext: " when the devbox sleeps.",
      startOffset: 16,
      endOffset: 43,
      authorDisplayName: "Alice Reviewer",
      authorEmail: "alice@example.com",
      isOwnComment: false,
      isOwnerAuthor: false,
      body: "Can we document retry cadence here?",
      resolvedAt: null,
      resolvedBy: null,
      hiddenAt: null,
      hiddenBy: null,
      createdAt: "2026-12-08T01:35:00.000Z",
      updatedAt: "2026-12-08T01:35:00.000Z",
    },
  ];

  const fetchOwnerMd = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-owner") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify(makeShare({ effectiveRole: "owner" })), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/shares/tok-owner/comments") && (!init?.method || init.method === "GET")) {
      const payload: RelayPublicShareCommentsListResponse = {
        shareId: "share-1",
        effectiveRole: "owner",
        canComment: true,
        isSignedIn: true,
        comments,
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/shares/tok-owner/comments/cloud-1/moderate") && init?.method === "POST") {
      moderatedCalls.push(JSON.parse(String(init.body ?? "{}")));
      comments[0] = {
        ...comments[0]!,
        hiddenAt: "2026-12-08T01:40:00.000Z",
        hiddenBy: "owner",
      };
      return new Response(JSON.stringify(comments[0]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-owner"
        auth={makeAuth({ isSignedIn: true, getToken: async () => "owner-jwt" })}
        relayUrl={RELAY_URL}
        sandboxOrigin={SANDBOX_ORIGIN}
        fetchImpl={fetchOwnerMd}
      />,
    );

    await expect.element(screen.getByText("Can we document retry cadence here?")).toBeVisible();
    await expect.element(screen.getByText("alice@example.com")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(moderatedCalls).toEqual([{ action: "hide" }]);
    await expect.element(screen.getByText("Hidden from shared link")).toBeVisible();
  }

  // Non-Markdown JSON artifact: commenter posts a document-anchored comment.
  const jsonComments: Array<RelayPublicShareComment> = [];
  const fetchJson = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-json") && (!init?.method || init.method === "GET")) {
      return new Response(
        JSON.stringify(
          makeShare({
            kind: "json",
            mimeType: "application/json",
            title: "Metrics Payload",
            content: JSON.stringify({ latencyMs: 42 }),
            effectiveRole: "commenter",
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/shares/tok-json/comments") && (!init?.method || init.method === "GET")) {
      const payload: RelayPublicShareCommentsListResponse = {
        shareId: "share-1",
        effectiveRole: "commenter",
        canComment: true,
        isSignedIn: true,
        comments: jsonComments,
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/shares/tok-json/comments") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body ?? "{}")) as { body: string };
      createdBodies.push(parsed);
      const created: RelayPublicShareComment = {
        id: "cloud-doc-1",
        shareId: "share-1",
        seq: 1,
        parentCommentId: null,
        origin: "external",
        anchorKind: "document",
        artifactVersion: 2,
        quote: "",
        prefixContext: "",
        suffixContext: "",
        startOffset: 0,
        endOffset: 0,
        authorDisplayName: "Alice Reviewer",
        authorEmail: null,
        isOwnComment: true,
        isOwnerAuthor: false,
        body: parsed.body,
        resolvedAt: null,
        resolvedBy: null,
        hiddenAt: null,
        hiddenBy: null,
        createdAt: "2026-12-08T01:45:00.000Z",
        updatedAt: "2026-12-08T01:45:00.000Z",
      };
      jsonComments.push(created);
      return new Response(JSON.stringify(created), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-json"
        auth={makeAuth({ isSignedIn: true, getToken: async () => "alice-jwt" })}
        relayUrl={RELAY_URL}
        sandboxOrigin={SANDBOX_ORIGIN}
        fetchImpl={fetchJson}
      />,
    );

    await expect.element(screen.getByText("Metrics Payload")).toBeVisible();
    await userEvent.type(
      screen.getByRole("textbox", { name: "Document comment text" }),
      "Looks great!",
    );
    await userEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(createdBodies).toEqual([
      { anchorKind: "document", artifactVersion: 2, body: "Looks great!" },
    ]);
    await expect.element(screen.getByText("Looks great!")).toBeVisible();
    await expect.element(screen.getByText("Document comment")).toBeVisible();
  }
});

it("renders Hub external badges, explicit 'Reply to shared thread' label, and moderation buttons in ArtifactCommentRail", async () => {
  const onModerateComment = vi.fn(async () => undefined);
  const onSubmitReply = vi.fn(async () => true);

  await using screen = await render(
    <div className="h-[600px] w-96">
      <ArtifactCommentRail
        mode="hub"
        workspaceRoot={undefined}
        viewingVersion={1}
        threads={[
          {
            anchor: {
              id: "anchor-ext-1",
              projectId: "proj-1" as never,
              artifactId: "art-1",
              artifactVersion: 1,
              rootPostId: "post-ext-1",
              anchorKind: "text_range",
              quote: "sync cursor monotonic",
              prefixContext: "",
              suffixContext: "",
              startOffset: 0,
              endOffset: 21,
              resolvedAt: null,
              resolvedBy: null,
              createdAt: "2026-12-08T01:00:00.000Z",
              updatedAt: "2026-12-08T01:00:00.000Z",
            },
            rootPost: {
              id: "post-ext-1",
              projectId: "proj-1" as never,
              channelId: "ch-1",
              taskId: null,
              authorKind: "external",
              authorThreadId: null,
              authorLabel: "Alice Reviewer (Shared)",
              kind: "review",
              body: "Please clarify the cursor behavior.",
              artifactIds: ["art-1"],
              mentions: [],
              createdAt: "2026-12-08T01:00:00.000Z",
            },
            replies: [],
            sharedThread: {
              shareId: "share-1",
              shareActive: true,
              rootCloudCommentId: "cloud-1",
              hiddenAt: null,
              hiddenBy: null,
              deletedAt: null,
              commentsByPostId: {
                "post-ext-1": {
                  cloudCommentId: "cloud-1",
                  shareId: "share-1",
                  origin: "external",
                  authorUserId: "user_alice",
                  authorEmail: "alice@example.com",
                  hiddenAt: null,
                  hiddenBy: null,
                  deletedAt: null,
                },
              },
            },
          },
        ]}
        resolvedAnchors={new Map()}
        loading={false}
        showResolved={true}
        onToggleShowResolved={vi.fn()}
        activeThreadId="anchor-ext-1"
        onFocusThread={vi.fn()}
        pendingDraftAnchor={null}
        submittingDraft={false}
        onCancelDraft={vi.fn()}
        onSubmitDraft={vi.fn(async () => true)}
        submittingReplyAnchorId={null}
        resolvingAnchorId={null}
        canCreateComment={true}
        canReplyComment={true}
        canResolveComment={true}
        onSubmitReply={onSubmitReply}
        onToggleResolve={vi.fn(async () => undefined)}
        onModerateComment={onModerateComment}
      />
    </div>,
  );

  await expect.element(screen.getByText("External · Shared link")).toBeVisible();
  await expect.element(screen.getByText("alice@example.com")).toBeVisible();
  await expect
    .element(screen.getByText("Your reply will be visible on the shared link."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Reply to shared thread" }))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hide" }));
  expect(onModerateComment).toHaveBeenCalledWith("cloud-1", "hide");
});

it("discards cached owner-only emails and hidden comments when auth session changes or comment refresh fails with 403", async () => {
  let failCommentsWith403 = false;
  const ownerComments: ReadonlyArray<RelayPublicShareComment> = [
    {
      id: "cloud-owner-secret-1",
      shareId: "share-cache-1",
      seq: 1,
      parentCommentId: null,
      origin: "external",
      anchorKind: "text_range",
      artifactVersion: 2,
      quote: "hello",
      prefixContext: "",
      suffixContext: "",
      startOffset: 0,
      endOffset: 5,
      authorDisplayName: "Alice Reviewer",
      authorEmail: "alice-private@example.com",
      isOwnComment: false,
      isOwnerAuthor: false,
      body: "Hidden owner-only review note",
      resolvedAt: null,
      resolvedBy: null,
      hiddenAt: "2026-12-08T01:40:00.000Z",
      hiddenBy: "owner",
      createdAt: "2026-12-08T01:35:00.000Z",
      updatedAt: "2026-12-08T01:40:00.000Z",
    },
  ];
  const viewerComments: ReadonlyArray<RelayPublicShareComment> = [
    {
      id: "cloud-public-1",
      shareId: "share-cache-1",
      seq: 2,
      parentCommentId: null,
      origin: "external",
      anchorKind: "text_range",
      artifactVersion: 2,
      quote: "hello",
      prefixContext: "",
      suffixContext: "",
      startOffset: 0,
      endOffset: 5,
      authorDisplayName: "Public Commenter",
      authorEmail: null,
      isOwnComment: false,
      isOwnerAuthor: false,
      body: "Publicly visible note",
      resolvedAt: null,
      resolvedBy: null,
      hiddenAt: null,
      hiddenBy: null,
      createdAt: "2026-12-08T01:41:00.000Z",
      updatedAt: "2026-12-08T01:41:00.000Z",
    },
  ];

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const authHeader = new Headers(init?.headers).get("authorization");
    const isOwner = authHeader === "Bearer owner-jwt";

    if (url.endsWith("/v1/shares/tok-cache")) {
      return new Response(
        JSON.stringify(
          makeShare({
            shareId: "share-cache-1",
            effectiveRole: isOwner ? "owner" : "commenter",
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/shares/tok-cache/comments")) {
      if (failCommentsWith403) {
        return new Response(JSON.stringify({ code: "access_denied" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      const payload: RelayPublicShareCommentsListResponse = isOwner
        ? {
            shareId: "share-cache-1",
            effectiveRole: "owner",
            canComment: true,
            isSignedIn: true,
            comments: ownerComments,
          }
        : {
            shareId: "share-cache-1",
            effectiveRole: "commenter",
            canComment: false,
            isSignedIn: Boolean(authHeader),
            comments: viewerComments,
          };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  const ownerAuth = makeAuth({
    isSignedIn: true,
    sessionKey: "user_owner:sess_1",
    getToken: async () => "owner-jwt",
  });
  const anonAuth = makeAuth({
    isSignedIn: false,
    sessionKey: "anon",
    getToken: async () => null,
  });
  const viewerAuth = makeAuth({
    isSignedIn: true,
    sessionKey: "user_viewer:sess_2",
    getToken: async () => "viewer-jwt",
  });

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-cache"
      auth={ownerAuth}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );

  // 1. Owner sees private email + hidden comment.
  await expect.element(screen.getByText("alice-private@example.com")).toBeVisible();
  await expect.element(screen.getByText("Hidden owner-only review note")).toBeVisible();

  // 2. Same owner session hits 403 on refresh -> cached owner data is immediately discarded.
  failCommentsWith403 = true;
  await userEvent.click(screen.getByRole("button", { name: "Refresh comments" }));
  await expect.element(screen.getByText("alice-private@example.com")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Hidden owner-only review note")).not.toBeInTheDocument();

  // Re-load as owner, then sign out while comments fail -> zero stale owner data may leak!
  failCommentsWith403 = false;
  await userEvent.click(screen.getByRole("button", { name: "Refresh comments" }));
  await expect.element(screen.getByText("alice-private@example.com")).toBeVisible();

  failCommentsWith403 = true;
  await screen.rerender(
    <SharedArtifactPageContent
      shareToken="tok-cache"
      auth={anonAuth}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );
  await expect.element(screen.getByText("alice-private@example.com")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Hidden owner-only review note")).not.toBeInTheDocument();

  // 3. Switch directly from signed-in owner to signed-in viewer (both isSignedIn: true, different sessionKey).
  failCommentsWith403 = false;
  await screen.rerender(
    <SharedArtifactPageContent
      shareToken="tok-cache"
      auth={ownerAuth}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );
  await expect.element(screen.getByText("alice-private@example.com")).toBeVisible();

  await screen.rerender(
    <SharedArtifactPageContent
      shareToken="tok-cache"
      auth={viewerAuth}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );
  await expect.element(screen.getByText("Publicly visible note")).toBeVisible();
  await expect.element(screen.getByText("alice-private@example.com")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Hidden owner-only review note")).not.toBeInTheDocument();
});

it("refreshes an open reviewer tab on live snapshot updates while preserving draft text and succeeds submitting on the new version", async () => {
  let currentVersion = 1;
  let currentSeq = 1;
  let nextCommentId = 1;
  const comments: Array<RelayPublicShareComment> = [];
  const submittedPayloads: Array<{ readonly artifactVersion?: number; readonly body: string }> = [];

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-live-ver") && (!init?.method || init.method === "GET")) {
      return new Response(
        JSON.stringify(
          makeShare({
            shareId: "share-live-ver",
            kind: "json",
            mimeType: "application/json",
            title: "Live Snapshot Metrics",
            effectiveRole: "commenter",
            publishedVersion: currentVersion,
            snapshotSeq: currentSeq,
            content: JSON.stringify({ snapshotVersion: currentVersion }),
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (
      url.endsWith("/v1/shares/tok-live-ver/comments") &&
      (!init?.method || init.method === "GET")
    ) {
      const payload: RelayPublicShareCommentsListResponse = {
        shareId: "share-live-ver",
        effectiveRole: "commenter",
        canComment: true,
        isSignedIn: true,
        publishedVersion: currentVersion,
        snapshotSeq: currentSeq,
        comments: [...comments],
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/shares/tok-live-ver/comments") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body ?? "{}")) as {
        readonly artifactVersion?: number;
        readonly body: string;
      };
      submittedPayloads.push(parsed);
      if (parsed.artifactVersion !== currentVersion) {
        return new Response(
          JSON.stringify({
            code: "share_invalid",
            reason: "version_mismatch",
            publishedVersion: currentVersion,
            traceId: "tr-ver-mismatch",
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      const created: RelayPublicShareComment = {
        id: `cloud-ver-${nextCommentId}`,
        shareId: "share-live-ver",
        seq: nextCommentId,
        parentCommentId: null,
        origin: "external",
        anchorKind: "document",
        artifactVersion: currentVersion,
        quote: "",
        prefixContext: "",
        suffixContext: "",
        startOffset: 0,
        endOffset: 0,
        authorDisplayName: "Alice Reviewer",
        authorEmail: null,
        isOwnComment: true,
        isOwnerAuthor: false,
        body: parsed.body,
        resolvedAt: null,
        resolvedBy: null,
        hiddenAt: null,
        hiddenBy: null,
        createdAt: `2026-12-08T02:0${nextCommentId}:00.000Z`,
        updatedAt: `2026-12-08T02:0${nextCommentId}:00.000Z`,
      };
      nextCommentId += 1;
      comments.push(created);
      return new Response(JSON.stringify(created), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-live-ver"
      auth={makeAuth({
        isSignedIn: true,
        sessionKey: "user_alice:sess_1",
        getToken: async () => "alice-jwt",
      })}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
  );

  // 1. Page loads at v1; reviewer starts drafting a comment.
  await expect.element(screen.getByText("v1", { exact: true })).toBeVisible();
  const composer = screen.getByRole("textbox", { name: "Document comment text" });
  await userEvent.type(composer, "Draft written on v1");

  // 2. Owner publishes v2 while tab stays open. Reviewer clicks Comment -> hits version_mismatch,
  //    tab auto-refreshes to v2 WITHOUT losing the draft, shows notice, then resubmitting succeeds on v2!
  currentVersion = 2;
  currentSeq = 2;
  await userEvent.click(screen.getByRole("button", { name: "Comment" }));

  await expect.element(screen.getByText("v2", { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "This artifact was updated to v2 and refreshed to the latest version. Review your highlight or resubmit.",
      ),
    )
    .toBeVisible();
  await expect.element(composer).toHaveValue("Draft written on v1");

  await userEvent.click(screen.getByRole("button", { name: "Comment" }));
  await expect.element(screen.getByText("Draft written on v1")).toBeVisible();
  await expect.element(composer).toHaveValue("");

  // 3. Owner publishes v3 while reviewer types another draft; clicking Refresh comments detects v3,
  //    refreshes snapshot to v3 while preserving the typed draft, and submitting succeeds immediately on v3!
  await userEvent.type(composer, "Draft preserved across comments refresh");
  currentVersion = 3;
  currentSeq = 3;
  await userEvent.click(screen.getByRole("button", { name: "Refresh comments" }));

  await expect.element(screen.getByText("v3", { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "This artifact was updated to v3 and refreshed to the latest version. Review your highlight or resubmit.",
      ),
    )
    .toBeVisible();
  await expect.element(composer).toHaveValue("Draft preserved across comments refresh");

  await userEvent.click(screen.getByRole("button", { name: "Comment" }));
  await expect.element(screen.getByText("Draft preserved across comments refresh")).toBeVisible();
  expect(submittedPayloads.map((p) => p.artifactVersion)).toEqual([1, 2, 3]);
});

it("scrolls a tall shared markdown artifact inside a viewport-constrained overflow-hidden host", async () => {
  const prevViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 600);
  await using _restoreViewport = {
    [Symbol.asyncDispose]: () => page.viewport(prevViewport.width, prevViewport.height),
  };

  const tallMarkdown = Array.from(
    { length: 60 },
    (_, i) =>
      `## Section ${i + 1}\n\nParagraph ${i + 1} with enough vertical content to exceed the viewport height.`,
  ).join("\n\n");

  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-tall")) {
      return new Response(
        JSON.stringify(
          makeShare({
            title: "Tall Design Spec",
            content: tallMarkdown,
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("Not Found", { status: 404 });
  });

  const host = document.createElement("div");
  host.style.height = "600px";
  host.style.overflow = "hidden";

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-tall"
      auth={makeAuth()}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
    { container: host },
  );

  await expect.element(screen.getByText("Tall Design Spec")).toBeVisible();
  const viewport = host.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
  expect(viewport).not.toBeNull();
  expect(viewport!.clientHeight).toBeGreaterThan(0);
  expect(viewport!.clientHeight).toBeLessThanOrEqual(600);
  expect(viewport!.scrollHeight).toBeGreaterThan(viewport!.clientHeight);

  viewport!.scrollTop = 300;
  expect(viewport!.scrollTop).toBeGreaterThan(0);
});

it("keeps artifact and comments panes independently scrollable without clipping on narrow and desktop viewports", async () => {
  const prevViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 667);
  await using _restoreViewport = {
    [Symbol.asyncDispose]: () => page.viewport(prevViewport.width, prevViewport.height),
  };

  const tallMarkdown = Array.from(
    { length: 40 },
    (_, i) => `Paragraph ${i + 1} inside a shared artifact view.`,
  ).join("\n\n");
  const manyComments: ReadonlyArray<RelayPublicShareComment> = Array.from(
    { length: 15 },
    (_, i) => ({
      id: `cloud-scroll-${i + 1}`,
      shareId: "share-scroll",
      seq: i + 1,
      parentCommentId: null,
      origin: "external",
      anchorKind: "document",
      artifactVersion: 2,
      quote: "",
      prefixContext: "",
      suffixContext: "",
      startOffset: 0,
      endOffset: 0,
      authorDisplayName: `Reviewer ${i + 1}`,
      authorEmail: null,
      isOwnComment: false,
      isOwnerAuthor: false,
      body: `Comment body ${i + 1} with enough lines to force the comments rail to scroll.`,
      resolvedAt: null,
      resolvedBy: null,
      hiddenAt: null,
      hiddenBy: null,
      createdAt: `2026-12-08T01:${String(i).padStart(2, "0")}:00.000Z`,
      updatedAt: `2026-12-08T01:${String(i).padStart(2, "0")}:00.000Z`,
    }),
  );

  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-scroll-panes")) {
      return new Response(
        JSON.stringify(
          makeShare({
            shareId: "share-scroll",
            title: "Two-Pane Scroll Spec",
            effectiveRole: "commenter",
            content: tallMarkdown,
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/shares/tok-scroll-panes/comments")) {
      const payload: RelayPublicShareCommentsListResponse = {
        shareId: "share-scroll",
        effectiveRole: "commenter",
        canComment: false,
        isSignedIn: false,
        comments: manyComments,
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  // Match #root with safe-area top padding so the root shell must fit inside host content height.
  const host = document.createElement("div");
  host.style.boxSizing = "border-box";
  host.style.height = "667px";
  host.style.paddingTop = "44px";
  host.style.overflow = "hidden";

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-scroll-panes"
      auth={makeAuth()}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
    { container: host },
  );

  await expect.element(screen.getByText("Two-Pane Scroll Spec")).toBeVisible();
  await expect.element(screen.getByText("Reviewer 1")).toBeVisible();

  const assertBothPanesScroll = () => {
    const viewports = host.querySelectorAll<HTMLElement>('[data-slot="scroll-area-viewport"]');
    expect(viewports.length).toBe(2);
    const hostRect = host.getBoundingClientRect();
    for (const vp of viewports) {
      expect(vp.clientHeight).toBeGreaterThan(100);
      expect(vp.getBoundingClientRect().bottom).toBeLessThanOrEqual(hostRect.bottom + 1);
      expect(vp.scrollHeight).toBeGreaterThan(vp.clientHeight);
      vp.scrollTop = 120;
      expect(vp.scrollTop).toBeGreaterThan(0);
    }
    return [viewports[0]!, viewports[1]!] as const;
  };

  // Narrow/mobile stacked layout (< lg).
  assertBothPanesScroll();

  // Desktop side-by-side layout (lg:flex-row).
  await page.viewport(1280, 600);
  host.style.height = "600px";
  host.style.paddingTop = "0px";
  await vi.waitFor(() => {
    const [artifactViewport, commentsViewport] = assertBothPanesScroll();
    expect(commentsViewport.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      artifactViewport.getBoundingClientRect().right - 1,
    );
  });
});

it("renders full-bleed HTML viewport below compact banner, reveals metadata in details popover, and expands when comments close", async () => {
  const prevViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 720);
  await using _restoreViewport = {
    [Symbol.asyncDispose]: () => page.viewport(prevViewport.width, prevViewport.height),
  };

  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-html-full")) {
      return new Response(
        JSON.stringify(
          makeShare({
            shareId: "share-html-full",
            slug: "wide-dashboard",
            title: "Executive Telemetry Dashboard",
            kind: "html",
            mimeType: "text/html",
            summary: "Full-width interactive benchmark table.",
            ownerDisplayName: "Ben",
            accessMode: "email_list",
            effectiveRole: "owner",
            publishedVersion: 4,
            content: "<html><body><h1>Dashboard</h1></body></html>",
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/shares/tok-html-full/comments")) {
      const payload: RelayPublicShareCommentsListResponse = {
        shareId: "share-html-full",
        effectiveRole: "owner",
        canComment: true,
        isSignedIn: true,
        comments: [],
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  const host = document.createElement("div");
  host.style.width = "1280px";
  host.style.height = "720px";
  host.style.overflow = "hidden";

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-html-full"
      auth={makeAuth({ isSignedIn: true, getToken: async () => "owner-jwt" })}
      relayUrl={RELAY_URL}
      sandboxOrigin={SANDBOX_ORIGIN}
      fetchImpl={fetchImpl}
    />,
    { container: host },
  );

  await expect.element(screen.getByText("Executive Telemetry Dashboard")).toBeVisible();
  await expect.element(screen.getByText("v4", { exact: true })).toBeVisible();

  const banner = host.querySelector<HTMLElement>('header[role="banner"]');
  const iframe = host.querySelector<HTMLIFrameElement>("iframe");
  expect(banner).not.toBeNull();
  expect(iframe).not.toBeNull();
  expect(banner!.contains(iframe!)).toBe(false);
  expect(banner!.getBoundingClientRect().height).toBeLessThanOrEqual(52);

  // Comments rail starts open on the right; iframe fills the remaining split width and full height.
  const openWidth = iframe!.getBoundingClientRect().width;
  expect(openWidth).toBeGreaterThan(800);
  expect(openWidth).toBeLessThan(1000);
  expect(iframe!.getBoundingClientRect().height).toBeGreaterThanOrEqual(
    720 - banner!.getBoundingClientRect().height - 2,
  );

  // Closing comments expands the iframe to 100% of host width.
  await userEvent.click(screen.getByRole("button", { name: "Comments (0)" }));
  await vi.waitFor(() => {
    expect(iframe!.getBoundingClientRect().width).toBeGreaterThanOrEqual(1278);
  });

  // Opening Artifact details popover reveals verbose metadata and badges.
  await userEvent.click(screen.getByRole("button", { name: "Artifact details" }));
  await expect.element(page.getByText("Full-width interactive benchmark table.")).toBeVisible();
  await expect.element(page.getByText("wide-dashboard", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Shared by Ben")).toBeVisible();
  await expect.element(page.getByText("HTML", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Invited only", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Owner", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Version v4")).toBeVisible();
});

it("supports HTML element commenting in opaque sandbox: renders pins, picks components, posts element anchor, focuses threads, tracks missing elements, and omits Studio bridge", async () => {
  const prevViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 720);
  const sandboxHtml = buildSharedArtifactSandboxFrameHtml([window.location.origin]);
  const sandboxBlobUrl = URL.createObjectURL(new Blob([sandboxHtml], { type: "text/html" }));

  const events: Array<string> = [];
  let studioExposure: { readonly hasStudio: boolean; readonly hasData: boolean } | null = null;
  const onMessage = (event: MessageEvent) => {
    const data = event.data as {
      readonly type?: unknown;
      readonly status?: unknown;
      readonly hasStudio?: unknown;
      readonly hasData?: unknown;
    } | null;
    if (data?.type !== "test:shared-el") return;
    if (typeof data.status === "string") events.push(data.status);
    if (typeof data.hasStudio === "boolean" && typeof data.hasData === "boolean") {
      studioExposure = { hasStudio: data.hasStudio, hasData: data.hasData };
    }
  };
  window.addEventListener("message", onMessage);

  await using _cleanup = {
    [Symbol.asyncDispose]: async () => {
      window.removeEventListener("message", onMessage);
      URL.revokeObjectURL(sandboxBlobUrl);
      await page.viewport(prevViewport.width, prevViewport.height);
    },
  };

  const artifactHtml = `<!doctype html>
<html>
  <head>
    <style>
      body { margin: 0; height: 2400px; }
      nav { position: fixed; top: 0; left: 0; display: flex; }
      nav button { width: 80px; height: 24px; padding: 0; border: 0; }
      #existing { position: absolute; top: 50px; left: 40px; width: 160px; height: 40px; }
      #start { position: absolute; top: 140px; left: 40px; width: 160px; height: 40px; }
    </style>
  </head>
  <body>
    <nav><button id="toggle">Toggle</button><button id="scroll">Scroll</button></nav>
    <section id="scene">
      <button id="existing">Existing CTA</button>
      <button id="start">Start standup</button>
    </section>
    <script>
      function report(status, extra) {
        window.parent.postMessage(Object.assign({ type: "test:shared-el", status: status }, extra || {}), "*");
      }
      document.querySelector("#start").addEventListener("click", function () { report("clicked"); });
      document.querySelector("#toggle").addEventListener("click", function () {
        var scene = document.querySelector("#scene");
        scene.hidden = !scene.hidden;
      });
      document.querySelector("#scroll").addEventListener("click", function () { window.scrollTo(0, 1200); });
      function observe() {
        var root = document.querySelector("[data-t3-comment-overlay]") && document.querySelector("[data-t3-comment-overlay]").shadowRoot;
        if (!root) return;
        if (root.firstElementChild && root.firstElementChild.style.display === "block") report("highlight");
        var buttons = Array.from(root.querySelectorAll("button"));
        if (buttons.length > 0) {
          var visible = buttons.filter(function (b) { return !b.hidden; }).map(function (b) { return b.textContent; });
          report(visible.length > 0 ? "pins:" + visible.join(",") : "pins:hidden");
        }
      }
      new MutationObserver(function () {
        var root = document.querySelector("[data-t3-comment-overlay]") && document.querySelector("[data-t3-comment-overlay]").shadowRoot;
        if (root) new MutationObserver(observe).observe(root, { attributes: true, subtree: true, childList: true });
        observe();
      }).observe(document.documentElement, { childList: true });
      window.addEventListener("scroll", function () {
        if (window.scrollY === 0) report("top");
        else if (window.scrollY >= 1200) report("down");
      });
      report("ready", {
        hasStudio: "__T3_ARTIFACT_STUDIO__" in window,
        hasData: "__T3_ARTIFACT_DATA__" in window,
      });
    </script>
  </body>
</html>`;

  const postedPayloads: Array<Record<string, unknown>> = [];
  const comments: Array<RelayPublicShareComment> = [
    {
      id: "cloud-el-1",
      shareId: "share-html-el",
      seq: 1,
      parentCommentId: null,
      origin: "external",
      anchorKind: "element",
      elementSelector: "#existing",
      artifactVersion: 2,
      quote: "button “Existing CTA”",
      prefixContext: "",
      suffixContext: "",
      startOffset: 0,
      endOffset: 0,
      authorDisplayName: "Alice",
      authorEmail: null,
      isOwnComment: false,
      isOwnerAuthor: false,
      body: "Existing element note",
      resolvedAt: null,
      resolvedBy: null,
      hiddenAt: null,
      hiddenBy: null,
      createdAt: "2026-12-13T10:00:00.000Z",
      updatedAt: "2026-12-13T10:00:00.000Z",
    },
  ];

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/shares/tok-html-el") && (!init?.method || init.method === "GET")) {
      return new Response(
        JSON.stringify(
          makeShare({
            shareId: "share-html-el",
            slug: "proto-html",
            title: "Shared HTML Prototype",
            kind: "html",
            mimeType: "text/html",
            effectiveRole: "commenter",
            publishedVersion: 2,
            snapshotSeq: 2,
            content: artifactHtml,
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (
      url.endsWith("/v1/shares/tok-html-el/comments") &&
      (!init?.method || init.method === "GET")
    ) {
      const payload: RelayPublicShareCommentsListResponse = {
        shareId: "share-html-el",
        effectiveRole: "commenter",
        canComment: true,
        isSignedIn: true,
        publishedVersion: 2,
        snapshotSeq: 2,
        comments: [...comments],
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/shares/tok-html-el/comments") && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      postedPayloads.push(body);
      const created: RelayPublicShareComment = {
        id: `cloud-el-${comments.length + 1}`,
        shareId: "share-html-el",
        seq: comments.length + 1,
        parentCommentId: null,
        origin: "external",
        anchorKind: body.anchorKind as "element" | "document" | "text_range",
        ...(typeof body.elementSelector === "string"
          ? { elementSelector: body.elementSelector }
          : {}),
        artifactVersion: 2,
        quote: String(body.quote ?? ""),
        prefixContext: String(body.prefixContext ?? ""),
        suffixContext: String(body.suffixContext ?? ""),
        startOffset: Number(body.startOffset ?? 0),
        endOffset: Number(body.endOffset ?? 0),
        authorDisplayName: "Dana",
        authorEmail: null,
        isOwnComment: true,
        isOwnerAuthor: false,
        body: String(body.body ?? ""),
        resolvedAt: null,
        resolvedBy: null,
        hiddenAt: null,
        hiddenBy: null,
        createdAt: "2026-12-13T10:05:00.000Z",
        updatedAt: "2026-12-13T10:05:00.000Z",
      };
      comments.push(created);
      return new Response(JSON.stringify(created), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-html-el"
      auth={makeAuth({
        isSignedIn: true,
        sessionKey: "user_dana:sess_1",
        getToken: async () => "dana-jwt",
      })}
      relayUrl={RELAY_URL}
      sandboxFrameUrl={sandboxBlobUrl}
      fetchImpl={fetchImpl}
    />,
  );

  const waitEvent = (status: string) => vi.waitFor(() => expect(events).toContain(status));
  await waitEvent("ready");
  // Security invariant: Studio live-data / intent bridge is NEVER exposed in shared HTML artifacts.
  expect(studioExposure).toEqual({ hasStudio: false, hasData: false });

  // Existing element comment renders numbered pin 1 inside the opaque sandbox.
  await waitEvent("pins:1");
  const frame = screen.container.querySelector("iframe")!;
  const clickFrame = (x: number, y: number) => userEvent.click(frame, { position: { x, y } });

  // Clicking pin 1 inside the HTML focuses the thread card in ArtifactCommentRail.
  await clickFrame(200, 50);
  const existingThreadCard = screen.getByRole("button", { name: /1 Element comment/ });
  await expect.element(existingThreadCard).toHaveFocus();

  // Normal interact mode clicks reach the HTML artifact.
  await clickFrame(120, 160);
  await waitEvent("clicked");

  // Enter comment mode, click #start, verify Escape cancels cleanly without triggering #start click.
  const toggleButton = screen.getByRole("button", { name: "Comment on element" });
  await userEvent.click(toggleButton);
  await expect.element(screen.getByRole("button", { name: "Exit comment mode" })).toBeVisible();
  await clickFrame(120, 160);
  const composer = screen.getByLabelText("Inline comment text");
  await expect.element(composer).toBeVisible();
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(composer).not.toBeInTheDocument();
  await expect.element(toggleButton).toBeVisible();

  // Re-enter comment mode, pick #start, submit an element-anchored comment.
  await userEvent.click(toggleButton);
  await clickFrame(120, 160);
  await userEvent.type(composer, "Tighten button padding");
  await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));

  await vi.waitFor(() => expect(postedPayloads).toHaveLength(1));
  expect(postedPayloads[0]).toEqual({
    anchorKind: "element",
    elementSelector: "#start",
    artifactVersion: 2,
    quote: "button “Start standup”",
    prefixContext: "",
    suffixContext: "",
    startOffset: 0,
    endOffset: 0,
    body: "Tighten button padding",
  });
  await expect.element(toggleButton).toBeVisible();
  await waitEvent("pins:1,2");
  expect(events.filter((e) => e === "clicked")).toHaveLength(1);

  // Scroll the iframe down, then click the thread card in the rail to scroll back and highlight.
  await clickFrame(120, 12);
  await waitEvent("down");
  events.length = 0;
  await userEvent.click(existingThreadCard);
  await waitEvent("top");
  await waitEvent("highlight");

  // Hiding the anchored section surfaces "Not in current view"; showing it clears the notice.
  await clickFrame(40, 12);
  await waitEvent("pins:hidden");
  const missingNotice = screen.getByText("Not in current view").first();
  await expect.element(missingNotice).toBeVisible();
  events.length = 0;
  await clickFrame(40, 12);
  await waitEvent("pins:1,2");
  await expect.element(screen.getByText("Not in current view")).not.toBeInTheDocument();
});

it("renders numbered pins and click-to-focus for read-only HTML viewers without comment mode, and prompts sign-in for signed-out commenters", async () => {
  const prevViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 720);
  const sandboxHtml = buildSharedArtifactSandboxFrameHtml([window.location.origin]);
  const sandboxBlobUrl = URL.createObjectURL(new Blob([sandboxHtml], { type: "text/html" }));

  const events: Array<string> = [];
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { readonly type?: unknown; readonly status?: unknown } | null;
    if (data?.type === "test:shared-el-ro" && typeof data.status === "string") {
      events.push(data.status);
    }
  };
  window.addEventListener("message", onMessage);

  await using _cleanup = {
    [Symbol.asyncDispose]: async () => {
      window.removeEventListener("message", onMessage);
      URL.revokeObjectURL(sandboxBlobUrl);
      await page.viewport(prevViewport.width, prevViewport.height);
    },
  };

  const artifactHtml = `<!doctype html>
<html>
  <head>
    <style>
      body { margin: 0; height: 2000px; }
      #cta { position: absolute; top: 50px; left: 40px; width: 160px; height: 40px; }
    </style>
  </head>
  <body>
    <button id="cta">Launch</button>
    <script>
      function report(status) { window.parent.postMessage({ type: "test:shared-el-ro", status: status }, "*"); }
      function observe() {
        var root = document.querySelector("[data-t3-comment-overlay]") && document.querySelector("[data-t3-comment-overlay]").shadowRoot;
        if (!root) return;
        if (root.firstElementChild && root.firstElementChild.style.display === "block") report("highlight");
        var pin = root.querySelector("button");
        if (pin && !pin.hidden) report("pin-" + pin.textContent);
      }
      new MutationObserver(function () {
        var root = document.querySelector("[data-t3-comment-overlay]") && document.querySelector("[data-t3-comment-overlay]").shadowRoot;
        if (root) new MutationObserver(observe).observe(root, { attributes: true, subtree: true, childList: true });
        observe();
      }).observe(document.documentElement, { childList: true });
      report("ready");
    </script>
  </body>
</html>`;

  const existingComment: RelayPublicShareComment = {
    id: "cloud-ro-el-1",
    shareId: "share-html-ro",
    seq: 1,
    parentCommentId: null,
    origin: "external",
    anchorKind: "element",
    elementSelector: "#cta",
    artifactVersion: 1,
    quote: "button “Launch”",
    prefixContext: "",
    suffixContext: "",
    startOffset: 0,
    endOffset: 0,
    authorDisplayName: "Ben",
    authorEmail: null,
    isOwnComment: false,
    isOwnerAuthor: true,
    body: "Verify launch copy",
    resolvedAt: null,
    resolvedBy: null,
    hiddenAt: null,
    hiddenBy: null,
    createdAt: "2026-12-13T10:00:00.000Z",
    updatedAt: "2026-12-13T10:00:00.000Z",
  };

  // Case 1: Read-only viewer sees pins and can click pin -> open & focus thread, with no Comment on element button.
  {
    const fetchReadOnly = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/shares/tok-html-ro")) {
        return new Response(
          JSON.stringify(
            makeShare({
              shareId: "share-html-ro",
              title: "Read-only HTML Share",
              kind: "html",
              mimeType: "text/html",
              effectiveRole: "viewer",
              publishedVersion: 1,
              snapshotSeq: 1,
              content: artifactHtml,
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/shares/tok-html-ro/comments")) {
        const payload: RelayPublicShareCommentsListResponse = {
          shareId: "share-html-ro",
          effectiveRole: "viewer",
          canComment: false,
          isSignedIn: false,
          comments: [existingComment],
        };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-html-ro"
        auth={makeAuth()}
        relayUrl={RELAY_URL}
        sandboxFrameUrl={sandboxBlobUrl}
        fetchImpl={fetchReadOnly}
      />,
    );

    await vi.waitFor(() => expect(events).toContain("pin-1"));
    await expect
      .element(screen.getByRole("button", { name: "Comment on element" }))
      .not.toBeInTheDocument();

    // Close the comments rail, then click pin 1 in the iframe -> rail reopens and focuses the thread!
    await userEvent.click(screen.getByRole("button", { name: "Comments (1)" }));
    await expect.element(screen.getByText("Verify launch copy")).not.toBeVisible();
    const frame = screen.container.querySelector("iframe")!;
    await userEvent.click(frame, { position: { x: 200, y: 50 } });
    const card = screen.getByRole("button", { name: /1 Element comment/ });
    await expect.element(card).toBeVisible();
    await expect.element(card).toHaveFocus();
  }

  // Case 2: Signed-out viewer on commenter-enabled HTML share gets Comment on element -> prompts sign-in.
  {
    const signIn = vi.fn();
    const fetchSignedOutCommenter = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/shares/tok-html-anon")) {
        return new Response(
          JSON.stringify(
            makeShare({
              shareId: "share-html-anon",
              title: "Public Commenter HTML Share",
              kind: "html",
              mimeType: "text/html",
              effectiveRole: "commenter",
              publishedVersion: 1,
              snapshotSeq: 1,
              content: artifactHtml,
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/shares/tok-html-anon/comments")) {
        const payload: RelayPublicShareCommentsListResponse = {
          shareId: "share-html-anon",
          effectiveRole: "commenter",
          canComment: false,
          isSignedIn: false,
          comments: [],
        };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-html-anon"
        auth={makeAuth({ signIn })}
        relayUrl={RELAY_URL}
        sandboxFrameUrl={sandboxBlobUrl}
        fetchImpl={fetchSignedOutCommenter}
      />,
    );

    const commentBtn = screen.getByRole("button", { name: "Comment on element" });
    await expect.element(commentBtn).toBeVisible();
    await userEvent.click(commentBtn);
    expect(signIn).toHaveBeenCalledOnce();
  }
});

it("preserves root <html> attributes, draft text across rail collapse, newer drafts during slow POST, clears stale anchors on snapshot refresh, and wraps mobile toolbar at 320px", async () => {
  const prevViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(320, 720);
  const sandboxBlobUrl = URL.createObjectURL(
    new Blob([buildSharedArtifactSandboxFrameHtml([window.location.origin])], {
      type: "text/html",
    }),
  );
  const rootAttrs: Array<{ dir: string; lang: string; cls: string }> = [];
  const onMsg = (event: MessageEvent) => {
    if (event.data?.type === "test:root-attrs") {
      rootAttrs.push({
        dir: String(event.data.dir ?? ""),
        lang: String(event.data.lang ?? ""),
        cls: String(event.data.cls ?? ""),
      });
    }
  };
  window.addEventListener("message", onMsg);

  let version = 1;
  let snapshotSeq = 1;
  const firstPost = Promise.withResolvers<Response>();
  const postedBodies: Array<Record<string, unknown>> = [];
  const storedComments: Array<RelayPublicShareComment> = [];
  const makeHtmlDoc = (label: string) =>
    `<!DOCTYPE html><html dir="rtl" lang="ar" class="dark"><head><style>html,body{margin:0;padding:0}#cta{position:fixed;left:16px;top:16px;width:120px;height:40px}</style></head><body><button id="cta">${label}</button><script>window.parent.postMessage({type:"test:root-attrs",dir:document.documentElement.dir,lang:document.documentElement.lang,cls:document.documentElement.className},"*");</script></body></html>`;

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && url.endsWith("/v1/shares/tok-html-r1")) {
      return new Response(
        JSON.stringify(
          makeShare({
            shareId: "share-html-r1",
            title: "RTL HTML Share",
            kind: "html",
            mimeType: "text/html",
            effectiveRole: "commenter",
            publishedVersion: version,
            snapshotSeq,
            content: makeHtmlDoc(version === 1 ? "Save" : "Discard"),
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (method === "GET" && url.endsWith("/v1/shares/tok-html-r1/comments")) {
      return new Response(
        JSON.stringify({
          shareId: "share-html-r1",
          effectiveRole: "commenter",
          canComment: true,
          isSignedIn: true,
          comments: storedComments,
        } satisfies RelayPublicShareCommentsListResponse),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (method === "POST" && url.endsWith("/v1/shares/tok-html-r1/comments")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      postedBodies.push(payload);
      if (postedBodies.length === 1) {
        return firstPost.promise;
      }
      return new Response(
        JSON.stringify({
          reason: "version_mismatch",
          publishedVersion: 2,
          message: "Artifact updated",
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("Not Found", { status: 404 });
  });

  try {
    await using screen = await render(
      <SharedArtifactPageContent
        shareToken="tok-html-r1"
        auth={makeAuth({ isSignedIn: true })}
        relayUrl={RELAY_URL}
        sandboxFrameUrl={sandboxBlobUrl}
        fetchImpl={fetchImpl}
      />,
    );

    // 1. Preserves root <html> attributes (dir, lang, class) inside sandboxed HTML.
    await vi.waitFor(() => expect(rootAttrs.length).toBeGreaterThanOrEqual(1));
    expect(rootAttrs[0]).toEqual({ dir: "rtl", lang: "ar", cls: "dark" });

    // 2. At 320px viewport, Report abuse wraps cleanly inside the viewport.
    const reportBtn = screen.getByRole("button", { name: "Report abuse" });
    await expect.element(reportBtn).toBeVisible();
    const reportRect = reportBtn.element().getBoundingClientRect();
    expect(reportRect.right).toBeLessThanOrEqual(320);

    // 3. Pick #cta, type draft text, collapse & reopen Comments -> draft text is preserved.
    await userEvent.click(screen.getByRole("button", { name: "Comment on element" }));
    const frame = screen.container.querySelector("iframe")!;
    await userEvent.click(frame, { position: { x: 60, y: 36 } });
    const textarea = screen.getByPlaceholder("Write a comment on this selection...");
    await expect.element(textarea).toBeVisible();
    await userEvent.type(textarea, "Draft survives collapse");
    await userEvent.click(screen.getByRole("button", { name: "Comments (0)" }));
    await expect.element(textarea).not.toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Comments (0)" }));
    await expect.element(textarea).toBeVisible();
    expect((textarea.element() as HTMLTextAreaElement).value).toBe("Draft survives collapse");

    // 4. Slow POST completion does NOT clear a newer draft started after exiting comment mode.
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    await vi.waitFor(() => expect(postedBodies).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "Exit comment mode" }));
    await userEvent.click(screen.getByRole("button", { name: "Comment on element" }));
    await userEvent.click(frame, { position: { x: 60, y: 36 } });
    const secondTextarea = screen.getByPlaceholder("Write a comment on this selection...");
    await userEvent.type(secondTextarea, "Newer draft");
    const createdComment: RelayPublicShareComment = {
      id: "c-late",
      shareId: "share-html-r1",
      parentCommentId: null,
      seq: 1,
      origin: "external",
      artifactVersion: 1,
      anchorKind: "element",
      elementSelector: "#cta",
      quote: "Save",
      prefixContext: "",
      suffixContext: "",
      startOffset: 0,
      endOffset: 0,
      body: "Draft survives collapse",
      authorDisplayName: "Ben",
      authorEmail: "ben@example.com",
      isOwnerAuthor: true,
      isOwnComment: true,
      resolvedAt: null,
      resolvedBy: null,
      hiddenAt: null,
      hiddenBy: null,
      createdAt: "2026-12-13T16:10:00.000Z",
      updatedAt: "2026-12-13T16:10:00.000Z",
    };
    storedComments.push(createdComment);
    firstPost.resolve(
      new Response(JSON.stringify(createdComment), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Comments (1)" }).query()).not.toBeNull(),
    );
    expect((secondTextarea.element() as HTMLTextAreaElement).value).toBe("Newer draft");

    // 5. Snapshot refresh (v1 -> v2) invalidates stale v1 element draft cleanly.
    version = 2;
    snapshotSeq = 2;
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    await vi.waitFor(() => expect(postedBodies).toHaveLength(2));
    await expect
      .element(screen.getByPlaceholder("Write a comment on this selection..."))
      .not.toBeInTheDocument();
  } finally {
    window.removeEventListener("message", onMsg);
    URL.revokeObjectURL(sandboxBlobUrl);
    await page.viewport(prevViewport.width, prevViewport.height);
  }
});

it("preserves unsent Markdown inline comment drafts across a version_mismatch snapshot refresh", async () => {
  let version = 1;
  let snapshotSeq = 1;
  let postAttempts = 0;

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && url.endsWith("/v1/shares/tok-md-refresh")) {
      return new Response(
        JSON.stringify(
          makeShare({
            shareId: "share-md-refresh",
            title: "Markdown Refresh Share",
            kind: "markdown",
            mimeType: "text/markdown",
            effectiveRole: "commenter",
            publishedVersion: version,
            snapshotSeq,
            content:
              version === 1
                ? "# Spec\n\nAlpha rollout target stays steady.\n"
                : "# Spec\n\nAlpha rollout target stays steady with v2 notes.\n",
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (method === "GET" && url.endsWith("/v1/shares/tok-md-refresh/comments")) {
      return new Response(
        JSON.stringify({
          shareId: "share-md-refresh",
          effectiveRole: "commenter",
          canComment: true,
          isSignedIn: true,
          comments: [],
        } satisfies RelayPublicShareCommentsListResponse),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (method === "POST" && url.endsWith("/v1/shares/tok-md-refresh/comments")) {
      postAttempts += 1;
      version = 2;
      snapshotSeq = 2;
      return new Response(
        JSON.stringify({
          reason: "version_mismatch",
          publishedVersion: 2,
          message: "Artifact updated",
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("Not Found", { status: 404 });
  });

  await using screen = await render(
    <SharedArtifactPageContent
      shareToken="tok-md-refresh"
      auth={makeAuth({ isSignedIn: true })}
      relayUrl={RELAY_URL}
      fetchImpl={fetchImpl}
    />,
  );

  await expect.element(screen.getByText(/Alpha rollout target/)).toBeVisible();
  const paragraph = screen.getByText(/Alpha rollout target/).element();
  const textNode = paragraph.firstChild!;
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, 13);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  paragraph.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

  await userEvent.click(screen.getByRole("button", { name: "Add inline comment on selection" }));
  const textarea = screen.getByPlaceholder("Write a comment on this selection...");
  await expect.element(textarea).toBeVisible();
  await userEvent.type(textarea, "Keep my Markdown draft text");

  await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
  await vi.waitFor(() => expect(postAttempts).toBe(1));
  await expect.element(screen.getByText(/updated to v2/i)).toBeVisible();
  await expect.element(textarea).toBeVisible();
  expect((textarea.element() as HTMLTextAreaElement).value).toBe("Keep my Markdown draft text");
});
