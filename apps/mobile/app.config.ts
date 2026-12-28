import type { ExpoConfig } from "expo/config";

import { BRAND_ASSET_PATHS } from "../../scripts/lib/brand-assets.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";
import {
  MOBILE_CLOUD_CONFIG_ENV_VARS,
  isMobileCloudConfigDisabled,
  resolveMobileAppIdentity,
} from "./src/lib/mobileAppConfig.ts";

type AppVariant = "development" | "preview" | "production";

const fromRepoRoot = (relativePath: string) => `../../${relativePath}`;
const androidAdaptiveForeground = "./assets/android-icon-foreground.png";

const DEVELOPMENT_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIconComposerProject),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#347FF8",
  androidAdaptiveBackgroundImage: "./assets/android-icon-background-dev.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#00639B",
} as const;

const PREVIEW_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIconComposerProject),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#111533",
  androidAdaptiveBackgroundImage: "./assets/android-icon-background-nightly.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#7565C7",
} as const;

const RELEASE_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIconComposerProject),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#000000",
  androidAdaptiveBackgroundImage: undefined,
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#FFFFFF",
} as const;

const VARIANT_CONFIG = {
  development: {
    appName: "T3 Code Dev",
    scheme: "t3code-dev",
    iosBundleIdentifier: "com.t3tools.t3code.dev",
    androidPackage: "com.t3tools.t3code.dev",
    relyingParty: "clerk.t3.codes",
    assets: DEVELOPMENT_ASSETS,
  },
  preview: {
    appName: "T3 Code Preview",
    scheme: "t3code-preview",
    iosBundleIdentifier: "com.t3tools.t3code.preview",
    androidPackage: "com.t3tools.t3code.preview",
    relyingParty: "clerk.t3.codes",
    assets: PREVIEW_ASSETS,
  },
  production: {
    appName: "T3 Code",
    scheme: "t3code",
    iosBundleIdentifier: "com.t3tools.t3code",
    androidPackage: "com.t3tools.t3code",
    relyingParty: "clerk.t3.codes",
    assets: RELEASE_ASSETS,
  },
} as const;

// Copied thread links open the app. The hosted app's /.well-known lists every variant's identifiers.
const HOSTED_APP_HOST = "app.b3hub.dev";

const repoEnv: { readonly T3CODE_MOBILE_VERSION?: string | undefined } = {};
const DEFAULT_APP_VERSION_CONFIG = {
  // Matched verbatim by apps/mobile/fingerprint.config.js and .github/scripts/set-mobile-version.cjs.
  version: repoEnv.T3CODE_MOBILE_VERSION ?? "2.4.0",
};

const dmSansFonts = {
  regular: "@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf",
  medium: "@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf",
  bold: "@expo-google-fonts/dm-sans/700Bold/DMSans_700Bold.ttf",
} as const;

const mesloFonts = {
  regular: "./assets/fonts/MesloLGS-NF-Regular.ttf",
  bold: "./assets/fonts/MesloLGS-NF-Bold.ttf",
} as const;

type RuntimeVersionPolicy = "appVersion" | "fingerprint" | "nativeVersion" | "sdkVersion";

function resolveRuntimeVersionPolicy(
  value: string | undefined,
  appVariant: AppVariant,
): RuntimeVersionPolicy {
  switch (value) {
    case "appVersion":
    case "fingerprint":
    case "nativeVersion":
    case "sdkVersion":
      return value;
    case undefined:
      return appVariant === "development" ? "appVersion" : "fingerprint";
    default:
      throw new Error(
        "MOBILE_VERSION_POLICY must be appVersion, fingerprint, nativeVersion, or sdkVersion.",
      );
  }
}

function resolveAppVariant(value: string | undefined): AppVariant {
  switch (value) {
    case "development":
    case "preview":
    case "production":
      return value;
    case undefined:
      return "production";
    default:
      throw new Error("APP_VARIANT must be development, preview, or production.");
  }
}

export interface ResolveMobileAppConfigOptions {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly repoRoot?: string;
  readonly processEnv?: Record<string, string | undefined>;
}

