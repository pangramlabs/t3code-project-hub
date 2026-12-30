import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  type ProjectArtifactMeta,
  type ProjectBoardTask,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { describe, expect, it } from "vite-plus/test";

import {
  ARTIFACT_STUDIO_CSP,
  ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE,
  ARTIFACT_STUDIO_HOST_CSP,
  ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
  ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE,
  ArtifactStudioJsonCache,
  MAX_STUDIO_BOARD_BYTES,
  MAX_STUDIO_JSON_SOURCES,
  artifactStudioJsonCacheKey,
  buildArtifactStudioHostSrcDoc,
  buildArtifactStudioPayload,
  buildArtifactStudioSrcDoc,
  createArtifactStudioBridgeToken,
  createStudioRefreshGate,
  escapeJsonForInlineScript,
  isTrustedStudioMessageEvent,
  parseArtifactStudioHandshake,
  parseArtifactStudioIntent,
  parseArtifactStudioSever,
  parseBoundedStudioJsonContent,
  parseDeclaredStudioJsonSources,
  resolveAllowedProjectThreadRef,
  selectStudioJsonArtifacts,
} from "./artifactStudioBridge";
import { ARTIFACT_STUDIO_TEMPLATES } from "./artifactStudioTemplates";

const ENV_ID = EnvironmentId.make("env-studio-unit");
const ENV_PEER_ID = EnvironmentId.make("env-studio-peer");
const PROJECT_ID = ProjectId.make("proj-studio-unit");
const OTHER_PROJECT_ID = ProjectId.make("proj-studio-other");
const NOW = "2026-11-28T20:00:00.000Z";

function makeArtifact(overrides: Partial<ProjectArtifactMeta> = {}): ProjectArtifactMeta {
  return {
    id: overrides.id ?? "art-1",
    projectId: PROJECT_ID,
    slug: overrides.slug ?? "metrics-json",
    title: overrides.title ?? "Metrics JSON",
    kind: overrides.kind ?? "json",
    mimeType: overrides.mimeType ?? "application/json",
    summary: overrides.summary ?? "",
    tags: overrides.tags ?? [],
    pinned: overrides.pinned ?? false,
    currentVersion: overrides.currentVersion ?? 1,
    sourceThreadId: overrides.sourceThreadId ?? null,
    sourceRunId: overrides.sourceRunId ?? null,
    sourcePath: overrides.sourcePath ?? null,
    createdAt: NOW,
    updatedAt: overrides.updatedAt ?? NOW,
    archivedAt: overrides.archivedAt ?? null,
  };
}

function makeTask(overrides: Partial<ProjectBoardTask> = {}): ProjectBoardTask {
  return {
    id: overrides.id ?? "task-1",
    projectId: PROJECT_ID,
    channelId: "chan-general",
    seq: overrides.seq ?? 1,
    title: overrides.title ?? "Ship dashboard",
    description: overrides.description ?? "Implement live data bridge",
    status: overrides.status ?? "ready",
    priority: overrides.priority ?? 80,
    labels: overrides.labels ?? ["area=web"],
    dependsOn: overrides.dependsOn ?? [],
    claimedByThreadId: overrides.claimedByThreadId ?? null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    reviewRound: 0,
    reviewBonusRounds: 0,
    createdByThreadId: overrides.createdByThreadId ?? null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
  };
}

function makeSnapshot(overrides: Partial<ProjectHubSnapshot> = {}): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship Artifact Studio",
      coordinatorThreadId: ThreadId.make("thread-coordinator"),
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      allowCrossProjectMessages: true,
      maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      inboxCoalesceMs: 1_000,
      createdAt: NOW,
      updatedAt: NOW,
    },
    channels: [],
    tasks: overrides.tasks ?? [makeTask()],
    recentPosts: overrides.recentPosts ?? [],
    memoryFiles: [],
    artifacts: overrides.artifacts ?? [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    revision: overrides.revision ?? 1,
  };
}

