# B3 Project Hub Changelog

Release notes for [B3 Project Hub](https://b3hub.dev). Download installers and CLI archives from [GitHub Releases](https://github.com/pangramlabs/t3code-project-hub/releases).

## Unreleased

<!--
Add user-facing entries under ### New, ### Improved, or ### Fixed before cutting a release.
When you stamp a release, move these bullets into a new section:
  ## v<version> — YYYY-MM-DD
Then run:
  vp run --filter @t3tools/hub-web changelog:build
-->

## v0.1.18-nightly.20261231.56 — 2026-12-31

Remote-thread right-panel Browser host alignment and active-machine switcher on Desktop and Web, Hub MCP ergonomics and parameter validation fixes, and elimination of `delegate_task` review-round cap double-counting and scope collisions.

### Improved

- **Remote-thread right-panel Browser host clarity & alignment (Desktop & Web)**: Opening the right-panel Browser on a remote thread now defaults to the remote machine's server browser when supported (while keeping WSL / non-tunnelled local environments native and keeping SSH loopback `.html`/`.pdf` file previews and links opened from local tabs on Desktop). A new host indicator in the Browser chrome bar names the active machine and provides a 1-click switcher between the remote machine and **This computer** (for DevTools, annotate, screenshot, or find), while staying hidden on single-machine Web setups.

### Fixed

- **Hub MCP ergonomics, schema validation & actionable errors**: Fixed `project_hub bootstrap_project` silently dropping `prStackCli`, `attentionPolicy`, and `nightlyDreamTime`, accepted `coordinatorModelSelection: null` in `project_hub` config schemas, replaced misleading in-review `leaseToken` errors with clear review-ownership guidance (`omit leaseToken`), and honored multi-label `list_tasks` cursors, singular `claim_task` `label`, `project_artifact` `tags`, `channelId` validation hints, initial task `status`, and `notify_user` `relatedArtifactId` slug validation.
- **False `review_round_cap_exceeded` trips on `delegate_task`**: Made `hub_review_rounds.dispatched_count` the sole authoritative counter so manual `reviewRound` updates no longer double-count rounds, added synchronous launch-failure refunds, and prioritized active tasks and explicit `Board Task #N` references over closed tasks, stacked diff base branches, and prose `#N` mentions.

## v0.1.18-nightly.20261230.55 — 2026-12-30

Multi-machine Linked Environments diagnostics and repair, cross-machine Project Hub thread tracking across Web, Desktop, and Mobile, P0 Interactive Canvas editing stability fixes, and Record-for-agent voice transcription fixes on Desktop and remote environments.

### New

- **Cross-machine Project Hub thread tracking (Web, Desktop & Mobile)**: Threads started or delegated from a Project Hub onto a linked remote machine (such as a laptop paired to a devbox Hub) now appear directly in the originating Hub's Threads tab and Board links with remote machine badges, offline status cards with one-tap `Retry` and `Open Environments`, and `Settle`/`Un-settle` controls (Hub DB v33).
- **Linked Environments live diagnostics & 1-click repair**: Test any linked machine on demand (`Test`), see actionable root-cause explanations instead of generic disabled errors (distinguishing unreachable hosts, expired credentials, and disabled links), and repair stale peer links with 1-click `Re-link` across Web, Desktop, and Mobile Settings.

### Improved

- **Interactive Canvas live editing & multiplayer smoothness**: Coalesced outbound Yjs drag/typing frames (`80ms`), raised interactive room rate-limit headroom, reconciled remote edits incrementally without interrupting active drags or text edits, and preserved multi-line card title/body edits without leaking display-only `[status]` or field metadata.
- **Record-for-agent voice routing & capture**: Honored Settings → Voice across Apple Speech on macOS Desktop, cross-environment Cloud providers, and Local Whisper (preferring on-device Apple Speech by default on macOS 26), reused Voice Dictation's microphone selector and native-rate `pcmWorklet` resampler, and surfaced clear Review alerts when no audio or words are captured.

### Fixed

- **Canvas false `Version conflict`, edit-mode ejection, and undone edits**: Eliminated live Yjs room teardowns caused by parent re-renders (`onRequestReload`), transient `currentVersion` checkpoint advances, and 60fps drag rate-limit disconnects (`4008`), plus fixed Propose-mode canonical node snap-back loops and live typing past 84 characters.
- **Mobile Settings → Environments & OLED contrast**: Mounted Linked Environments diagnostics in Mobile `Settings → Environments` and boosted status dot and pill contrast on pure-black OLED screens.

## v0.1.18-nightly.20261230.54 — 2026-12-30

Interactive Infinite Canvas artifacts with real-time multiplayer co-editing and presence cursors, 1-click Slack `@group` trigger creation with a streamlined Slack Settings UI, Upstream T3 Code 0.1.18 sync (+2,012 commits), and PR/CI MCP plus mobile reliability fixes.

### New

- **Interactive Infinite Canvas artifacts & live multiplayer**: Create, edit, and diff Excalidraw-powered infinite canvas artifacts (`b3.canvas.v1`) across Web, Desktop, Mobile, and Shared Pages with semantic agent canvas tools, real-time Yjs CRDT co-editing, live presence cursors, sticky-note review drafts, and fail-closed email-list `Editor` sharing.
- **1-click Slack `@group` trigger creation**: Create 0-member Slack User Group handles (`@<handle>`) directly from Web and Mobile Slack Settings (using the optional create-only `usergroups:write` scope) for clean, predictable per-Hub mentions in one click.

### Improved

- **Streamlined Slack Hub Settings (Web, Desktop & Mobile)**: Reorganized Slack Hub configuration into compact, hairline-divided rows with dirty-only saves, collapsed disabled Hubs, promoted `@group` triggers, cleaner access policies (with raw Slack IDs moved to tooltips), and an `Advanced` disclosure for Home channel, custom handles, outbox mirroring, and manual IDs.
- **Upstream T3 Code 0.1.18 sync**: Merged +2,012 upstream T3 Code commits (upstream DB v190) while keeping Project Hub state isolated cleanly (Hub DB v32).

### Fixed

- **Slack thread routing & empty-home-channel safety**: Prevented stateless mention hints from hijacking 30-day thread ownership, preserved unexpired thread routes and access grants across Slack OAuth re-links, and added an inline warning with a 1-click shortcut when `Anyone in home channel` is selected without a Home channel.
- **PR & CI MCP tool reliability**: Tightened error handling and remediation across `pull_request_create`, `pull_request_merge`, `watch_pull_request`, and `ci_logs`.
- **Mobile startup & iOS sheet polish**: Added an `expo-crypto` WebCrypto shim for `lib0`/Yjs under Metro and removed double top safe-area padding in the iOS `Share artifact` sheet.

## v0.1.17-nightly.20261227.53 — 2026-12-27

Multi-agent and multi-Hub Slack tagging in a single message, long-response Slack Artifact spillover with multi-section Block Kit rendering, and Project Hub MCP ergonomics fixes.

### New

- **Multi-agent & multi-Hub Slack tagging**: Address multiple B3 Project Hubs—across different people's B3 environments or within the same server—in one Slack message using `@usergroup` aliases (up to 5 targets per message), or co-mention a non-B3 Slack bot alongside `@B3 Hub` in either order so each agent can answer its part of the question.

### Improved

- **Long-response Slack replies & Artifact spillover**: Slack Coordinators are now guided to keep thread replies concise and publish detailed reports, tables, or specs as linked Hub Artifacts (`relatedArtifactId`), while Slack Block Kit cards split longer replies cleanly across up to 4 sections (~11,000 characters) with balanced code fences instead of truncating at 2,900 characters.

### Fixed

- **Project Hub MCP lease, channel, and schema ergonomics**: Made `project_board` lease tokens auto-resolve cleanly for owners, tightened schema/action validation and error guidance across `project_board`, `project_hub`, `project_memory`, and `project_artifact`, and ensured multi-target Slack reactions and task-linked replies stay coordinated.

## v0.1.17-nightly.20261224.52 — 2026-12-24

Full untruncated `INSTRUCTIONS.md` injection with Dream stale-rule cleanup proposals, per-Hub Graphite (`gt`) PR stack workflow support, inbound Slack image forwarding, circuit-breaker hysteresis with coalesced alerts, and cleaner Hub artifact deep links.

### New

- **Graphite (`gt`) PR stack CLI preference**: Configure a Project Hub to use Graphite (`gt`) in Web and Mobile Settings (`PR stack CLI`) so `pull_request_create` runs through `gt` (preserving stack metadata, worktree tracking, push-hook approvals, and `app.graphite.dev` links) and PR Watch handles upstack `Graphite / mergeability_check` checks cleanly.
- **Dream stale-rule cleanup proposals**: During Dream runs, stale or superseded standing rules in `INSTRUCTIONS.md` are surfaced as a deduplicated 1-tap Outbox approval card (`Apply all cleanups` / `Keep all` / cherry-pick via Other) while operational runbooks are compacted into `topics/*.md` and `## Promoted Laws` stay verbatim intact.
- **Inbound Slack image forwarding**: Images attached to Slack mentions and thread replies are downloaded safely through Relay (`files:read`) and attached directly into Coordinator turns.

### Improved

- **Full `INSTRUCTIONS.md` injection without silent truncation**: Replaced the 3,000-character per-turn truncation cutoff with full `INSTRUCTIONS.md` injection (sent once per provider session with a concise unchanged stub on subsequent turns for Claude and Codex, and fail-safe full injection on drivers whose auto-compaction does not emit compaction events).
- **Concise `project_artifact publish` & Board artifact links**: Stripped bloated responses from `project_artifact publish` in favor of `t3-artifact://` and hosted deep links, and persisted `resultArtifactIds` on `project_board update_task`.

### Fixed

- **Hourly circuit breaker micro-thrashing & Urgent Outbox alert spam**: Added a 5-minute cooldown hysteresis to the hourly wake circuit breaker, downgraded hourly budget notices from `Urgent` to coalesced `Attention` alerts updated in place, and suppressed spurious `thread_completed` wakes for turns awaiting background monitors or subagents.

## v0.1.17-nightly.20261222.51 — 2026-12-22

Unified Slack ergonomics with native @hub autocomplete, per-Hub personas, full-thread context, and searchable pickers; unlimited Record for agent with unblocked Send; 1-click B3 Connect on SSH devboxes; Coordinator wakes when worker threads pause awaiting input; and Upstream T3 Code 0.1.17 sync.

### New

- **Slack native @hub autocomplete & per-Hub personas**: Tag Project Hubs with Slack User Group handles (`@hub-*`), customize each Hub's Slack display name and emoji, and configure Shared Hub Channels plus fail-closed 4-mode access policies (`Owner only`, `Selected people & groups`, `Shared channel`, or `Workspace members`) with `Chat` and `Operator` roles.
- **Zero-UID Slack pickers (Web & Mobile)**: Search workspace people, User Groups, and channels directly in Hub Slack settings instead of pasting raw Slack IDs, with a 1-click permission upgrade banner for existing installs.
- **Worker awaiting-input wakes**: Project Coordinators are now notified automatically when a worker thread pauses awaiting an approval, question, or secret prompt instead of stalling silently.
- **1-click B3 Connect on SSH devboxes**: Desktop SSH-added devboxes now support turning on B3 Connect directly from the app, live-applying `t3 connect` / `b3 connect` without a server restart, and installing a `b3` CLI alias alongside `t3`.

### Improved

- **Record for agent without the 5-minute cutoff**: Record long walkthroughs without silent cutoffs, with full-thread recording support and clearer error details when speech-to-text fails.
- **Full Slack thread context**: Tagging your own Project Hub in any Slack thread now pulls the full thread history (including intervening teammate replies on follow-up mentions) regardless of who can invoke the Hub.
- **Onboarding & loop-protection clarity**: Added a 30-second mental model primer on `b3hub.dev/start`, consistent B3 Account / B3 Connect branding across all 11 locales, and plain-language Coordinator loop-protection alerts.
- **Upstream T3 Code 0.1.17 sync**: Merged the latest upstream T3 Code improvements while keeping Project Hub seams isolated.

### Fixed

- **Record for agent Send button**: Unblocked Send whenever captured frames or typed notes are present (even if transcription fails), preserving user-typed notes across retries.
- **Coordinator "For me" visibility for inline visuals**: Automated Coordinator wake turns that display an `html_render` visual now stay visible in `"For me"` view across Web and Mobile instead of collapsing into background pills.
- **Premature delegated completion wakes**: Suppressed spurious `thread_completed` inbox wakes on intermediate turns of active multi-turn delegated tasks.
- **Slack thread-route lockouts**: Fixed Relay routing so new Slack mentions no longer lock a thread to a personal install with zero enabled Hubs.

## v0.1.16-nightly.20261218.50 — 2026-12-18

Record for agent on desktop skips the screen picker and records your whole screen.

### Improved

- Record for agent on desktop now records your whole screen right away, with no screen or window picker first.

## v0.1.16-nightly.20261217.49 — 2026-12-17

Record for agent: one narrated screen recording becomes a single timed brief for the agent, with clicks marked in any app on desktop. Plus a thread's browser beside the Project Hub, opt-in OpenAI Realtime voice calls, multi-Hub Standup, and voice auto-run.

### New

- **Record for agent (Web & Desktop)**: Record your screen while you talk. Frames are picked automatically (always the first and last, the rest spread across the recording), your narration is transcribed with timestamps, and the agent gets one message with a single timeline. Mask anything sensitive before sending, or turn on auto-send with a 5-second cancel. The video stays on your device unless you save it.
- **Clicks in any app (Desktop)**: When you record a full display, clicks in other apps are marked on the frames. This needs Input Monitoring permission on macOS. It only listens for mouse clicks, never the keyboard, and only while a recording runs. Wayland isn't supported.
- **A thread's browser beside the Hub**: Open any thread's in-app browser from the Coordinator chat, a worker row, an open thread, or the command palette. It opens in a resizable pane next to the Hub, so you no longer leave the Hub to see it.
- **Realtime voice calls (opt-in)**: Choose OpenAI Realtime (GPT-Realtime-2.1) per environment for lower-latency Coordinator calls, with consent, per-Hub minute and spending limits, and a clear note when a call falls back to the standard voice engine.
- **Multi-Hub Standup**: Run one voice Standup across several Hubs, with proposals kept visible and calls that stay live while you navigate.
- **Voice auto-run (opt-in, per Hub)**: Let a Hub run confirmed voice actions without tapping Confirm. Off by default, and only you can turn it on.
- **Settings -> Project Hub on mobile**: Configure PR Stacks and the Slack Bridge from the mobile app.

### Improved

- **Screenshot feedback to a Hub thread**: Review and send annotated screenshots straight to a Hub thread.
- **Hub header**: Hub environment names are preserved, project titles are no longer duplicated, and the Coordinator header stays readable at narrow widths.

### Fixed

- **Voice calls across interruptions**: Voice budgets, queued speech, and playback position are kept when a call is interrupted, and realtime status updates are batched so they play smoothly.

## v0.1.16-nightly.20261216.47 — 2026-12-16

Customizable PR Stacks Settings across Web, Desktop, and Mobile, reliable cross-repo semantic PR categorization, complete authored Mine PR loading, and instant persisted SWR caching across PR refreshes and restarts.

### New

- **PR Stacks Settings (Web, Desktop & Mobile)**: Configure a dedicated **Categorizer model** override (defaulting to your Text Generation model), add optional **Grouping instructions** to steer semantic buckets across repos, and set a **Hide stale PRs** recency cutoff (`7d` / `14d` / `30d` / `60d` / `All`) from **Settings -> Project Hub**, Mobile Environment Settings, or the Settings button next to **Recategorize** on **All Hubs**.

### Improved

- **Cross-repo semantic PR categorization & instant persisted SWR cache**: Enriched semantic classification with enabled Hub context and cross-repo workstream clustering, persisted PR stack topology snapshots in SQLite (24h TTL, bounded to 16 entries) and kept cached snapshots warm across PR watch refreshes so repeat and post-restart loads render immediately while refreshing in the background.

### Fixed

- **Codex strict structured-output schema error & missing Mine PRs**: Fixed the `invalid_json_schema` 400 error that prevented Codex models (`gpt-6-luna`) from categorizing PR stacks semantically, and switched **Mine** queries to `involvement: "authored"` with bounded multi-page pagination so open authored PRs are no longer truncated behind coworker activity.

## v0.1.16-nightly.20261215.45 — 2026-12-15

Foreground Coordinator Voice Calls on iOS and Android (Program B5), fixed Coordinator voice calls failing after hourly B3 Connect DPoP token rotation, and cleaner spoken replies that skip raw Markdown links and custom URI schemes.

### New

- **Coordinator Voice Calls on iOS & Android (Program B5)**: Tap **Talk** in any Project Hub Coordinator header on mobile to start a foreground hands-free voice call powered by native full-duplex audio, live speech destination and consent disclosure, instant barge-in interruption, **Mute / Speaker / Stop speaking / Repeat / Resume / End** controls, bounded in-memory captions, an active-call return pill when navigating away, and **ActionStrip** foreground confirmation for proposed Coordinator work.

### Fixed

- **Voice calls after hourly B3 Connect session rotation**: Bound DPoP voice call grants and confirmed-action proposals to the stable device/key identity so starting a voice call from Desktop or Mobile against a remote Hub keeps working smoothly across hourly B3 Connect token refreshes.
- **Spoken replies reading Markdown links & custom URIs aloud**: Stripped Markdown link syntax (keeping readable labels), custom `<scheme>://` URIs (like `t3-thread://` links), and leading list bullets from spoken voice replies and streaming clauses.

## v0.1.16-nightly.20261215.44 — 2026-12-15

Confirmed Coordinator actions during voice calls (Program B4), direct inline replies on any Inbox card across Web, Desktop, and Mobile, instant cached PR Stacks loading on All Hubs, fixed macOS microphone capture on signed desktop builds, and upstream T3 Code v0.1.16 sync.

### New

- **Confirmed Coordinator work during Voice Calls (Program B4)**: Coordinators can now propose bounded follow-up messages and Outbox question answers during a live voice call via an on-screen **ActionStrip** with explicit foreground confirmation, full payload/option inspection, single-use replay protection, streaming credential/path redaction, and backwards compatibility with older hosts.
- **Direct inline replies on optionless Inbox cards (Web, Desktop, Mobile & Server)**: Reply directly inline to any Inbox update or handoff card even when it has no preset option buttons, with recorded reply display, revision-safe **Edit reply**, and capability gating for older hosts.

### Improved

- **Instant cached PR Stacks with background refresh on All Hubs**: Switching back to **All Hubs** or toggling **Mine / All** now hydrates cached PR stacks on frame 0 and refreshes stale stacks in the background with single-flight server caching and automatic invalidation on PR activity.
- **Upstream T3 Code v0.1.16 sync**: Merged upstream `pingdotgg/t3code` through `v0.1.16` / `v0.1.17-nightly` (upstream DB v144) cleanly onto `main`.

### Fixed

- **macOS microphone detection & Hub voice setup UX**: Included `com.apple.security.device.audio-input` (and hardened-runtime entitlements) on signed macOS desktop builds so microphone capture detects speech reliably, and scoped **Open Voice Settings** links in the Coordinator call modal directly to the Hub's environment.

## v0.1.15-nightly.20261214.43 — 2026-12-14

Semantic PR Stacks across All Hubs on Web, Desktop, Mobile, and iPhone Duo; hands-free Coordinator Voice calls on Web and Desktop (Program B1-B3); HTML element click-to-comment in shared artifact links; and TestFlight release-notes sanitization.

### New

- **Semantic PR Stacks on All Hubs (Server, Web, Desktop, Mobile & iPhone Duo)**: Visualize open Graphite and GitHub PR stacks across every Hub directly inside **All Hubs**, organized into cached semantic groups with stacked front cards showing peeking stack depth layers, **Mine / All** and **Stacks only** filters, one-click **Recategorize**, and a slide-over / native sheet Stack Inspector in top-to-bottom order (`Tip` down to `Base · merges first`) with direct Graphite, GitHub, and Hub links.
- **Coordinator Voice Call on Web & Desktop (Program B1-B3)**: Start a hands-free read-only status call with a Project Hub Coordinator from the Hub header (**Talk**) or Command Palette (`Cmd/Ctrl+K`), powered by a provider-agnostic streaming speech cascade (local `SpeechService` or configured `CloudSpeech`), explicit live destination and consent disclosure, echo-cancelled AudioWorklet capture with instant barge-in interruption, **Mute / Interrupt / Repeat / End** controls, a persistent compact call dock while navigating, and bounded in-memory captions.
- **HTML element click-to-comment in Shared Artifact links (Web & Relay)**: Reviewers opening a shared HTML artifact link (`app.b3hub.dev/s/...`) can now toggle **Comment on element**, click any component in the page, and post element-anchored comments with numbered pins that sync straight back to the Hub.

### Fixed

- **TestFlight external release notes sanitization**: Normalized and stripped Unicode symbols rejected by App Store Connect before TestFlight distribution so external beta submissions succeed cleanly on every release.

## v0.1.15-nightly.20261212.42 — 2026-12-12

Clickable inline answers on truncated All Hubs questions, manage included repositories right inside Project Hub Settings, clean plain-text previews and Duo visual polish, zero layout shift across All Hubs navigation and discovery, restored Web Threads tab bar, and a native iOS Hub Home crash fix.

### New

- **View & edit included repositories in Project Hub Settings (Web, Desktop & Mobile)**: Inspect the primary checkout and every attached folder directly inside Hub Settings, and add or remove repositories without leaving the Hub.
- **Clickable inline options & Recommended highlights on truncated All Hubs questions (Server, Web, Desktop & Mobile)**: Longer Coordinator Outbox questions now keep their one-tap option chips and Recommended highlights (`★` on Mobile, Recommended badge on Web) directly in **All Hubs** alongside **Open in Hub**, while remaining wire-compatible with older servers.

### Improved

- **Clean plain-text Markdown previews & Mobile Duo visual hierarchy**: Stripped Markdown headings, bold/italic markers, backticks, and raw link URLs from All Hubs previews while preserving inline code identifiers (like `__init__.py` and `**/*.ts`) and clamping to 3 lines; upgraded Mobile **Needs you** cards to flat hairline rows with Hub favicons, muted Hub names, relative timestamps, and subtle **Open in Hub** actions.
- **Zero layout shift across All Hubs loading, discovery & tab switches**: Retained matching Hubs' cached pages across discovery updates and tab/view switches within the same auth session, added calm static cold-start placeholder rows, and hid shift-causing visible loading banners above the lanes.

### Fixed

- **Eliminated empty `<Hub Name> / More` ghost rows in All Hubs**: Moved open-question and active-task filtering directly into the server SQL query so Hubs with answered history and zero open questions never render empty headings or stray **More** buttons, and real open questions are never buried behind answered messages.
- **Native iOS Hub Home scroll crash & dark-mode checkbox contrast**: Fixed the `RNSScrollViewMarker` native crash on iOS Hub Home by registering the animated scroll view inside the keyboard-aware wrapper, and raised unchecked checkbox border contrast in New Project Hub on dark OLED displays.
- **Restored Threads tab to the Web Project Hub top nav bar**: Moved **Threads** (with its active worker count) back into the primary top tab bar and removed the extra sub-bar below it.

## v0.1.15-nightly.20261212.41 — 2026-12-12

Mobile & Web All Hubs polish, multi-repo selection when creating a Project Hub from existing repositories, and restored total unread badges across Web and Mobile.

### Improved

- **Multi-repo selection in New Project Hub (Mobile, Web & Desktop)**: Select multiple existing repositories on the same host in one step (or attach additional folders on the New project tab) to combine them into a single multi-repo Project Hub, preserving already-attached folders and respecting folder limits and operate permissions.
- **Native mobile Hub Home navigation & badge contrast**: Replaced plain header links with a compact **All Hubs / Hubs / Direct** view switch and a **Hubs** section header with a compact `+` button, and upgraded mobile unread counts to high-contrast themed pills readable on pure-black OLED displays.

### Fixed

- **iOS floating-rail & Duo safe-area clearance on Mobile Hub Home**: Applied native horizontal safe-area, bottom dock, and Duo hinge clearance to Hub Home so header controls and unread pills never collide with the floating action rail.
- **Per-host older-server notices in All Hubs (Mobile & Web)**: Collapsed older-server fallback notices to one concise notice per unsupported host instead of duplicating every Hub, and hid empty **Needs you** / **In motion** headings when no visible host supports cross-Hub previews.
- **Restored unread badges in the Web Hubs sidebar & All Hubs directory**: All unread Hub messages (urgent and non-urgent) now appear in both the Web sidebar and the All Hubs directory while preserving `⌘/Ctrl+1–9` jump hints.

## v0.1.15-nightly.20261212.40 — 2026-12-12

Hub-first navigation and All Hubs inline triage across Web, Desktop, Mobile, and iPhone Duo (Program A), click-to-comment directly on elements in HTML artifacts, `⌘/Ctrl+1–9` Hub jump shortcuts, multi-repo Project Hubs, inline `+` New Project Hub creation, reliable Codex dreaming with higher budgets and automatic multi-pass continuation, plus mobile Inbox keyboard and Board toolbar fixes.

### New

- **Hub-first navigation & All Hubs triage (Web, Desktop, Mobile & iPhone Duo)**: Project Hubs are now the primary surface once you have a Hub—with a Hub-first sidebar and persisted **Direct threads** drawer on Web/Desktop, a Hub-first Home and split/Duo layout on Mobile, and a cross-Hub **All Hubs** view showing **Needs you** (with one-tap inline option replies and conflict-safe `Other…` drafts) alongside **In motion** active work grouped by Hub. Users with zero Hubs stay in the classic thread layout.
- **Click-to-comment on HTML artifacts (Web, Desktop, Mobile & Shared Viewer)**: Toggle **Comment** mode on any HTML artifact (plain or Studio, inline or expanded) to hover and click directly on an element, leave an element-anchored comment with numbered pins that re-attach across tabs and scenes, jump between the comment rail and the element, and route element context straight to `@coordinator` and workers—while preserving full sandbox isolation and `.35` backward compatibility.
- **Keyboard shortcuts to jump directly into Project Hubs (Desktop & PWA)**: `⌘+1–9` (`Ctrl+1–9` on Windows/Linux) and `⌘`-hold sidebar jump badges now target **All Hubs** and your visible Project Hubs in Hub-first mode, with aligned Command Palette search and Settings labels.
- **Multi-repo Project Hub support (Server, Web, Desktop & Mobile)**: A single Project Hub can now coordinate across multiple tracked repositories—injecting bounded workspace repository context for Coordinators, verifying Dream code-drift citations across all roots with per-root containment, displaying and searching `repo:branch` task references on the Board, routing DevOps webhooks to the matching tracked repository, and letting you attach additional repositories right inside **New Project Hub**.
- **Inline `+` New Project Hub creation (Web, Desktop & Mobile)**: Added a compact **+** button in the Project Hubs sidebar header (and a **New Project Hub** action in the Web/Desktop command palette) so you can turn an existing project into a Hub or create a new project and enable a Hub in one streamlined flow.

### Improved

- **Higher dreaming budgets and automatic multi-pass continuation**: Raised per-run dreaming limits (up to 256 KB of artifacts and 120 inputs per run with safe 32 KB serialized input pages) and added durable up-to-3-pass auto-continuation so busy Hubs drain large backlogs cleanly without dropping progress across restarts.

### Fixed

- **Codex unattended dreaming MCP approval**: Fixed Codex dreaming runs failing with an approval-policy rejection on `project_memory`, allowing Codex models to complete read-only dreaming runs reliably without interactive prompts.
- **Mobile Outbox `Other…` reply keyboard occlusion**: Replaced plain scroll views across the mobile Hub Inbox tab, full-brief sheet, and Coordinator question banner with keyboard-aware scrolling so the custom reply text box and **Send** / **Cancel** buttons stay visible above the software keyboard.
- **Mobile Project Hub contrast & inline Board search/filters**: Fixed low-contrast accent labels in mobile Hub dark/light modes and restored always-visible inline **Search** and **Filter** controls in the mobile Board toolbar.

## v0.1.15-nightly.20261211.37 — 2026-12-11

Slimmer mobile Coordinator pane chrome, Review Policy controls directly in Web Hub settings, and one-tap `+1 review round` recovery on Inbox cards across Web and Mobile.

### New

- **One-tap `+1 review round` on Inbox cards (Web & Mobile)**: When an Inbox update references a Board task that has hit its review round cap, authorized users now see a one-tap **+1 review round** action right on the Inbox card and Coordinator question banner (with independent per-task loading states) instead of having to hunt down the task on the Board.
- **Review Policy in Web Hub settings**: **Max review rounds** and **Escalate unresolved P1** controls now live directly inside **Hub settings** (gear icon) on Web and Desktop, matching Mobile.

### Improved

- **Slimmer mobile Coordinator pane header**: Collapsed the mobile Coordinator pane's stacked top chrome down to a single slim hairline bar—removing the redundant `Coordinator` header row in compact mode and placing inline **For me** / **All activity** tabs alongside a compact icon-only expand button to reclaim ~80px of vertical conversation space.
- **Clearer review-cap escalation guidance**: Review-cap errors now point directly to **Hub settings (gear icon) → Review policy** and guide Coordinators to attach the related task so the real one-tap **+1 review round** button appears in the Inbox.

## v0.1.15-nightly.20261210.36 — 2026-12-10

Full-bleed browser viewer for shared artifacts, mobile worker model pickers for Implementation and Code Review roles, Suggested Rules timestamps across Mobile and Web, and a richer caught-up Inbox pulse.

### New

- **Inbox Caught-up Pulse (Mobile & Web)**: When your unread Inbox hits zero, B3 now replaces the empty void with a compact **All caught up** strip plus two flat hairline sections shown only when non-empty: **In motion** (active or in-review Board tasks and the next upcoming scheduled automation, each one tap away) and **Recently handled** (your last five read/answered Inbox updates with inline expand and a **View all** shortcut).
- **Worker model pickers on Mobile**: Configure **Implementation Worker** and **Code Review Worker** models (including provider options and Clear) directly inside mobile **Hub settings**, matching Desktop and Web.

### Improved

- **Full-bleed Shared Artifact browser viewer (`/s/<token>`)**: Removed narrow side gutters, artificial vertical height caps, and stacked body headers on shared HTML and image artifacts so the artifact fills the viewport edge-to-edge while keeping the persistent UGC banner, **Artifact details** popover, **Comments**, and **Report abuse** in a single compact top bar.
- **Suggested Rules timestamps (Mobile & Web)**: Every Suggested Rule in **Memory** now shows when it was suggested (and when reconfirmed, if newer), making it obvious whether a rule is fresh or stale before approving or dismissing it.

### Fixed

- **Closed iPhone Duo Inbox header pills**: Eliminated nested flex-wrapping so the **Unread** and **All** filter chips stay cleanly side-by-side on narrow closed Duo panes.

## v0.1.15-nightly.20261210.35 — 2026-12-10

Inbox promoted to tab #1 with a pinned Settings gear across Web, Desktop, and Mobile, plus coworker workflow upgrades for Threads, Coordinator noise filtering, Artifact split view, and inline HTML media.

### New

- **Inbox tab #1 & pinned Hub Settings gear (Web, Desktop & Mobile)**: Elevated Project Hub notifications and Catch-Up Briefs out of the old rightmost `Overview` tab into slot #1 (`Inbox`) with an unread badge that stays visible at every viewport width. Hub configuration (Project Goal, Politeness & Quiet Hours, Coordinator/Worker models, cross-project messages, and Disable Hub) now lives behind a pinned **Settings** gear accessible from any tab, alongside a one-tap **Mark all read** button that keeps open decision questions visible until answered.
- **Manual Settle / Un-settle on Hub Threads rows (Web & Desktop)**: Settle or un-settle worker and project threads directly from the Project Hub **Threads** tab without opening each thread first.
- **Chat thread picker in expanded Artifact split view (Web & Desktop)**: Switch which chat thread sits beside an expanded Artifact using a searchable dropdown picker without leaving the split view.

### Improved

- **Calmer Coordinator thread default (`For me`, Web & Mobile)**: Coordinator threads now default to the **For me** filter (showing your messages and Coordinator replies while tucking internal inbox/heartbeat activity behind **All activity**).
- **Direct sidebar jump to unread Inbox alerts**: Clicking a Project Hub with unread notifications in the sidebar opens straight to **Inbox**, while opening a caught-up Hub lands on **Threads** (`?tab=overview` links alias cleanly to `inbox`).

### Fixed

- **Inline `data:` and `blob:` media in HTML Artifacts**: Allowed inline data and blob audio/video sources inside the sandboxed HTML Artifact frame CSP so self-contained HTML reports with embedded media play reliably.

## v0.1.15-nightly.20261209.34 — 2026-12-09

Rich agent-specified push notification and Live Activity summaries across iOS, Android, and Relay, plus per-Hub chat-only Slack collaborators with explicit Coordinator sender attribution.

### New

- **Agent-specified notification & Live Activity summaries (`t3_thread_notify`)**: Agents can now set a concise custom summary for their active run so push notifications, iOS Live Activities, Home/Lock Screen widgets, and Android ongoing notifications explain what actually happened instead of showing only `Done`. When an agent finishes without setting a custom summary, B3 automatically extracts a clean, secret-scrubbed one-line summary from its final reply.
- **Per-Hub Slack collaborators (chat-only default)**: Invite teammates to chat with a specific Project Hub under **Settings → Project Hub → Slack** without granting access to your other Hubs, channel defaults, or Outbox approval buttons. Collaborators can jump into Slack threads you start in 1-click mode (or anywhere in self-hosted Socket Mode) and can be inspected or removed even while Slack is disconnected.

### Improved

- **Coordinator sender attribution in Slack**: Inbound Slack messages delivered to a Project Coordinator now explicitly identify whether the sender is an environment admin or a chat-only project collaborator (with sanitized display names and indented multiline bodies), so Coordinators know when to escalate owner-level decisions via Outbox.
- **Coordinator Outbox notification details**: Non-option Coordinator Outbox alerts now surface a clipped summary of the message body alongside the title while preserving silent idle turns and one-tap approval buttons.

## v0.1.15-nightly.20261209.33 — 2026-12-09

Synced with upstream T3 Code v0.1.15+ (1,783 upstream commits) and a comprehensive Desktop & Mobile Project Hub UI declutter — calmer hierarchy, plain-language copy, flattened cards, and ~195px reclaimed on iPhone Board.

### New

- **Upstream T3 Code v0.1.15+ sync**: Brought in 1,783 upstream commits (including upstream DB migrations v126–v133, provider/UI improvements, and bugfixes) via our new zero-force-push merge workflow while keeping Project Hub state isolated and all prior release tags intact.

### Improved

- **Calmer copy & exception-only status indicators (Web & Mobile)**: Removed always-on healthy badges (`Delivering alerts`, `Active`, `Enabled`, healthy Slack `Connected`, idle mobile sidebar dot) so status indicators only fire when attention is needed. Replaced internal DB/enum jargon (`#seq`, `Release Lease`, `Human-Signed Laws`, `Probation`, `Fail-closed operator allowlist`) with plain language (`Newest`/`Oldest`, `Unassign`, `Project Rules`, `Suggested Rules`, `Approve`, and clear Slack access copy), and made expiring task lease warnings update live as time passes.
- **Desktop Hub Overview, Board & Artifacts redesign**: Replaced Overview's 6-box KPI grid with a clickable exception-first status strip, promoted Outbox decisions to flat hairline-divided rows, moved Politeness/Models/Federation/Disable controls into a right-side Hub Settings Sheet, refactored Board task cards into scannable hairline rows with accessible overflow menus, simplified Artifact rows and viewer toolbars into clean primary actions + overflow menus, flattened Threads thumbnails and Slack operator lists, and collapsed Dream Run pill stacks into clean single-line summaries.
- **Mobile Hub chrome collapse & grouped task rows**: Removed duplicate Overview identity/Wake chrome, replaced 4 rigid KPI tiles with a grouped 4-column tappable summary bar, moved Quiet Hours & Turn off Hub into a native Hub Settings Sheet, replaced the cramped 5-tab `SegmentedControl` with a scrollable underline tab strip, collapsed Board's 8 stacked chrome bars into 3 compact rows (reclaiming ~195px on iPhone), and simplified 13-chip task cards into native iOS grouped cells backed by a virtualized Task Detail Sheet with deep-link reply scrolling.

### Fixed

- **1-Click Slack OAuth browser confirmation**: Switched the Slack OAuth confirmation page `Referrer-Policy` to `same-origin` (and widened CSP `form-action` to `https://*.slack.com`) so browsers send the real origin instead of `Origin: null` when clicking **Continue to Slack**.

## v0.1.13-nightly.20261208.31 — 2026-12-08

1-Click Slack OAuth onboarding via `relay.b3hub.dev` — connect Slack to your Project Hubs with zero token copy-paste or manual Slack app setup — plus the new blue-and-white porcelain app icon.

### New

- **1-Click Slack OAuth Onboarding**: Connect Slack directly from **Settings → Project Hub → Slack** by clicking **Connect Slack** → **Allow** — no Bot Token, App-Level Token, or manual Slack App manifest required. Inbound mentions, DMs, thread replies, and Block Kit button interactions flow through `relay.b3hub.dev` with signed JWT verification, encrypted per-workspace token storage, and clean reconnect/reauth prompts; self-hosted BYO Socket Mode remains available under **Advanced / Self-hosted**.

### Improved

- **Porcelain app icon**: Updated the B3 Project Hub macOS and square app icons to the new blue-and-white porcelain artwork.

## v0.1.13-nightly.20261208.30 — 2026-12-08

Major Slack Bridge usability upgrade — tag Project Hubs directly by project name without manual handles, auto-read surrounding channel and thread context on mention, route cross-hub mentions inside bound threads, and render Slack replies in clean `mrkdwn` — plus default reviewer model & shared artifact scrolling fixes.

### New

- **Automatic Slack channel & thread context on mention**: Tagging `@B3 Hub` in a channel now attaches up to 15 preceding channel messages (`conversations.history`), and tagging it for the first time in an existing thread (or cross-mentioning another Hub in a thread) attaches the thread parent plus up to 24 recent replies (`conversations.replies`) as secret-scrubbed, untrusted reference context — using the existing app manifest scopes with no Slack reinstall required.
- **Direct project-name Slack routing**: Mention any Slack-enabled Project Hub directly by project title or derived slug (for example `@B3 Hub t3code ...`, `@B3 Hub #t3code ...`, or `@B3 Hub Pangram Verify: ...`) without configuring manual handles; custom handles remain optional overrides.
- **Cross-hub mentions inside bound Slack threads**: Explicitly tagging `@B3 Hub <other-project> ...` inside a thread bound to another Hub now routes that message to the target Hub (including thread context and private-thread task follow-ups) without changing the thread's default binding for tag-free replies.

### Improved

- **Markdown → Slack `mrkdwn` formatting**: Outbound Slack replies and Outbox cards now convert `**bold**`, `[label](url)` links, headings, and `~~strikethrough~~` into native Slack `mrkdwn` while keeping fenced code blocks, inline code spans, and Slack `<@...>` mentions intact.
- **Default code reviewer model & review prompts**: New Project Hubs now default code review workers to Claude Opus 5.5 (`high`) instead of GPT-6.2 Sol, with stronger built-in guidance on explicit state machines, minimal diffs, and focused tests.
- **Share UI simplification**: Streamlined artifact share state handling across web and mobile and removed redundant pending-reply buffering.

### Fixed

- **Shared Markdown artifact scrolling**: Fixed vertical scrolling on long shared Markdown artifacts on `app.b3hub.dev/s/<token>`.

## v0.1.13-nightly.20261208.29 — 2026-12-08

Added the Slack → Project Coordinator Bridge and Shareable Artifacts across web, desktop, mobile, and MCP, plus seamless self-updates across the `pangramlabs/t3code-project-hub` transfer and security fixes.

### New

- **Slack → Project Coordinator Bridge**: Connect a Slack workspace via Socket Mode in **Settings → Project Hub → Slack** (with a one-click Slack App manifest) to mention your Coordinator or follow up tag-free in bound channel threads.
- **Slack Outbox buttons, home alerts & artifact links**: Answer Outbox decisions in one tap with Block Kit buttons synced bidirectionally with Web and Mobile, receive proactive Hub home channel alerts (respecting Quiet Hours) and async task follow-ups, and open shared artifacts directly from Slack.
- **Shareable Artifacts**: Publish Project Hub artifacts publicly or to an invited email list with `viewer` or `commenter` permissions, render HTML artifacts in an isolated cross-origin sandbox (`sandbox.b3tunnels.dev`), sync external comments back to Project Hub with owner moderation, manage active shares across Web, Desktop, Mobile, and MCP, and share short `b3hub.dev/s/<token>` links.

### Improved

- **Repository transfer & first-party installers**: Seamless self-updates across the `pangramlabs/t3code-project-hub` organization transfer, alongside first-party `b3hub.dev/install.sh` and `b3hub.dev/install.ps1` installers.

### Fixed

- **Secret scrubbing**: Unlabeled PKCS#8 private keys (`BEGIN PRIVATE KEY`) are now redacted during inline secret scrubbing.

## v0.1.13-nightly.20261206.28 — 2026-12-06

Open public beta launch for hosted B3 Connect and iOS TestFlight, plus `b3hub.dev` launch polish and the in-app GitHub star prompt fix.

### New

- **Open public beta for B3 Connect & iOS TestFlight**: Hosted B3 Connect (`relay.b3hub.dev`, with tunnels isolated on `b3tunnels.dev`, up to 3 active managed tunnels and 20 linked environments per account) and the iOS TestFlight beta are now open to everyone — see the [Get Started guide](https://b3hub.dev/start) to connect from desktop, web, or iPhone.

### Improved

- **Public-launch web & privacy polish**: Added OpenGraph and Twitter social preview cards (`og-image.png`) across `b3hub.dev`, expanded `/privacy-policy` with full processor, feedback, mobile diagnostics, and account-deletion disclosures, and updated `/start` to reflect Apple Developer ID signed and notarized macOS releases.

### Fixed

- **In-app GitHub star prompt repository**: Packaged B3 Project Hub builds now direct the GitHub star prompt to `bglick13/t3code-project-hub` instead of upstream `pingdotgg/t3code`.

## v0.1.13-nightly.20261206.27 — 2026-12-06

Public-launch branding, security, and access-onboarding polish across desktop, web, mobile, CLI, and `b3hub.dev`.

### Improved

- **B3 Connect branding across every surface**: Renamed relay features and labels from "T3 Connect" to **B3 Connect** across desktop, web, mobile, server, CLI, 33 locale files, `README.md`, and `b3hub.dev/start`, including derived display labels for existing saved sessions without requiring re-pairing.
- **Invite-only relay & TestFlight onboarding**: Updated `b3hub.dev` and `b3hub.dev/start` to clearly separate no-account desktop/LAN/Tailscale installs from invite-only B3 Connect relay and iOS TestFlight access, and added clickable **Join waitlist** guidance on hosted relay refusals and `t3 connect` CLI errors.
- **Rebranded CLI installer (`scripts/install.sh`)**: Updated the installer script with B3 Project Hub branding, an unaffiliated-fork notice on every run, and `nightly` as the default release channel.
- **B3 Project Hub security & issue intake**: Routed `SECURITY.md`, `b3hub.dev/.well-known/security.txt`, GitHub issue templates, and `CONTRIBUTING.md` to B3 Project Hub's own repository and Private Vulnerability Reporting.

## v0.1.13-nightly.20261206.26 — 2026-12-06

Restored live Project Hub context injection across Coordinator and worker turns, strengthened rotated Coordinator delegation guidance, and automated external TestFlight distribution on every iOS release.

### New

- **Automated external TestFlight distribution**: Published iOS releases now automatically wait for App Store Connect processing, populate TestFlight "What to Test" notes from the changelog, attach the build to configured external beta groups, and submit for Beta App Review without delaying GitHub Release publishing.

### Improved

- **Reinforced Coordinator delegation charter across rotations**: Project Coordinators now receive explicit Board-first and worktree-worker delegation guidance on every turn and session rotation, keeping multi-step features, spikes, and investigations tracked on the Board instead of running inline.
- **Bounded linked-peer sibling discovery**: Worker turn startup now caps remote sibling peer lookups at 1.5 seconds so a slow or unreachable linked environment never stalls local prompts.

### Fixed

- **Live Project Hub turn context injection**: Fixed server wiring and turn-start routing issues that previously skipped injecting Project Hub context (`INSTRUCTIONS.md`, `MEMORY.md`, Board summary, Coordinator role, preferred worker models, and active sibling workers) on live turns while keeping non-Hub projects on the zero-overhead direct path.

## v0.1.13-nightly.20261205.25 — 2026-12-05

Native iPhone Duo support in iOS releases alongside a redesigned mobile Project Hub layout with hinge-aligned split view, a new `Threads` tab, top-of-Overview Outbox decisions, and a collapsible sidebar `Hubs` section.

### New

- **Native iPhone Duo iOS builds**: iOS releases now build with the iOS 27.1 SDK so unfolded landscape, unfolded portrait, and cover postures render natively without compatibility letterboxing or portrait lock.
- **Mobile Project Hub `Threads` tab**: Browse all Hub threads grouped into the same five buckets as desktop (`Waiting on you`, `Working`, `Idle`, `Reminder set`, `Settled`), filter by search, settle or un-settle threads manually, and open worker threads in place with a quick `Coordinator` back pill.
- **Configurable Duo split order**: Unfolded landscape displays Coordinator and Project Hub side-by-side aligned to the hinge (Coordinator Left / Hub Right by default), with a one-tap swap button in the Hub header and a persisted preference in Settings → Appearance.

### Improved

- **Outbox & Active threads on mobile Overview**: Waiting decisions now appear right below the Overview metrics on every posture with inline option answers that collapse cleanly once answered, alongside a clickable `Active threads` summary and `Workers` shortcut.
- **Collapsible sidebar `Hubs` section**: Mobile sidebars across cover, portrait, and landscape now use a desktop-style collapsible `Hubs` section with status indicators, unread badges, and active/ready counts.

### Fixed

- **iPhone Duo unfolded posture layout**: Unfolded portrait now uses a clean single-pane layout instead of squeezing into narrow split columns, unfolded landscape collapses the sidebar so Project Hub gets the full canvas width, and duplicate Outbox cards are suppressed when Overview and Coordinator are open side-by-side.

## v0.1.13-nightly.20261204.24 — 2026-12-04

Cleaner Coordinator catch-up across web, desktop, and mobile with view filtering and folded inbox cards, smoother mobile Coordinator scrolling, and automatic Hub worker model defaults.

### New

- **Coordinator view filter (`All activity` / `For me`) & folded inbox cards**: Switch any Project Hub Coordinator thread between `All activity` (default) and `For me` across web, desktop, and mobile. Automated inbox batches, session rotations, and worker wakeups now fold into compact summary cards with one-click expansion and find-in-thread reveal, while `For me` collapses quiet background orchestration into inline expandable pills.
- **B3 Project Hub changelog**: Human-readable release notes now publish to [b3hub.dev/changelog](/changelog) and GitHub Releases from a single changelog source.

### Improved

- **Automatic Hub worker model preferences**: Local Hub delegations now automatically apply your saved implementation and review model preferences when a model isn't explicitly chosen, and surface those defaults consistently across compaction and Coordinator rotations.
- **Project Hub & PR MCP ergonomics**: Faster Project Hub and task discovery in tool search, `#seq` Board task lookup, clearer capability-denial explanations, and paginated PR review body reads with scrubbed upstream error messages.

### Fixed

- **Mobile Coordinator scroll-back**: Scrolling up in an active Project Hub Coordinator thread on mobile no longer snaps back to the bottom, and switching between Hub and Coordinator panes now cleanly dismisses keyboard focus without losing draft or scroll state.

## v0.1.13-nightly.20261203.23 — 2026-12-03

Usage analytics now distinguishes Project Hub Coordinator, worker, and delegated agent runs for clearer visibility into multi-agent token usage.

### Improved

- Token usage analytics now tag runs by Project Hub role (Coordinator, dream worker, or board worker) and delegated agent role, making multi-agent usage trends easier to inspect.

## v0.1.13-nightly.20261203.22 — 2026-12-03

Redesigned Project Hub Automation settings with a visual schedule editor, plus leaner automated review loops with a configurable review-round cap.

### New

- **Redesigned Automation tab**: Edit recurring Project Hub schedules with a rich manual schedule editor and collapsible advanced settings.
- **Review round cap**: Automated Board review loops now enforce a lean default cap on review rounds, with an explicit human-only override when you want extra review passes.

### Improved

- Updated Coordinator, reviewer, and worker instructions for tighter, more focused review loops.

### Fixed

- Saving changes in the Automation tab now sends only edited fields and preserves existing schedule times.
- Prevented back-to-back double Coordinator rotations during queued startup recovery and fixed schedule attribution for queued runs.
- Fixed git triple-dot diff range handling when a base ref ends with a trailing dot.

## v0.1.13-nightly.20261202.21 — 2026-12-02

Easier Project Hub onboarding across the UI, smoother SSH pairing with devboxes already running upstream T3 Code, and automatic agent feedback enabled by default in packaged releases.

### New

- **Project Hub entry points everywhere**: Enable or open Project Hub from the right-hand project panel, Project Settings, the Command Palette (`Cmd+K`), or the sidebar folder menu's orbit icon.
- **Self-project Hub bootstrap**: Local Full-access threads can now bootstrap a Project Hub for their own unconfigured project in one turn with `bootstrap_project`.
- **Automatic agent feedback**: Packaged B3 Project Hub releases now default **Agent feedback** to **Automatic** in **Settings → Labs** so agents report B3 Project Hub friction to our own analytics project (never T3), with one-click opt-out to **When I ask** or **Off**.

### Improved

- SSH environment setup now pairs cleanly with an existing upstream `t3` server on a remote devbox and shows a one-command upgrade hint to switch it to B3 Project Hub.
- Updated the [Get Started guide](/start) Step 5 to cover the new Project Hub entry points and self-project bootstrap flow.

## v0.1.13-nightly.20261202.20 — 2026-12-02

Expanded artifact review view with signed open-in-browser previews, plus Clerk-backed user admission for the B3 Relay.

### New

- **Expanded artifact view & browser preview**: Expand Project Hub artifacts into a larger stage for focused review or open HTML artifacts directly in your browser using signed preview links.
- **Clerk-backed relay admission**: The B3 Relay now supports approving users through Clerk alongside the static allowlist.

### Fixed

- Plain HTML artifact previews now support in-page `#anchor` navigation inside isolated frames.

## v0.1.13-nightly.20261202.19 — 2026-12-02

Rebased B3 Project Hub onto the latest upstream T3 Code release, bringing new chat, composer, image annotation, localization, and performance improvements.

### New

- **Cite text from proposed plans**: Highlight and cite specific parts of a proposed plan directly into your chat reply.
- **Arrows and text in image annotations**: Mark up image attachments with arrows and text callouts before sending them to an agent.
- **Reference other projects as folders**: Mention folders from other projects directly in the composer.
- **Devin Desktop support**: Open projects directly in Devin Desktop from the Open-in menu.

### Improved

- Switching threads in the sidebar no longer re-renders unaffected sidebar rows.
- Folding files during large mobile code reviews no longer freezes the UI, and server command projection reads stay bounded without compaction.
- Upgraded localization to General Translation v12 across the app and Project Hub relative timestamps and schedules.

### Fixed

- Restored missing worktrees automatically before queuing fresh-context or structured-output turns.
- Fixed thread search for older settled threads, fractional-zoom crashes on expanded tool lists, and middle-clicking file links in chat.

## v0.1.13-nightly.20261201.16 — 2026-12-01

Unified single-flavor B3 Project Hub builds, structured Facts vs. Laws memory with habit probation, custom project icons in Hub views, and paginated Board and Outbox histories.

### New

- **Facts vs. Laws memory & habit probation**: Project Hub memory now separates durable project facts from behavioral laws, placing provisional habits on probation before promoting them.
- **Custom project icons & quick rename**: Hub views show custom project icons and let you rename projects or change icons right from the Hub UI.
- **Board and Outbox pagination**: Long Board and Outbox histories now use cursor pagination with exact unread counts.

### Improved

- Collapsed release builds into a single B3 Project Hub app flavor with `b3hub.dev` defaults in source, and removed remaining upstream T3 links and UI references.
- Added onboarding funnel, Project Hub, client session, and MCP error-code telemetry events sent exclusively to B3 Project Hub's own analytics project.

### Fixed

- Locked unattended read-only dream runs to strict read-only mode and rejected interactive prompts so background dreams never stall.
- Improved Outbox refresh retries and Board pagination reconciliation after reconnects.

## v0.1.13-nightly.20261201.15 — 2026-12-01

Reliability fixes for Project Hub background dreaming.

### Fixed

- Deferred archiving completed dream threads until the final `dream_finish` turn fully settles, preventing premature teardown or lost dream wrap-up.
- Improved dream stop retry handling and cleanup when a background dream reaches its time cap.

## v0.1.13-nightly.20261201.14 — 2026-12-01

Major Project Hub update adding agentic dreaming, a decluttered Board UI, Coordinator model selection, multi-project repository support, clean Hub turn-off, cloud MCP setup, and the coworker Get Started guide.

### New

- **Agentic dreaming**: Background dream runs now execute as a dedicated worker that updates Project Hub memory through revision-checked tools.
- **Coordinator model picker**: Choose which model runs your Project Hub Coordinator from Hub settings while preserving composer switches.
- **Multiple projects per repository**: Create and manage multiple independent projects backed by the same git repository.
- **Decluttered Board UI**: Filter Board items with faceted labels, switch between Tasks and Posts views, follow linked posts, and sort tasks cleanly.
- **Clean Hub turn-off**: Disable Project Hub cleanly as a first-class reverse state, canceling any active dream run safely.
- **Expandable Outbox & custom replies**: Expand Outbox briefs inline, collapse or dismiss the Coordinator banner, and answer Outbox questions with a free-form "Other" reply.
- **Cloud MCP Hub setup**: External MCP clients such as Claude.ai can now configure and bootstrap a Project Hub over MCP.
- **Get Started guide**: Published the step-by-step onboarding guide at [b3hub.dev/start](/start).

### Improved

- New Project Hubs now start with default models and full-memory Dreaming enabled automatically.
- Recurring timers can be resumed in place and archived artifacts can be restored without recreating them.
- In-review Board tasks now track updated branch commits and review rounds across review cycles.
- CLI install scripts (`install.sh` and `install.ps1`) and desktop SSH setup now install and update the CLI directly from B3 Project Hub releases.
- Hosted sign-in, auth return URLs, and nightly approvals now default to [app.b3hub.dev](https://app.b3hub.dev).

### Fixed

- Fixed the Memory tab so Markdown renders cleanly and fills the available pane height.
- Marked truncated Hub feedback and instructions with MCP read references so agents do not miss clipped details.
- Guarded unsupported CLI platforms in install scripts and validated explicit version overrides early.

## v0.1.13-nightly.20261130.13 — 2026-11-30

Launched `b3hub.dev` and `app.b3hub.dev`, enabled desktop self-updates from B3 Project Hub releases, and added resizable Hub panes, sidebar Hub ordering, push-button Outbox replies, and safe Hub handoff exports.

### New

- **Hosted web app & landing site**: Launched [b3hub.dev](https://b3hub.dev) and the hosted web client at [app.b3hub.dev](https://app.b3hub.dev) on Cloudflare.
- **Desktop self-updates**: The Apple Silicon macOS desktop app now checks for and installs updates directly from B3 Project Hub's GitHub Releases.
- **User-ordered Project Hubs sidebar**: All enabled Project Hubs appear in a dedicated sidebar section that you can reorder.
- **Resizable Hub split panes**: Drag Hub split panes to resize them and keep your preferred widths across sessions.
- **Push-button Outbox answers**: Reply to Project Hub Outbox questions directly from lettered push notification buttons on mobile.
- **In-review Board state**: Branch-based Board work now stays in **In review** until explicitly landed on the trunk branch.
- **Safe Hub handoff export**: `export --handoff` tombstones the source Hub so migrating a Project Hub to another server never runs two Coordinators at once.
- **Relay user allowlist**: Added allowlist gating on the B3 Relay so only approved users can connect.

### Improved

- Hardened interactive artifact frames with a `Connection-Allowlist` shell and trusted live-data gating.
- Packaged releases send product analytics exclusively to B3 Project Hub's own PostHog project and never send analytics or feedback to T3.
- Servers opened on copied state now leave inherited work paused instead of resuming or modifying the original server's runs.

### Fixed

- Fixed fixed-time recurring timers to fire at the configured time of day in their target timezone and edit cleanly in place.
- Fixed agent sign-in approval links to open [app.b3hub.dev](https://app.b3hub.dev) instead of the upstream hosted app.
- Fixed artifact comment and reply inputs to automatically take focus when opened.

## v0.1.13-nightly.20261130.11 — 2026-11-30

Connected B3 Project Hub builds to the self-hosted B3 Relay (`relay.b3hub.dev`) and added live Coordinator activity tracking across linked devices. (Re-cut as `v0.1.13-nightly.20261130.12` with no code changes.)

### New

- **Self-hosted B3 Relay support**: Desktop, CLI, and iOS TestFlight builds now route remote access through our self-hosted relay (`relay.b3hub.dev`) with strict build-time checks against upstream endpoints.
- **Live Coordinator activity over relay**: Each Project Hub now publishes a single consolidated Coordinator activity row across linked devices.

### Improved

- Standardized `main` as the fork trunk branch and added configurable iOS marketing versions for CI TestFlight releases.

### Fixed

- Fixed Coordinator relay activity ordering, mid-pass event capture, restart and relink recovery, and duplicate alert suppression.

## v0.1.13-nightly.20261129.9 — 2026-11-29

First automated CI nightly release of B3 Project Hub for Apple Silicon macOS, Linux devbox servers, and iOS TestFlight.

### New

- **Automated B3 Project Hub release train**: Added GitHub Actions builds for signed and notarized Apple Silicon macOS `.dmg` installers, Linux `x64`/`arm64` CLI archives, and iOS TestFlight builds.
- **One-tap Outbox question choices**: Project Hub Outbox decisions now support structured clickable choices that sync across sessions and export/import bundles.

### Improved

- Outbox attention alerts now surface through local notifications, catch up after reconnects, and clear automatically once answered on another device.
- Coordinator model changes now rotate cleanly from durable state and alert with a fallback option if a run fails.

### Fixed

- Fixed wrapped Outbox choice buttons inside narrow Hub panes so choices read left to right and retain a visible selected badge.
