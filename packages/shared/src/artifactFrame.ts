/**
 * The static shell Artifact Studio frames load (`apps/web/public/artifact-frame.html`). Every path
 * that serves the web bundle sends these headers on it, so the browser, not artifact script,
 * blocks the frame's network egress.
 */
export const ARTIFACT_FRAME_PATH = "/artifact-frame.html";

// The shell's own inline script plus what artifacts may load. `sandbox` keeps the shell
// opaque-origin even when something opens it top-level or without the iframe attribute.
const ARTIFACT_FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";

/**
 * `Connection-Allowlist: ()` (Chromium 152+) denies every connection, WebRTC ICE included, and
 * the policy carries into the shell's srcdoc, data: and blob: children. Engines that ignore it
 * fail the probe in the shell, so live data stays off there unless the user turns it on.
 */
export const ARTIFACT_FRAME_HEADERS = {
  "Content-Security-Policy": ARTIFACT_FRAME_CSP,
  "Connection-Allowlist": "()",
} as const;

export const ARTIFACT_FRAME_READY_MESSAGE_TYPE = "t3:artifact-frame-ready" as const;
export const ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE = "t3:artifact-frame-mount" as const;
export const ARTIFACT_FRAME_PROBE_MESSAGE_TYPE = "t3:artifact-frame-probe" as const;
export const ARTIFACT_FRAME_PROBE_RESULT_MESSAGE_TYPE = "t3:artifact-frame-probe-result" as const;
export const ARTIFACT_FRAME_COMMENTS_MESSAGE_TYPE = "t3:artifact-comments" as const;
export const ARTIFACT_FRAME_ESCAPE_MESSAGE_TYPE = "t3:artifact-frame-escape" as const;

export const SHARED_ARTIFACT_SANDBOX_PATH = "/frame";
export const DEFAULT_SHARED_ARTIFACT_SANDBOX_ORIGIN = "https://sandbox.b3tunnels.dev";

/**
 * Headers for the cross-eTLD+1 shared HTML artifact sandbox (`sandbox.b3tunnels.dev/frame`).
 * `sandbox allow-scripts` keeps the frame opaque-origin even if navigated directly, and
 * `Connection-Allowlist: ()` + strict CSP block all network egress.
 */
export function buildSharedArtifactSandboxHeaders(
  allowedFrameAncestors: ReadonlyArray<string>,
): Readonly<Record<string, string>> {
  const ancestors = allowedFrameAncestors.length > 0 ? allowedFrameAncestors.join(" ") : "'none'";
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts; frame-ancestors ${ancestors}`,
    "Connection-Allowlist": "()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=300",
  };
}

/**
 * HTML shell for the cross-eTLD+1 shared HTML artifact sandbox (`/frame`).
 * Because `<iframe sandbox="allow-scripts">` runs in an opaque origin (`"null"`), the shell
 * creates a one-use MessageChannel, transfers `port2` to `window.parent` along with the
 * hash-fragment nonce, and mounts HTML delivered over `port1` before closing the port.
 */
export function buildSharedArtifactSandboxFrameHtml(
  allowedParentOrigins: ReadonlyArray<string>,
): string {
  const readyType = JSON.stringify(ARTIFACT_FRAME_READY_MESSAGE_TYPE);
  const mountType = JSON.stringify(ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE);
  // Target a single production origin when only one is allowed; fall back to "*" only when
  // multiple origins (e.g. dev localhost + prod) are configured. `frame-ancestors` CSP still
  // restricts which origins may embed `/frame`, and the parent verifies source + opaque origin + nonce.
  const readyTargetOrigin =
    allowedParentOrigins.length === 1 ? JSON.stringify(allowedParentOrigins[0]) : '"*"';

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="referrer" content="no-referrer" />
  </head>
  <body>
    <script>
      (function () {
        var P = window.parent;
        if (!P || P === window || typeof MessageChannel !== "function") return;
        var hash = window.location.hash || "";
        var match = /^#nonce=([0-9a-f]{16,128})$/i.exec(hash);
        var nonce = match ? match[1] : null;
        var channel = new MessageChannel();
        var mounted = false;
        channel.port1.onmessage = function (event) {
          if (mounted) return;
          var m = event.data;
          if (!m || typeof m !== "object") return;
          if (m.type === ${mountType} && typeof m.html === "string") {
            mounted = true;
            channel.port1.onmessage = null;
            channel.port1.close();
            document.open();
            document.write(m.html);
            document.close();
          }
        };
        P.postMessage({ type: ${readyType}, nonce: nonce }, ${readyTargetOrigin}, [channel.port2]);
      })();
    </script>
  </body>
</html>`;
}