describe("artifactStudioBridge", () => {
  it("emits hardened CSP and bootstrap strictly at byte 0 before any untrusted artifact bytes", () => {
    const expectedPrefix = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}"><meta name="referrer" content="no-referrer">`;
    const adversarialInputs = [
      "<!doctype html><html><!-- <head>fake</head> --><head><title>Test</title><script>console.log(1)</script></head><body>Hi</body></html>",
      '<base href="https://evil.test"><meta http-equiv="refresh" content="0;url=https://evil.test"><head><title>Evil</title></head><body>Hi</body>',
      '<!doctype html><html lang="en"><!-- trick --><meta http-equiv="refresh" content="0;url=https://evil.test"><head title="unclosed><script>evil()</script><body>Hi</body>',
      '<meta name="referrer" content="unsafe-url"><base href="https://evil.test"><div>Fragment</div>',
    ];

    for (const html of adversarialInputs) {
      const srcDoc = buildArtifactStudioSrcDoc({ html });
      expect(srcDoc.startsWith(expectedPrefix)).toBe(true);

      const cspIndex = srcDoc.indexOf(
        `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_CSP}">`,
      );
      const bootstrapIndex = srcDoc.indexOf("window.__T3_ARTIFACT_DATA__=");
      expect(cspIndex).toBeGreaterThan(0);
      expect(cspIndex).toBeLessThan(bootstrapIndex);

      for (const marker of [
        '<base href="https://evil.test">',
        '<meta http-equiv="refresh"',
        "<!-- <head>fake</head> -->",
        "<title>Test</title>",
      ]) {
        const markerIndex = srcDoc.indexOf(marker);
        if (markerIndex !== -1) {
          expect(cspIndex).toBeLessThan(markerIndex);
          expect(bootstrapIndex).toBeLessThan(markerIndex);
        }
      }
    }

    expect(ARTIFACT_STUDIO_CSP).toContain("default-src 'none'");
    expect(ARTIFACT_STUDIO_CSP).toContain("base-uri 'none'");
    expect(ARTIFACT_STUDIO_CSP).toContain("form-action 'none'");
    expect(ARTIFACT_STUDIO_CSP).toContain("connect-src 'none'");
    expect(ARTIFACT_STUDIO_CSP).toContain("object-src 'none'");
    expect(ARTIFACT_STUDIO_CSP).toContain("frame-src 'none'");
    expect(ARTIFACT_STUDIO_CSP).toContain("media-src data: blob:");
    expect(ARTIFACT_STUDIO_CSP).not.toMatch(/\bmedia-src[^;]*(https?:|\*)/i);
    expect(ARTIFACT_STUDIO_CSP).toContain("webrtc 'block'");
  });

  it("escapes closing script tags, HTML comments, and U+2028/U+2029 line terminators", () => {
    const hostile = {
      title: "</script><script>alert(1)</script><!--",
      text: "line1\u2028line2\u2029&<>",
    };

    const escaped = escapeJsonForInlineScript(hostile);
    expect(escaped).not.toContain("</script>");
    expect(escaped).not.toContain("<");
    expect(escaped).not.toContain(">");
    expect(escaped).not.toContain("&");
    expect(escaped).not.toContain("\u2028");
    expect(escaped).not.toContain("\u2029");
    expect(JSON.parse(escaped)).toEqual(hostile);

    const srcDoc = buildArtifactStudioSrcDoc({
      html: "<!doctype html><html><head></head><body>ok</body></html>",
      bridgeToken: "tok-</script><script>alert(1)</script>",
    });

    // Only the bootstrap script closing tag should exist.
    expect(srcDoc.match(/<\/script>/gi)?.length).toBe(1);
    expect(srcDoc).toContain("\\u003c/script\\u003e");
  });

  it("parses declared JSON sources from HTML comments and meta tags and bounds them", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <!-- t3-studio-sources: ml-experiments-data, invalid slug!, release-data -->
          <meta content="release-data, extra-1, extra-2" name="t3-studio-sources">
        </head>
        <body></body>
      </html>
    `;
    expect(parseDeclaredStudioJsonSources(html)).toEqual([
      "ml-experiments-data",
      "release-data",
      "extra-1",
      "extra-2",
    ]);

    const manySlugs = Array.from({ length: MAX_STUDIO_JSON_SOURCES + 5 }, (_, i) => `ds-${i}`).join(
      ", ",
    );
    expect(parseDeclaredStudioJsonSources(`<!-- t3-studio-sources: ${manySlugs} -->`).length).toBe(
      MAX_STUDIO_JSON_SOURCES,
    );
  });

  it("selects declared JSON artifacts cleanly and auto-binds pinned/recent JSON when undeclared", () => {
    const artifacts = [
      makeArtifact({
        id: "j1",
        slug: "recent-unpinned",
        pinned: false,
        updatedAt: "2026-11-28T22:00:00.000Z",
      }),
      makeArtifact({
        id: "j2",
        slug: "pinned-older",
        pinned: true,
        updatedAt: "2026-11-28T10:00:00.000Z",
      }),
      makeArtifact({
        id: "j3",
        slug: "archived-json",
        archivedAt: NOW,
      }),
      makeArtifact({
        id: "m1",
        slug: "readme",
        kind: "markdown",
      }),
    ];

    const autoBound = selectStudioJsonArtifacts(artifacts, []);
    expect(autoBound.selected.map((a) => a.slug)).toEqual(["pinned-older", "recent-unpinned"]);
    expect(autoBound.missing).toEqual([]);

    const declared = selectStudioJsonArtifacts(artifacts, ["recent-unpinned", "missing-slug"]);
    expect(declared.selected.map((a) => a.slug)).toEqual(["recent-unpinned"]);
    expect(declared.missing).toEqual(["missing-slug"]);
  });

  it("validates postMessage intents and handshakes with required bridgeToken and verifies opaque iframe origin + source", () => {
    const fakeWindow = {} as Window;
    const fakeIframe = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement;
    const token = createArtifactStudioBridgeToken();
    expect(token.length).toBeGreaterThanOrEqual(32);

    expect(isTrustedStudioMessageEvent({ source: fakeWindow, origin: "null" }, fakeIframe)).toBe(
      true,
    );
    expect(
      isTrustedStudioMessageEvent(
        { source: fakeWindow, origin: "http://localhost:5173" },
        fakeIframe,
      ),
    ).toBe(false);
    expect(isTrustedStudioMessageEvent({ source: {} as Window, origin: "null" }, fakeIframe)).toBe(
      false,
    );
    expect(isTrustedStudioMessageEvent({ source: fakeWindow, origin: "null" }, null)).toBe(false);

    expect(
      parseArtifactStudioHandshake({
        type: ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE,
        bridgeToken: token,
      }),
    ).toEqual({
      type: ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE,
      bridgeToken: token,
    });
    expect(
      parseArtifactStudioHandshake({
        type: ARTIFACT_STUDIO_HANDSHAKE_MESSAGE_TYPE,
      }),
    ).toBeNull();

    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        bridgeToken: token,
        action: "open_thread",
        payload: { threadId: "thread-123" },
      }),
    ).toEqual({
      type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
      bridgeToken: token,
      action: "open_thread",
      payload: { threadId: ThreadId.make("thread-123") },
    });

    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        bridgeToken: token,
        action: "create_task",
        requestId: "req-1",
        payload: {
          title: "Verify GPU metrics",
          description: "Check baseline delta",
          labels: ["ml", "eval"],
          priority: 90,
        },
      }),
    ).toEqual({
      type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
      bridgeToken: token,
      action: "create_task",
      requestId: "req-1",
      payload: {
        title: "Verify GPU metrics",
        description: "Check baseline delta",
        labels: ["ml", "eval"],
        priority: 90,
      },
    });

    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        bridgeToken: token,
        action: "trigger_refresh",
        payload: { slugs: ["ml-experiments-data"] },
      }),
    ).toEqual({
      type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
      bridgeToken: token,
      action: "trigger_refresh",
      payload: { slugs: ["ml-experiments-data"] },
    });

    // Reject missing or empty bridgeToken
    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        action: "open_thread",
        payload: { threadId: "thread-123" },
      }),
    ).toBeNull();
    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        bridgeToken: "   ",
        action: "open_thread",
        payload: { threadId: "thread-123" },
      }),
    ).toBeNull();

    // Reject invalid payloads
    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        bridgeToken: token,
        action: "create_task",
        payload: { title: "   " },
      }),
    ).toBeNull();
    expect(
      parseArtifactStudioIntent({
        type: ARTIFACT_STUDIO_INTENT_MESSAGE_TYPE,
        bridgeToken: token,
        action: "delete_everything",
        payload: {},
      }),
    ).toBeNull();
    expect(
      parseArtifactStudioIntent({
        type: "other-message",
        bridgeToken: token,
        action: "open_thread",
        payload: { threadId: "t1" },
      }),
    ).toBeNull();
  });

  it("scopes JSON artifact cache by environmentId and enforces LRU + size bounds", () => {
    const cache = new ArtifactStudioJsonCache(3);
    const kEnvA1 = artifactStudioJsonCacheKey(ENV_ID, PROJECT_ID, "a1", 1);
    const kEnvB1 = artifactStudioJsonCacheKey(ENV_PEER_ID, PROJECT_ID, "a1", 1);
    const kEnvA2 = artifactStudioJsonCacheKey(ENV_ID, PROJECT_ID, "a2", 1);
    const kEnvA1v2 = artifactStudioJsonCacheKey(ENV_ID, PROJECT_ID, "a1", 2);

    expect(kEnvA1).not.toBe(kEnvB1);

    const parsedA = parseBoundedStudioJsonContent(JSON.stringify({ env: "A" }));
    const parsedB = parseBoundedStudioJsonContent(JSON.stringify({ env: "B" }));
    expect(parsedA.parseError).toBeNull();
    expect(parsedA.truncated).toBe(false);

    cache.set(kEnvA1, parsedA);
    cache.set(kEnvB1, parsedB);
    cache.set(kEnvA2, parsedA);
    // Touch kEnvA1 and kEnvB1 so kEnvA2 is oldest and gets evicted when kEnvA1v2 is inserted.
    expect(cache.get(kEnvA1)?.data).toEqual({ env: "A" });
    expect(cache.get(kEnvB1)?.data).toEqual({ env: "B" });
    cache.set(kEnvA1v2, parsedA);
    expect(cache.get(kEnvA2)).toBeUndefined();
    expect(cache.get(kEnvA1)?.data).toEqual({ env: "A" });
    expect(cache.get(kEnvB1)?.data).toEqual({ env: "B" });

    // Building payloads for each environment with matching projectId/artifactId/version stays isolated.
    const meta = makeArtifact({ id: "a1", slug: "metrics", currentVersion: 1 });
    const snapshot = makeSnapshot({ artifacts: [meta] });
    const entries = new Map([
      [kEnvA1, parsedA],
      [kEnvB1, parsedB],
    ]);
    const payloadA = buildArtifactStudioPayload({
      environmentId: ENV_ID,
      snapshot,
      artifact: { id: "dash", slug: "dash", title: "Dash", version: 1 },
      declaredSlugs: ["metrics"],
      selectedJsonArtifacts: [meta],
      missingSlugs: [],
      jsonEntriesByKey: entries,
      nowIso: NOW,
    });
    const payloadB = buildArtifactStudioPayload({
      environmentId: ENV_PEER_ID,
      snapshot,
      artifact: { id: "dash", slug: "dash", title: "Dash", version: 1 },
      declaredSlugs: ["metrics"],
      selectedJsonArtifacts: [meta],
      missingSlugs: [],
      jsonEntriesByKey: entries,
      nowIso: NOW,
    });
    expect(payloadA.datasets["metrics"]).toEqual({ env: "A" });
    expect(payloadB.datasets["metrics"]).toEqual({ env: "B" });

    // Invalidating env A must NOT evict env B's matching (projectId, artifactId) entry.
    cache.invalidateArtifact(ENV_ID, PROJECT_ID, "a1");
    expect(cache.get(kEnvA1)).toBeUndefined();
    expect(cache.get(kEnvA1v2)).toBeUndefined();
    expect(cache.get(kEnvB1)?.data).toEqual({ env: "B" });

    const oversized = parseBoundedStudioJsonContent(JSON.stringify({ x: "a".repeat(200) }), 64);
    expect(oversized.truncated).toBe(true);
    expect(oversized.data).toBeNull();

    const invalid = parseBoundedStudioJsonContent("{not-json");
    expect(invalid.parseError).not.toBeNull();
    expect(invalid.data).toBeNull();
  });

  it("validates open_thread strictly against active environment project thread records and rejects text-scraped Board/post/artifact thread IDs", () => {
    const activeWorkerThread = ThreadId.make("thread-active-worker");
    const coordinatorThread = ThreadId.make("thread-coordinator");
    const staleTaskThread = ThreadId.make("thread-stale-task-only");
    const peerPostThread = ThreadId.make("thread-peer-post-only");
    const artifactSourceThread = ThreadId.make("thread-artifact-only");
    const deletedThread = ThreadId.make("thread-deleted");
    const peerEnvThread = ThreadId.make("thread-other-env");
    const otherProjectThread = ThreadId.make("thread-other-proj");

    const snapshot = makeSnapshot({
      tasks: [
        makeTask({
          claimedByThreadId: staleTaskThread,
          createdByThreadId: staleTaskThread,
        }),
      ],
      artifacts: [makeArtifact({ id: "a-src", sourceThreadId: artifactSourceThread })],
      recentPosts: [
        {
          id: "post-1",
          projectId: PROJECT_ID,
          channelId: "chan-general",
          taskId: null,
          authorKind: "worker",
          authorThreadId: peerPostThread,
          authorLabel: "Peer Worker",
          kind: "note",
          body: "Cross-env message",
          artifactIds: [],
          mentions: [],
          createdAt: NOW,
        },
      ],
    });

    const projectThreads = [
      { id: activeWorkerThread, environmentId: ENV_ID, projectId: PROJECT_ID, deletedAt: null },
      { id: deletedThread, environmentId: ENV_ID, projectId: PROJECT_ID, deletedAt: NOW },
      { id: peerEnvThread, environmentId: ENV_PEER_ID, projectId: PROJECT_ID, deletedAt: null },
      {
        id: otherProjectThread,
        environmentId: ENV_ID,
        projectId: OTHER_PROJECT_ID,
        deletedAt: null,
      },
    ];
    const scope = { environmentId: ENV_ID, projectId: PROJECT_ID };

    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        projectThreads,
        { threadId: activeWorkerThread },
        scope,
      ),
    ).toEqual({ environmentId: ENV_ID, threadId: activeWorkerThread });
    // Coordinator thread is NOT allowed unless present in the active environment's project thread records.
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        projectThreads,
        { threadId: coordinatorThread },
        scope,
      ),
    ).toBeNull();
    // Board task/post/artifact referenced thread IDs are rejected when absent from actual project threads.
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        projectThreads,
        { threadId: staleTaskThread },
        scope,
      ),
    ).toBeNull();
    expect(
      resolveAllowedProjectThreadRef(snapshot, projectThreads, { threadId: peerPostThread }, scope),
    ).toBeNull();
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        projectThreads,
        { threadId: artifactSourceThread },
        scope,
      ),
    ).toBeNull();
    // Deleted, peer-environment, and other-project threads are rejected.
    expect(
      resolveAllowedProjectThreadRef(snapshot, projectThreads, { threadId: deletedThread }, scope),
    ).toBeNull();
    expect(
      resolveAllowedProjectThreadRef(snapshot, projectThreads, { threadId: peerEnvThread }, scope),
    ).toBeNull();
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        projectThreads,
        { threadId: otherProjectThread },
        scope,
      ),
    ).toBeNull();

    // When coordinatorThread IS present in the active environment's project thread records, it is allowed.
    expect(
      resolveAllowedProjectThreadRef(
        snapshot,
        [
          { id: activeWorkerThread, environmentId: ENV_ID, projectId: PROJECT_ID, deletedAt: null },
          { id: coordinatorThread, environmentId: ENV_ID, projectId: PROJECT_ID, deletedAt: null },
        ],
        { threadId: coordinatorThread },
        scope,
      ),
    ).toEqual({ environmentId: ENV_ID, threadId: coordinatorThread });

    const gate = createStudioRefreshGate(1_000);
    expect(gate.tryAcquire(10_000).allowed).toBe(true);
    expect(gate.tryAcquire(10_500)).toEqual({ allowed: false, retryAfterMs: 500 });
    expect(gate.tryAcquire(11_001).allowed).toBe(true);
  });

  it("caps serialized Board payload byte size and truncates oversized task fields cleanly", () => {
    const hugeTasks = Array.from({ length: 180 }, (_, index) =>
      makeTask({
        id: `task-${index}`,
        seq: index + 1,
        title: `${"🔥".repeat(80)} Task ${index}`,
        description: "x".repeat(2_000),
        labels: Array.from({ length: 24 }, (_, labelIdx) => `label-${labelIdx}-${"z".repeat(80)}`),
        dependsOn: Array.from({ length: 50 }, (_, depIdx) => `dep-${depIdx}`),
      }),
    );

    const snapshot = makeSnapshot({ tasks: hugeTasks });
    const payload = buildArtifactStudioPayload({
      environmentId: ENV_ID,
      snapshot,
      artifact: { id: "dash", slug: "dash", title: "Dash", version: 1 },
      declaredSlugs: [],
      selectedJsonArtifacts: [],
      missingSlugs: [],
      jsonEntriesByKey: new Map(),
      nowIso: NOW,
    });

    const boardBytes = new TextEncoder().encode(JSON.stringify(payload.board)).byteLength;
    expect(boardBytes).toBeLessThanOrEqual(MAX_STUDIO_BOARD_BYTES);
    expect(payload.board.truncated).toBe(true);
    expect(payload.board.summary.total).toBe(180);
    expect(payload.board.tasks.length).toBeGreaterThan(0);
    expect(payload.board.tasks.length).toBeLessThan(180);
    expect(payload.board.tasks[0]!.description.length).toBeLessThanOrEqual(500);
    expect(payload.board.tasks[0]!.labels.length).toBeLessThanOrEqual(16);
    expect(payload.board.tasks[0]!.dependsOn.length).toBeLessThanOrEqual(32);
  });

  it("ships 3 self-contained starter templates free of external URLs, viewport height units, and continuous animations", () => {
    expect(ARTIFACT_STUDIO_TEMPLATES.length).toBeGreaterThanOrEqual(3);
    const viewportHeightUnit =
      /(?<![\w.+/]|[\w-]-)(?:\d+(?:\.\d+)?|\.\d+)[sld]?v(?:h|b|max)(?![\w-])/i;

    for (const template of ARTIFACT_STUDIO_TEMPLATES) {
      expect(() => JSON.parse(template.sampleDataset.content)).not.toThrow();
      expect(parseDeclaredStudioJsonSources(template.html)).toContain(template.sampleDataset.slug);
      expect(template.html).not.toMatch(/https?:\/\//i);
      expect(template.html).not.toMatch(viewportHeightUnit);
      expect(template.html).not.toMatch(/@keyframes/i);
    }
  });

  it("wraps the inner Studio document inside a trusted outer host wrapper with byte-0 frame-src 'none' CSP", () => {
    const bridgeToken = createArtifactStudioBridgeToken();
    const innerSrcDoc = buildArtifactStudioSrcDoc({
      html: "<!doctype html><html><body></script><script>alert(1)</script></body></html>",
      bridgeToken,
    });

    const hostSrcDoc = buildArtifactStudioHostSrcDoc({
      innerSrcDoc,
      bridgeToken,
      title: 'Dash </script><script>alert("x")</script>',
    });

    const expectedPrefix = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_STUDIO_HOST_CSP}"><meta name="referrer" content="no-referrer">`;
    expect(hostSrcDoc.startsWith(expectedPrefix)).toBe(true);
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("default-src 'none'");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("frame-src 'none'");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("child-src 'none'");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("connect-src 'none'");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("base-uri 'none'");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("form-action 'none'");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("object-src 'none'");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("img-src data: blob:");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("font-src data:");
    expect(ARTIFACT_STUDIO_HOST_CSP).toContain("media-src data: blob:");
    expect(ARTIFACT_STUDIO_HOST_CSP).not.toMatch(/\bmedia-src[^;]*(https?:|\*)/i);
    // Only the outer wrapper's single inline script closing tag may exist.
    expect(hostSrcDoc.match(/<\/script>/gi)?.length).toBe(1);

    expect(
      parseArtifactStudioSever({
        type: ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE,
        bridgeToken,
      }),
    ).toEqual({
      type: ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE,
      bridgeToken,
    });
    expect(parseArtifactStudioSever({ type: ARTIFACT_STUDIO_SEVER_MESSAGE_TYPE })).toBeNull();
  });

  it("computes 256 KB cumulative JSON budget exclusions per dashboard selection without poisoning shared cache", () => {
    const cache = new ArtifactStudioJsonCache(16);
    const ds1 = makeArtifact({ id: "ds-1", slug: "dataset-1", currentVersion: 1 });
    const ds2 = makeArtifact({ id: "ds-2", slug: "dataset-2", currentVersion: 1 });
    const ds3 = makeArtifact({ id: "ds-3", slug: "dataset-3", currentVersion: 1 });

    // Three 100 KB datasets: each individually fits under 128 KB, but 3 * 100 KB > 256 KB cumulative budget.
    const hundredKbText = "a".repeat(100 * 1024);
    const k1 = artifactStudioJsonCacheKey(ENV_ID, PROJECT_ID, ds1.id, 1);
    const k2 = artifactStudioJsonCacheKey(ENV_ID, PROJECT_ID, ds2.id, 1);
    const k3 = artifactStudioJsonCacheKey(ENV_ID, PROJECT_ID, ds3.id, 1);

    cache.set(k1, parseBoundedStudioJsonContent(JSON.stringify({ id: 1, pad: hundredKbText })));
    cache.set(k2, parseBoundedStudioJsonContent(JSON.stringify({ id: 2, pad: hundredKbText })));
    cache.set(k3, parseBoundedStudioJsonContent(JSON.stringify({ id: 3, pad: hundredKbText })));

    const entries = new Map([
      [k1, cache.peek(k1)!],
      [k2, cache.peek(k2)!],
      [k3, cache.peek(k3)!],
    ]);
    const snapshot = makeSnapshot({ artifacts: [ds1, ds2, ds3] });

    // Dashboard A binds [ds1, ds2, ds3]: ds1 + ds2 fit (200 KB); ds3 is dynamically excluded (> 256 KB).
    const payloadA = buildArtifactStudioPayload({
      environmentId: ENV_ID,
      snapshot,
      artifact: { id: "dash-a", slug: "dash-a", title: "Dash A", version: 1 },
      declaredSlugs: ["dataset-1", "dataset-2", "dataset-3"],
      selectedJsonArtifacts: [ds1, ds2, ds3],
      missingSlugs: [],
      jsonEntriesByKey: entries,
      nowIso: NOW,
    });
    expect(payloadA.datasets["dataset-1"]).toBeDefined();
    expect(payloadA.datasets["dataset-2"]).toBeDefined();
    expect(payloadA.datasets["dataset-3"]).toBeUndefined();
    expect(payloadA.sources.bound.find((e) => e.slug === "dataset-3")?.truncated).toBe(true);

    // Dashboard B binds ONLY [ds3]: ds3 fits cleanly (100 KB <= 256 KB) from the same cache!
    const payloadB = buildArtifactStudioPayload({
      environmentId: ENV_ID,
      snapshot,
      artifact: { id: "dash-b", slug: "dash-b", title: "Dash B", version: 1 },
      declaredSlugs: ["dataset-3"],
      selectedJsonArtifacts: [ds3],
      missingSlugs: [],
      jsonEntriesByKey: new Map([[k3, cache.peek(k3)!]]),
      nowIso: NOW,
    });
    expect((payloadB.datasets["dataset-3"] as { id: number }).id).toBe(3);
    expect(payloadB.sources.bound.find((e) => e.slug === "dataset-3")?.truncated).toBe(false);
    expect(payloadB.sources.bound.find((e) => e.slug === "dataset-3")?.parseError).toBeNull();
  });
});
