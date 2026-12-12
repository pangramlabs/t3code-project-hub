import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => {}),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: vi.fn(),
}));

import * as MobileDatabase from "./mobile-database";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileSecureStorage from "./mobile-secure-storage";

function makeTestLayer(initialJson: string | null) {
  let stored = initialJson ? { payload: initialJson, updatedAt: 100 } : null;
  const secure = new Map<string, string>();

  const databaseLayer = Layer.succeed(
    MobileDatabase.MobileDatabase,
    MobileDatabase.MobileDatabase.of({
      loadPreferencesJson: Effect.sync(() => (stored ? Option.some(stored) : Option.none())),
      savePreferencesJson: (payload: string, updatedAt: number) =>
        Effect.sync(() => {
          stored = { payload, updatedAt };
        }),
    } as unknown as (typeof MobileDatabase.MobileDatabase)["Service"]),
  );

  const secureLayer = Layer.succeed(
    MobileSecureStorage.MobileSecureStorage,
    MobileSecureStorage.MobileSecureStorage.of({
      getItem: (key) => Effect.sync(() => secure.get(key) ?? null),
      setItem: (key, value) =>
        Effect.sync(() => {
          secure.set(key, value);
        }),
      removeItem: (key) =>
        Effect.sync(() => {
          secure.delete(key);
        }),
    }),
  );

  return MobilePreferences.layer.pipe(Layer.provide(Layer.mergeAll(databaseLayer, secureLayer)));
}

it.effect("ignores a corrupt Direct threads preference and round trips explicit choices", () =>
  Effect.gen(function* () {
    const store = yield* MobilePreferences.MobilePreferencesStore;
    expect(yield* store.load).toEqual({ sidebarHubsExpanded: false });
    yield* store.savePatch({ directThreadsOpen: true });
    expect((yield* store.load).directThreadsOpen).toBe(true);
    yield* store.savePatch({ directThreadsOpen: false });
    expect((yield* store.load).directThreadsOpen).toBe(false);
  }).pipe(
    Effect.provide(
      makeTestLayer(JSON.stringify({ directThreadsOpen: "true", sidebarHubsExpanded: false })),
    ),
  ),
);
