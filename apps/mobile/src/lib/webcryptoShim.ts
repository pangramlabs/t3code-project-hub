// Metro's "react-native" condition routes lib0/webcrypto to webcrypto.react-native.cjs,
// which requires the uninstalled isomorphic-webcrypto/src/react-native package.
import * as Crypto from "expo-crypto";

export function ensureSecure(): Promise<void> {
  return Promise.resolve();
}

export function getRandomValues<T extends ArrayBufferView>(array: T): T {
  if (!ArrayBuffer.isView(array)) {
    throw new TypeError("Expected an ArrayBufferView");
  }
  if (array.byteLength === 0) {
    return array;
  }
  const bytes =
    array instanceof Uint8Array
      ? array
      : new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
  Crypto.getRandomValues(bytes);
  return array;
}

export const subtle = globalThis.crypto?.subtle;

const webcrypto = {
  ensureSecure,
  getRandomValues,
  get subtle() {
    return globalThis.crypto?.subtle;
  },
};

export default webcrypto;
