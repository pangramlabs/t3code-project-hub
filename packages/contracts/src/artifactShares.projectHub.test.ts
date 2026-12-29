import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ShareEffectiveRole, ShareRole, validateShareRoleForArtifact } from "./artifactShares.ts";

const decodeShareRole = Schema.decodeUnknownExit(ShareRole);
const decodeShareEffectiveRole = Schema.decodeUnknownExit(ShareEffectiveRole);

describe("artifactShares editor role rules", () => {
  it("decodes editor in ShareRole and ShareEffectiveRole", () => {
    expect(Exit.isSuccess(decodeShareRole("editor"))).toBe(true);
    expect(Exit.isSuccess(decodeShareEffectiveRole("editor"))).toBe(true);
  });

  it("allows ShareRole editor only for canvas artifacts with email_list access", () => {
    expect(
      validateShareRoleForArtifact({
        kind: "canvas",
        accessMode: "email_list",
        role: "editor",
      }),
    ).toEqual({ ok: true });
  });

  it("rejects ShareRole editor on public or off access modes even for canvas", () => {
    const publicRes = validateShareRoleForArtifact({
      kind: "canvas",
      accessMode: "public",
      role: "editor",
    });
    expect(publicRes.ok).toBe(false);
    if (!publicRes.ok) {
      expect(publicRes.reason).toBe("editor_disallowed_for_public");
    }

    const offRes = validateShareRoleForArtifact({
      kind: "canvas",
      accessMode: "off",
      role: "editor",
    });
    expect(offRes.ok).toBe(false);
    if (!offRes.ok) {
      expect(offRes.reason).toBe("editor_disallowed_for_public");
    }
  });

  it("rejects ShareRole editor on all non-canvas artifact kinds", () => {
    for (const kind of ["markdown", "html", "json", "code_ref", "image", "file_ref"]) {
      const result = validateShareRoleForArtifact({
        kind,
        accessMode: "email_list",
        role: "editor",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("editor_requires_canvas");
      }
    }
  });

  it("keeps viewer and commenter valid across shareable kinds and access modes", () => {
    expect(
      validateShareRoleForArtifact({ kind: "markdown", accessMode: "public", role: "viewer" }),
    ).toEqual({ ok: true });
    expect(
      validateShareRoleForArtifact({ kind: "canvas", accessMode: "public", role: "commenter" }),
    ).toEqual({ ok: true });
  });
});
