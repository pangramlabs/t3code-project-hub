import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it, vi } from "vite-plus/test";

const { expoGetRandomValuesMock } = vi.hoisted(() => ({
  expoGetRandomValuesMock: vi.fn((typedArray: ArrayBufferView) => {
    NodeCrypto.randomFillSync(
      new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength),
    );
    return typedArray;
  }),
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- expo-crypto loads Expo native bindings unavailable in Node unit tests.
vi.mock("expo-crypto", () => ({
  getRandomValues: expoGetRandomValuesMock,
}));

import webcrypto, { ensureSecure, getRandomValues } from "./src/lib/webcryptoShim.ts";

describe("webcryptoShim", () => {
  it("populates Uint8Array in place via expo-crypto and returns the same view", () => {
    expoGetRandomValuesMock.mockClear();
    const bytes = new Uint8Array(32);

    const returned = getRandomValues(bytes);

    expect(returned).toBe(bytes);
    expect(expoGetRandomValuesMock).toHaveBeenCalledTimes(1);
    expect(bytes.some((byte) => byte !== 0)).toBe(true);
  });

  it("populates Uint32Array and subarrays across full byte range in place", () => {
    expoGetRandomValuesMock.mockClear();
    const backing = new Uint32Array(12);
    const slice = backing.subarray(2, 10);

    const returned = getRandomValues(slice);

    expect(returned).toBe(slice);
    expect(expoGetRandomValuesMock).toHaveBeenCalledTimes(1);
    // Prefix and suffix outside the subarray remain untouched.
    expect(backing[0]).toBe(0);
    expect(backing[1]).toBe(0);
    expect(backing[10]).toBe(0);
    expect(backing[11]).toBe(0);
    // Filling raw bytes produces 32-bit values exceeding 255 (unlike single-byte-per-element polyfills).
    expect(Array.from(slice).some((value) => value > 0xff)).toBe(true);
  });

  it("handles zero-length typed arrays without invoking native crypto", () => {
    expoGetRandomValuesMock.mockClear();
    const empty = new Uint8Array(0);

    expect(getRandomValues(empty)).toBe(empty);
    expect(expoGetRandomValuesMock).not.toHaveBeenCalled();
  });

  it("matches lib0/dist/webcrypto.react-native.cjs default export contract", async () => {
    expect(typeof webcrypto.ensureSecure).toBe("function");
    expect(typeof webcrypto.getRandomValues).toBe("function");
    await expect(ensureSecure()).resolves.toBeUndefined();
    await expect(webcrypto.ensureSecure()).resolves.toBeUndefined();
    expect(webcrypto.subtle).toBe(globalThis.crypto?.subtle);
  });
});

describe("metro.base.js resolver", () => {
  const requireFromMobile = NodeModule.createRequire(import.meta.url);
  const mobileRoot = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const expectedShimPath = NodePath.join(mobileRoot, "src", "lib", "webcryptoShim.ts");

  it("resolves isomorphic-webcrypto/src/react-native to webcryptoShim on iOS and Android", () => {
    const config = requireFromMobile("./metro.base.js") as {
      resolver: {
        resolveRequest: (
          context: { originModulePath: string; resolveRequest: ReturnType<typeof vi.fn> },
          moduleName: string,
          platform: string,
        ) => { type: string; filePath: string };
      };
    };
    const fallback = vi.fn();
    const context = {
      originModulePath: "/repo/node_modules/lib0/dist/webcrypto.react-native.cjs",
      resolveRequest: fallback,
    };

    expect(
      config.resolver.resolveRequest(context, "isomorphic-webcrypto/src/react-native", "ios"),
    ).toEqual({
      type: "sourceFile",
      filePath: expectedShimPath,
    });
    expect(
      config.resolver.resolveRequest(context, "isomorphic-webcrypto/src/react-native", "android"),
    ).toEqual({
      type: "sourceFile",
      filePath: expectedShimPath,
    });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("delegates unrelated module requests to the default Metro resolver", () => {
    const config = requireFromMobile("./metro.base.js") as {
      resolver: {
        resolveRequest: (
          context: { originModulePath: string; resolveRequest: ReturnType<typeof vi.fn> },
          moduleName: string,
          platform: string,
        ) => { type: string; filePath: string };
      };
    };
    const delegated = { type: "sourceFile", filePath: "/repo/node_modules/yjs/dist/yjs.cjs" };
    const fallback = vi.fn(() => delegated);
    const context = {
      originModulePath: "/repo/packages/shared/src/canvasYjs.ts",
      resolveRequest: fallback,
    };

    expect(config.resolver.resolveRequest(context, "yjs", "ios")).toBe(delegated);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith(context, "yjs", "ios");
  });
});
