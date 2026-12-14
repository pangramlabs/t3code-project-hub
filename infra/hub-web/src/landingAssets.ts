// oxlint-disable effecttsgo/node-builtin-import -- Deploy-time asset staging helper for b3hub.dev.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const LANDING_INSTALL_SCRIPTS = ["install.sh", "install.ps1"] as const;

export const LANDING_HEADERS = `/*
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
/.well-known/security.txt
  Content-Type: text/plain; charset=utf-8
/install.sh
  Content-Type: text/plain; charset=utf-8
  Cache-Control: public, max-age=300
/install.ps1
  Content-Type: text/plain; charset=utf-8
  Cache-Control: public, max-age=300
/og-image.png
  Cache-Control: public, max-age=86400
`;

export const LANDING_ASSETS_CONFIG = {
  // Serves /start directly (200) from landing/start/index.html and redirects /start/ to /start.
  htmlHandling: "drop-trailing-slash" as const,
  headers: LANDING_HEADERS,
  runWorkerFirst: ["/s", "/s/*"],
};

const PACKAGE_ROOT = NodePath.resolve(import.meta.dirname, "..");
const REPO_ROOT = NodePath.resolve(PACKAGE_ROOT, "../..");
export const LANDING_SOURCE_DIRECTORY = NodePath.join(PACKAGE_ROOT, "landing");
export const LANDING_STAGED_DIRECTORY = NodePath.join(PACKAGE_ROOT, "dist/landing");

/**
 * Stages `infra/hub-web/landing` alongside `scripts/install.{sh,ps1}` so `b3hub.dev/install.sh`
 * and `b3hub.dev/install.ps1` are served directly from the single canonical script files.
 */
export function stageLandingAssets(outputDirectory: string = LANDING_STAGED_DIRECTORY): string {
  NodeFS.rmSync(outputDirectory, { recursive: true, force: true });
  NodeFS.mkdirSync(outputDirectory, { recursive: true });
  NodeFS.cpSync(LANDING_SOURCE_DIRECTORY, outputDirectory, { recursive: true });
  for (const scriptName of LANDING_INSTALL_SCRIPTS) {
    NodeFS.copyFileSync(
      NodePath.join(REPO_ROOT, "scripts", scriptName),
      NodePath.join(outputDirectory, scriptName),
    );
  }
  return outputDirectory;
}