export function resolveMobileAppConfig(options: ResolveMobileAppConfigOptions = {}): ExpoConfig {
  const baseEnv = options.baseEnv ?? process.env;
  const disableCloudConfig = isMobileCloudConfigDisabled(baseEnv);
  const rawRepoEnv = loadRepoEnv({
    baseEnv,
    ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
  });
  const resolvedRepoEnv: Record<string, string | undefined> = { ...rawRepoEnv };
  if (disableCloudConfig) {
    for (const key of MOBILE_CLOUD_CONFIG_ENV_VARS) {
      delete resolvedRepoEnv[key];
    }
  }

  if (options.processEnv !== undefined) {
    Object.assign(options.processEnv, resolvedRepoEnv);
    if (disableCloudConfig) {
      for (const key of MOBILE_CLOUD_CONFIG_ENV_VARS) {
        delete options.processEnv[key];
      }
    }
    // Expo's TypeScript setup otherwise installs `typescript` on every start; we typecheck with tsrs.
    options.processEnv.EXPO_NO_TYPESCRIPT_SETUP = "1";
  }

  const appVariant = resolveAppVariant(resolvedRepoEnv.APP_VARIANT);
  const runtimeVersionPolicy = resolveRuntimeVersionPolicy(
    resolvedRepoEnv.MOBILE_VERSION_POLICY,
    appVariant,
  );

  // Compiled into the native project. Without a relay, Observe's native side could dispatch to
  // Expo's own ingest before observe.ts turns it off; `.invalid` never resolves (RFC 6761).
  const observeEndpointUrl =
    !disableCloudConfig && resolvedRepoEnv.T3CODE_RELAY_URL?.trim()
      ? new URL("/v1/mobile/observe", resolvedRepoEnv.T3CODE_RELAY_URL.trim()).toString()
      : "https://observe.invalid";

  const variant = VARIANT_CONFIG[appVariant];
  const resolvedIdentity = resolveMobileAppIdentity({
    variant: {
      ...variant,
      hostedAppHost: HOSTED_APP_HOST,
      defaultVersion: DEFAULT_APP_VERSION_CONFIG.version,
    },
    env: resolvedRepoEnv,
  });
  const { isIosPersonalTeamBuild, iosBundleIdentifier } = resolvedIdentity;
  // Propagate resolved widget identity so Expo's iOS widget registry builder and Metro inlining
  // inherit personal overlay defaults automatically from T3CODE_MOBILE_* without manual duplication.
  if (options.processEnv !== undefined) {
    if (resolvedIdentity.isPersonalOverlay) {
      options.processEnv.EXPO_PUBLIC_T3_WIDGET_PERSONAL_OVERLAY = "1";
      options.processEnv.EXPO_PUBLIC_T3_WIDGET_APP_NAME = resolvedIdentity.appName;
      options.processEnv.EXPO_PUBLIC_T3_WIDGET_URL_SCHEME = resolvedIdentity.scheme;
    } else {
      delete options.processEnv.EXPO_PUBLIC_T3_WIDGET_PERSONAL_OVERLAY;
      if (resolvedIdentity.appName !== variant.appName) {
        options.processEnv.EXPO_PUBLIC_T3_WIDGET_APP_NAME = resolvedIdentity.appName;
      } else {
        delete options.processEnv.EXPO_PUBLIC_T3_WIDGET_APP_NAME;
      }
      if (resolvedIdentity.scheme !== variant.scheme) {
        options.processEnv.EXPO_PUBLIC_T3_WIDGET_URL_SCHEME = resolvedIdentity.scheme;
      } else {
        delete options.processEnv.EXPO_PUBLIC_T3_WIDGET_URL_SCHEME;
      }
    }
  }
  const permissionAppName = resolvedIdentity.isPersonalOverlay
    ? resolvedIdentity.appName
    : "T3 Code";
  const isShowcaseCaptureBuild = resolvedRepoEnv.T3_SHOWCASE_CAPTURE_BUILD === "1";

  const widgetsPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
    "expo-widgets",
    {
      bundleIdentifier: resolvedIdentity.widgetsBundleIdentifier,
      groupIdentifier: resolvedIdentity.widgetsGroupIdentifier,
      enablePushNotifications: true,
      // Frequent updates need the iOS entitlement to avoid early throttling.
      frequentUpdates: true,
      enableAndroid: true,
      widgets: [
        {
          name: "SubscriptionUsage",
          displayName: "Subscription usage",
          description: resolvedIdentity.isPersonalOverlay
            ? `Subscription quotas from your connected ${permissionAppName} environments.`
            : "Subscription quotas from your connected T3 Code environments.",
          ios: {
            configuration: {
              title: "Subscription usage",
              description:
                "Both shows Session and Weekly when available. The Lock Screen shows the tightest selected limit.",
              parameters: {
                codexPeriod: {
                  title: "Codex limits",
                  type: "enum",
                  default: "auto",
                  values: [
                    { name: "Both", value: "auto" },
                    { name: "Session", value: "session" },
                    { name: "Weekly", value: "weekly" },
                  ],
                },
                claudePeriod: {
                  title: "Claude limits",
                  type: "enum",
                  default: "auto",
                  values: [
                    { name: "Both", value: "auto" },
                    { name: "Session", value: "session" },
                    { name: "Weekly", value: "weekly" },
                  ],
                },
              },
            },
            supportedFamilies: [
              "systemSmall",
              "systemMedium",
              "systemLarge",
              "systemExtraLarge",
              "accessoryRectangular",
            ],
          },
          android: {
            minWidth: 250,
            minHeight: 180,
            minResizeWidth: 180,
            minResizeHeight: 130,
            targetCellWidth: 4,
            targetCellHeight: 3,
            resizeMode: "both",
            // The embedded layout renders before first launch; publishing replaces it with stored props.
            initialLayout: "./src/widgets/SubscriptionUsage.android.tsx",
          },
        },
        {
          name: "AgentActivity",
          displayName: "Agent Activity",
          description: resolvedIdentity.isPersonalOverlay
            ? `Shows the current state of active ${permissionAppName} agents.`
            : "Shows the current state of active T3 Code agents.",
          android: null,
          ios: {
            supportedFamilies: ["systemSmall", "systemMedium", "accessoryRectangular"],
            // Embeds the layout so the gallery preview and a new widget render
            // before the app has run once; the app replaces it on publish.
            initialLayout: "./src/widgets/AgentActivityWidget.tsx",
          },
        },
      ],
    },
  ];

  const sharingPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
    "expo-sharing",
    {
      ios: {
        // Personal Teams cannot sign App Groups or extension targets; keep local builds usable.
        enabled: !isIosPersonalTeamBuild,
        extensionBundleIdentifier: resolvedIdentity.sharingExtensionBundleIdentifier,
        appGroupId: resolvedIdentity.sharingAppGroupId,
        activationRule: {
          supportsText: true,
          supportsWebUrlWithMaxCount: 1,
          supportsImageWithMaxCount: 8,
          supportsMovieWithMaxCount: 8,
          supportsFileWithMaxCount: 8,
        },
      },
      android: {
        enabled: true,
        singleShareMimeTypes: ["*/*"],
        multipleShareMimeTypes: ["*/*"],
      },
    },
  ];

  // Match iOS PostScript names on Android so RN and the native composer share fonts before runtime loading.

  return {
    name: resolvedIdentity.appName,
    slug: resolvedIdentity.expoSlug,
    platforms: ["ios", "android"],
    scheme: resolvedIdentity.scheme,
    version: resolvedIdentity.version,
    runtimeVersion: {
      // Skip costly fingerprinting on dev launches; preview and production OTAs require matching native projects.
      policy: runtimeVersionPolicy,
    },
    orientation: "portrait",
    icon: resolvedIdentity.appIcon ?? variant.assets.appIcon,
    userInterfaceStyle: "automatic",
    updates: {
      enabled: resolvedIdentity.updatesEnabled,
      ...(resolvedIdentity.updatesUrl !== undefined ? { url: resolvedIdentity.updatesUrl } : {}),
      checkAutomatically: "ON_LOAD",
      fallbackToCacheTimeout: 0,
    },
    ios: {
      icon: resolvedIdentity.iosIcon ?? variant.assets.iosIcon,
      supportsTablet: true,
      requireFullScreen: isShowcaseCaptureBuild,
      bundleIdentifier: iosBundleIdentifier,
      ...(resolvedIdentity.iosBuildNumber !== undefined
        ? { buildNumber: resolvedIdentity.iosBuildNumber }
        : {}),
      // Avoid Personal Team fallback: it cannot sign App Groups, Apple sign-in or push entitlements.
      appleTeamId: resolvedIdentity.appleTeamId,
      ...(resolvedIdentity.associatedDomains !== undefined
        ? { associatedDomains: [...resolvedIdentity.associatedDomains] }
        : {}),
      entitlements: {
        "keychain-access-groups": [...resolvedIdentity.keychainAccessGroups],
      },
      infoPlist: {
        UISupportedInterfaceOrientations: [
          "UIInterfaceOrientationPortrait",
          "UIInterfaceOrientationLandscapeLeft",
          "UIInterfaceOrientationLandscapeRight",
        ],
        NSAppTransportSecurity: {
          NSAllowsArbitraryLoads: true,
        },
        NSLocalNetworkUsageDescription: resolvedIdentity.isPersonalOverlay
          ? `Allow ${permissionAppName} to connect to remote servers on your local network or tailnet.`
          : "Allow T3 Code to connect to T3 Code servers on your local network or tailnet.",
        // Built with the iOS 27 SDK, only view controllers can hide or style the status bar.
        UIViewControllerBasedStatusBarAppearance: true,
        NSPhotoLibraryAddUsageDescription: `Allow ${permissionAppName} to save images and videos to your photo library.`,
        // System picture in picture needs background audio to start and survive outside the app.
        UIBackgroundModes: ["audio"],
        ITSAppUsesNonExemptEncryption: false,
        // Capture builds disable multitasking because iPadOS otherwise ignores orientation requests.
        ...(isShowcaseCaptureBuild
          ? {
              "UISupportedInterfaceOrientations~ipad": [
                "UIInterfaceOrientationPortrait",
                "UIInterfaceOrientationPortraitUpsideDown",
                "UIInterfaceOrientationLandscapeLeft",
                "UIInterfaceOrientationLandscapeRight",
              ],
            }
          : {}),
      },
    },
    android: {
      icon: resolvedIdentity.appIcon ?? variant.assets.appIcon,
      package: variant.androidPackage,
      ...(resolvedRepoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE
        ? { googleServicesFile: resolvedRepoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE }
        : {}),
      adaptiveIcon: {
        backgroundColor: variant.assets.androidAdaptiveBackgroundColor,
        ...(variant.assets.androidAdaptiveBackgroundImage
          ? { backgroundImage: variant.assets.androidAdaptiveBackgroundImage }
          : {}),
        foregroundImage:
          resolvedIdentity.androidAdaptiveForeground ?? variant.assets.androidAdaptiveForeground,
        monochromeImage: variant.assets.androidMonochromeIcon,
      },
      // JS back dispatch needs RN's Android 16 shim and withAndroidPredictiveBackCompat on Android 13-15.
      predictiveBackGestureEnabled: true,
      // expo-sensors declares this for its pedometer, which the app does not use.
      blockedPermissions: ["android.permission.ACTIVITY_RECOGNITION"],
      intentFilters: [
        {
          action: "VIEW",
          autoVerify: true,
          data: [{ scheme: "https", host: HOSTED_APP_HOST, pathPrefix: "/threads/" }],
          category: ["BROWSABLE", "DEFAULT"],
        },
      ],
    },
    web: {
      favicon: resolvedIdentity.appIcon ?? variant.assets.appIcon,
    },
    plugins: [
      "expo-asset",
      [
        "expo-font",
        {
          ios: {
            fonts: [
              dmSansFonts.regular,
              dmSansFonts.medium,
              dmSansFonts.bold,
              mesloFonts.regular,
              mesloFonts.bold,
            ],
          },
          android: {
            fonts: [
              {
                fontFamily: "DMSans-Regular",
                fontDefinitions: [{ path: dmSansFonts.regular, weight: 400 }],
              },
              {
                fontFamily: "DMSans-Medium",
                fontDefinitions: [{ path: dmSansFonts.medium, weight: 500 }],
              },
              {
                fontFamily: "DMSans-Bold",
                // Android picks fallback glyphs (such as Vietnamese) at the requested weight, so bold text
                // asks for 700; the 400 entry lets a relative bold step (Typeface.BOLD) land on 700 too.
                fontDefinitions: [
                  { path: dmSansFonts.bold, weight: 400 },
                  { path: dmSansFonts.bold, weight: 700 },
                ],
              },
              {
                // One family for both weights, as on iOS, so fontWeight picks the bold file.
                fontFamily: "MesloLGS-NF-Regular",
                fontDefinitions: [
                  { path: mesloFonts.regular, weight: 400 },
                  { path: mesloFonts.bold, weight: 700 },
                ],
              },
            ],
          },
        },
      ],
      "expo-secure-store",
      "expo-sqlite",
      ...(isIosPersonalTeamBuild
        ? [sharingPlugin]
        : ["./plugins/withShareExtensionDisplayName.cjs", sharingPlugin]),
      [
        "expo-notifications",
        {
          icon: variant.assets.androidNotificationIcon,
          color: variant.assets.androidNotificationColor,
          mode: appVariant === "development" ? "development" : "production",
        },
      ],
      // Gate Clerk here: withoutIosPersonalTeamCapabilities runs too early to strip its entitlement.
      ["@clerk/expo", { theme: "./clerk-theme.json", appleSignIn: !isIosPersonalTeamBuild }],
      "expo-web-browser",
      [
        "expo-quick-actions",
        {
          androidIcons: {
            shortcut_icon: {
              foregroundImage: variant.assets.androidAdaptiveForeground,
              backgroundColor: variant.assets.androidAdaptiveBackgroundColor,
              ...(variant.assets.androidAdaptiveBackgroundImage
                ? { backgroundImage: variant.assets.androidAdaptiveBackgroundImage }
                : {}),
            },
          },
        },
      ],
      [
        "expo-audio",
        {
          microphonePermission: `Allow ${permissionAppName} to use your microphone for voice input.`,
          recordAudioAndroid: true,
          enableBackgroundPlayback: true,
          enableBackgroundRecording: false,
        },
      ],
      [
        "expo-camera",
        {
          cameraPermission: `Allow ${permissionAppName} to use your camera to scan pairing QR codes and take photos to attach.`,
          microphonePermission: false,
          barcodeScannerEnabled: true,
          recordAudioAndroid: false,
        },
      ],
      [
        "expo-image-picker",
        {
          photosPermission: false,
          // `false` makes this plugin add RECORD_AUDIO to blockedPermissions, breaking Android dictation.
          microphonePermission: `Allow ${permissionAppName} to use your microphone for voice input.`,
        },
      ],
      [
        "expo-splash-screen",
        resolvedIdentity.splashIcon
          ? {
              image: resolvedIdentity.splashIcon,
              resizeMode: "contain",
              backgroundColor: "#ffffff",
              imageWidth: 220,
              dark: {
                image: resolvedIdentity.splashIcon,
                backgroundColor: "#0a0a0a",
              },
            }
          : {
              backgroundColor: "#ffffff",
              dark: {
                backgroundColor: "#0a0a0a",
              },
              // The welcome animation starts from this exact frame (WelcomeIntro). The legacy
              // full-screen mode is the only way to fit it to the screen width.
              ios: {
                image: "./assets/splash/welcome-light.png",
                resizeMode: "contain",
                enableFullScreenImage_legacy: true,
                dark: {
                  image: "./assets/splash/welcome-dark.png",
                  backgroundColor: "#000000",
                },
              },
            },
      ],
      [
        "expo-build-properties",
        {
          android: {
            minSdkVersion: 24,
            // SDK 58 lacks Kotlin 2.3's runtime-inert annotation. R8 needs explicit InputMerger constructors for widgets.
            extraProguardRules: [
              "-dontwarn kotlin.MustUseReturnValues",
              "-keep class * extends androidx.work.InputMerger { <init>(); }",
            ].join("\n"),
          },
          ios: {
            deploymentTarget: "18.0",
            // AppCheckCore 11.3+ includes Swift and needs module maps for these Objective-C dependencies.
            extraPods: [
              { name: "GoogleUtilities", modular_headers: true },
              { name: "RecaptchaInterop", modular_headers: true },
            ],
          },
        },
      ],
      "./plugins/withIosCocoaPodsUuidCache.cjs",
      // Compile out the unused pedometer to avoid an iOS motion purpose string.
      ["expo-sensors", { motionPermission: false }],
      [
        "./plugins/withHubVoice.cjs",
        { enabled: resolvedRepoEnv.T3CODE_HUB_LOCKED_CALLS === "1", ios: !isIosPersonalTeamBuild },
      ],
      // Mods run in reverse order; expo-widgets must create and wipe the target before assets are added.
      ...(!isIosPersonalTeamBuild
        ? [
            ...(!resolvedIdentity.isPersonalOverlay ? ["./plugins/withWidgetLogoAsset.cjs"] : []),
            widgetsPlugin,
          ]
        : []),
      "./plugins/withAndroidNetworkSecurityConfig.cjs",
      "./plugins/withAndroidOptionalHardwareFeatures.cjs",
      "./plugins/withAndroidGradleHeap.cjs",
      "./plugins/withAndroidInputBackground.cjs",
      "./plugins/withAndroidModernPopupMenu.cjs",
      "./plugins/withAndroidModernAlertDialog.cjs",
      "./plugins/withAndroidPredictiveBackCompat.cjs",
      // MainActivity mods run in reverse order; extend the tablet-orientation override.
      "./plugins/withAndroidWindowDisplayMetrics.cjs",
      "./plugins/withAndroidTabletOrientation.cjs",
      "./plugins/withAndroidFreshLaunchIntent.cjs",
      ...(isIosPersonalTeamBuild ? ["./plugins/withoutIosPersonalTeamCapabilities.cjs"] : []),
    ],
    extra: {
      hubLockedCalls: resolvedRepoEnv.T3CODE_HUB_LOCKED_CALLS === "1",
      hubLockedCallName: resolvedRepoEnv.T3CODE_HUB_LOCKED_CALL_NAME === "1",
      appVariant,
      iosPersonalTeamBuild: isIosPersonalTeamBuild,
      personalOverlay: resolvedIdentity.isPersonalOverlay,
      relay: {
        url: disableCloudConfig ? null : (resolvedRepoEnv.T3CODE_RELAY_URL ?? null),
      },
      clerk: {
        publishableKey: disableCloudConfig
          ? null
          : (resolvedRepoEnv.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY ?? null),
        jwtTemplate: disableCloudConfig
          ? null
          : (resolvedRepoEnv.EXPO_PUBLIC_CLERK_JWT_TEMPLATE ?? null),
      },
      // Clerk reads these exact names at prebuild. Omit unset values: manifest null becomes truthy {}.
      EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: disableCloudConfig
        ? undefined
        : resolvedRepoEnv.EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID,
      EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: disableCloudConfig
        ? undefined
        : resolvedRepoEnv.EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID,
      EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID: disableCloudConfig
        ? undefined
        : resolvedRepoEnv.EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID,
      EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME: disableCloudConfig
        ? undefined
        : resolvedRepoEnv.EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME,
      observability: {
        tracesUrl: resolvedRepoEnv.EXPO_PUBLIC_OTLP_TRACES_URL ?? "https://api.axiom.co/v1/traces",
        tracesDataset: resolvedRepoEnv.EXPO_PUBLIC_OTLP_TRACES_DATASET ?? null,
        tracesToken: resolvedRepoEnv.EXPO_PUBLIC_OTLP_TRACES_TOKEN ?? null,
      },
      eas: {
        projectId: resolvedIdentity.easProjectId,
        observe: { endpointUrl: observeEndpointUrl },
      },
    },
    owner: resolvedIdentity.expoOwner,
    experiments: {
      // Metro only runs babel-plugin-react-compiler when this is set; see src/reactCompilerCoverage.test.ts.
      reactCompiler: true,
    },
  };
}

const config: ExpoConfig = resolveMobileAppConfig({ processEnv: process.env });

export default config;
