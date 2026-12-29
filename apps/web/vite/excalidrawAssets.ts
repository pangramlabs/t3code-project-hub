// oxlint-disable effecttsgo/node-builtin-import -- Vite plugin runs in Node during dev and build outside Effect.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import type { Connect, Plugin } from "vite-plus";

const EXCALIDRAW_ASSET_URL_PREFIX = "/excalidraw-assets/";

// Exclude Xiaolai (~13 MB CJK subset pack) so offline bundles stay compact (~512 KB total).
const EXCLUDED_FONT_DIRS: ReadonlySet<string> = new Set(["Xiaolai"]);

function resolveExcalidrawFontsDir(): string | null {
  try {
    const require = NodeModule.createRequire(import.meta.url);
    const entryPath = require.resolve("@excalidraw/excalidraw");
    const fontsDir = NodePath.join(NodePath.dirname(entryPath), "fonts");
    return NodeFS.existsSync(fontsDir) ? fontsDir : null;
  } catch {
    return null;
  }
}

function collectFontFiles(
  fontsDir: string,
): Array<{ readonly relPath: string; readonly absPath: string }> {
  const results: Array<{ readonly relPath: string; readonly absPath: string }> = [];
  for (const entry of NodeFS.readdirSync(fontsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || EXCLUDED_FONT_DIRS.has(entry.name)) continue;
    const subDir = NodePath.join(fontsDir, entry.name);
    for (const file of NodeFS.readdirSync(subDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".woff2")) continue;
      results.push({
        relPath: `fonts/${entry.name}/${file.name}`,
        absPath: NodePath.join(subDir, file.name),
      });
    }
  }
  return results;
}

function createFontsMiddleware(fontsDir: string): Connect.NextHandleFunction {
  const resolvedRoot = NodePath.resolve(fontsDir);
  return (req, res, next) => {
    const pathname = req.url?.split(/[?#]/, 1)[0];
    if (!pathname || !pathname.startsWith(`${EXCALIDRAW_ASSET_URL_PREFIX}fonts/`)) {
      next();
      return;
    }
    const rel = pathname.slice(`${EXCALIDRAW_ASSET_URL_PREFIX}fonts/`.length);
    if (!rel.endsWith(".woff2") || rel.includes("..")) {
      next();
      return;
    }
    const candidate = NodePath.resolve(resolvedRoot, rel);
    if (!candidate.startsWith(`${resolvedRoot}${NodePath.sep}`) || !NodeFS.existsSync(candidate)) {
      next();
      return;
    }
    res.setHeader("Content-Type", "font/woff2");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    NodeFS.createReadStream(candidate).pipe(res);
  };
}

/**
 * Self-hosts Excalidraw's core font assets under `/excalidraw-assets/fonts/...` so Web and
 * Electron Desktop render offline without falling back to external CDN fetches.
 */
export function excalidrawAssetsPlugin(): Plugin {
  const fontsDir = resolveExcalidrawFontsDir();
  return {
    name: "t3code:excalidraw-assets",
    configureServer(server) {
      if (fontsDir) server.middlewares.use(createFontsMiddleware(fontsDir));
    },
    configurePreviewServer(server) {
      if (fontsDir) server.middlewares.use(createFontsMiddleware(fontsDir));
    },
    generateBundle() {
      if (!fontsDir) return;
      for (const file of collectFontFiles(fontsDir)) {
        this.emitFile({
          type: "asset",
          fileName: `excalidraw-assets/${file.relPath}`,
          source: NodeFS.readFileSync(file.absPath),
        });
      }
    },
  };
}
