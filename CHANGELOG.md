# Changelog

All notable changes to **StageFlow — Concert Run-of-Show Organizer & Live Cue Player** are documented in this file.

## [2.1.5] - 2026-12-26
### Fixed
- **P0-01 Prevent Premature Fade & GO Until Target Audio Is Ready (`js/player.js`, `js/app.js`, `remote.html`):**
  - Added authoritative `isStandbyReadyForFadeGo()` validation requiring genuine `READY` state, matching standby deck, song ID, file key, media revision, valid source, no media error, and sufficient `readyState` before starting any fade on audio-backed cues.
  - Preserved normal `Fade & GO` behavior for non-audio cues (MC, Break, Changeover, and intentional Live Band songs without backing tracks).
  - Rejected `Fade & GO` (`{ ok: false, reason: 'preload_not_ready' | 'preload_error' }`) without reducing active volume, locking fade, or auto-triggering later when target audio is still loading or errored; synchronized disabled/enabled button state across Mac Show Console and Wireless Remote.
- **P0-02 Recover Standby Preload Safely After STOP (`js/player.js`):**
  - Separated playback cancellation (`_generation`) from standby preload cancellation (`_preloadToken`) and added `_reconcileStandbyPreloadAfterStop()`.
  - Prevented permanent `LOADING` lock when `STOP` occurs during async file resolution or media buffering, preserved valid `READY` standby cues without redundant reloads, scheduled non-blocking silent recovery when standby changes to an interrupted cue, and ensured audio remains silent until explicit `GO`.

## [2.1.4] - 2026-12-26
### Fixed
- **P0-01 Fade & GO Target Consistency (`js/player.js`, `js/app.js`, `remote.html`, `styles.css`):**
  - Locked the target cue throughout `Fade & GO` across all input channels (Arrow keys, mouse clicks, double-click, keyboard shortcuts, Wireless Remote, and programmatic calls).
  - Displayed `FADING → [Target Cue]` and `LOCKED TARGET` clearly on Mac Show Console, Player Dock, and Wireless Remote Monitor.
  - Prevented duplicate `Fade & GO` re-entry, prioritized `STOP` / Emergency Panic to cancel pending transitions immediately, handled natural active audio ending deterministically during fade, and guaranteed lock release on every exit path.
- **P0-02 True Audio Preload Readiness (`js/player.js`, `js/app.js`, `styles.css`):**
  - Replaced premature `standbyPreloaded = true` with true media readiness states (`idle`, `loading`, `ready`, `error`) verified via `canplay`/`canplaythrough` and `HTMLMediaElement.readyState` (never `loadedmetadata` alone).
  - Prevented stale async preload completions, cleaned up event listeners/timers, revoked unused `blob:` URLs, and fixed boot-time preload sync after `player.init()`.
  - Blocked `Fade & GO` before fading active audio if the target track fails preload, kept the current song playing, and added one-click `ERROR • Retry` recovery.
- **P1-01 Standby UI Synchronization (`js/app.js`):**
  - Unified `isItemOnAir()` across full canvas renders and in-place Standby DOM patching so `ended` and `idle` cues (including the final song after completion) can be reselected as Standby with `NEXT` highlight intact.
  - Dynamically created/updated/removed `.btn-fade-go` inside `patchStandbyInPlace()` when Standby transitions between `null` and a valid cue without rebuilding the table DOM.
- **P1-02 macOS Code Signing (`scripts/sign-macos.sh`, `package.json`):**
  - Added repeatable macOS post-build signing script (`npm run sign:macos`) that seals bundle resources cleanly and verifies via `codesign --verify --deep --strict --verbose=2`.

## [2.1.3] - 2026-12-26
### Fixed
- Targeted `.table-scroll-wrap` (instead of `#canvas-pane` which has `overflow: hidden`) in `scrollCueRowIntoComfortZone` so Arrow Up/Down and GO smoothly scroll the cue table into view.

## [2.1.2] - 2026-12-26
### Fixed
- **Silky-Smooth Arrow Key Navigation in Show Mode (`js/player.js`, `js/app.js`):**
  - Replaced full table `innerHTML` rebuilds on Standby changes (`↑` / `↓`, row click, and async preload completion) with zero-rebuild in-place DOM patching (`patchStandbyInPlace`).
  - Added viewport-aware comfort-zone scrolling (`scrollCueRowIntoComfortZone`) accounting for the sticky header and bottom Player Dock, eliminating scroll jumps and bounce even when holding Arrow keys rapidly.

## [2.1.1] - 2026-12-26
- Cancel pending audio starts on STOP, guard GO during loading and fades, and leave standby empty after the finale.
- Check required tracks, invalidate stale preloads, prioritize Panic and suppress repeated keyboard commands.
- Save project snapshots immediately and add portable .stageflow archives for project data and linked or attached audio.
- Read fragmented HTTP requests, confirm wireless actions in the player, and flag stale monitor data.

## [2.1.0] - 2026-12-26
### Added
- **QLab-Style Show Mode (`js/app.js`, `js/player.js`, `styles.css`)**
  - Auto-armed QLab keyboard control in Show Mode: `Space` = GO, `Shift+Space` = Fade & GO, `P` = Pause/Resume, `Esc` = Panic (1st press Fade Out, double-press Hard Stop), `↑`/`↓` = Step Standby with smooth auto-scroll
  - **Show Master Stopwatch (`SHOW TIME`)** tracking real-time elapsed duration of the entire concert (auto-starts on first GO + manual Start/Pause/Reset)
  - Native app behavior in Show Mode (`user-select: none`, click any row to set Standby, double-click to trigger, automatic button blur to prevent focus hijack)
- **Local Wi-Fi Live Stage Monitor, QR Code & Wireless PIN Remote (`src-tauri/src/live_server.rs`, `remote.html`)**
  - Embedded offline Rust HTTP + Server-Sent Events (SSE) server inside `StageFlow.app` with instant offline SVG QR Code generation
  - Mobile/iPad Stage Display showing live 🟢 ON AIR, 🟡 NEXT/STANDBY, real-time countdown timer, Show Time, per-device Role Filter (`MC`, `Tech`, `By Artist` with ETA countdown)
  - PIN-protected Wireless Director Remote (`GO`, `Fade & GO`, `Pause/Play`, `Fade Out`, `Stop`, `Step ↑↓`, tap cue to set Standby)
- **Per-Track Concert Pitch & Intonation Tuning DSP (`js/store.js`, `js/player.js`, `js/app.js`)**
  - One-click Concert Pitch calibration presets (`442→440 Hz`, `440→442 Hz`, `441↔440 Hz`, `443→440 Hz`, `440→432 Hz`) + custom Source/Target A4 Hz, Semitone Transpose (`-6..+6 st`), Fine Cents (`-50..+50 ct`), and A/B Bypass
- **Lossless AIFF/AIFF-C Playback (`js/aiffToWav.js`)** & **In-App Floating YouTube Reference Player**

## [2.0.0] - 2026-12-25
### Added
- **Web Audio Dual-Deck Engine & Live DSP (`js/player.js`, `js/store.js`)**
  - Dual-deck playback architecture with configurable fade-out duration and smooth gain ramping
  - Per-song **4-Band Parametric EQ** (`LOW 80Hz`, `LO-MID 350Hz`, `HI-MID 2.5kHz`, `HIGH 8kHz`) with presets, live frequency response curve graph, and active DSP indicator badge
  - Real-time **VU Output Level Meter** (`getOutputLevel`)
  - **Audio Output Device Selection** (`setSinkId` where supported by browser)
  - **Preflight Audio Check** showing missing/unlinked tracks before showtime
  - **Safe GO Lock**, **Screen Wake Lock API** (keeps screen awake during Show Mode), and **Media Session API** integration
  - Floating Mini-Player / Live Playback Deck enhancements
- **Dedicated Print / PDF Sheet Engine (`js/export.js`, `index.html`, `styles.css`)**
  - Dedicated `#print-sheet-root` clean table generator eliminating `<input>`/`<textarea>` clipping in PDF exports
  - Dynamic `@page` orientation (`Landscape` / `Portrait`) with smart column presets and customizable column selection (`printPrefs`)
  - Preset-aware CSV and LINE summary exports
- **IndexedDB v3 Storage Optimization (`js/db.js`)**
  - Separated `audioMeta` object store from `audioFiles` Blobs for fast metadata loading
  - Added `dbCopyAudioBlob` (preserves attached audio when duplicating projects) and `dbCleanupOrphanAudioBlobs`
  - Added multi-tab `onversionchange` safety handling
- **UI/UX & Performance Overhaul (`js/app.js`, `styles.css`, `js/i18n.js`)**
  - Clean 3-zone topbar with Project Quick-Switcher dropdown and consolidated More menu (`v2.0.0` version readout)
  - Zero-dependency inline SVG icon system
  - Canvas search bar with instant clear button
  - Scoped rendering (`emit(scopes)`) and O(1) song lookup index for smooth editing on 50+ song concerts
- **App Icon, Offline PWA & Tauri v2 macOS Desktop App (`icons/`, `manifest.webmanifest`, `sw.js`, `src-tauri/`)**
  - Custom StageFlow app icon (`favicon.svg`, `icon-512.png`, `apple-touch-icon.png`, macOS `.icns`)
  - Offline Service Worker (`sw.js`) + PWA manifest for standalone installation on Mac/Windows/iPad
  - Native macOS Tauri v2 desktop bundle (`StageFlow.app` & `.dmg`) with permanent local Backing Track folder access via Rust commands (`pick_audio_folder`, `scan_audio_folder`) and `asset://` direct streaming

## [1.0.4] - 2026-12-25
### Changed
- Optimized topbar, canvas toolbar, sidebar width, and cue-sheet table density for 13-inch laptops (`a615a86`).

## [1.0.3] - 2026-12-25
### Fixed
- Forced clean white-paper print/PDF styles even when Dark Theme or Show Mode is active (`bf2a3ac`).

## [1.0.2] - 2026-12-25
### Fixed
- Prevented modals from accidentally closing when dragging text selection outside the modal card onto the backdrop (`0821e0a`).

## [1.0.1] - 2026-12-25
### Fixed
- Preserved scroll positions of the left Asset Pool, right Cue-Sheet Canvas, and horizontal table wrapper across drag-and-drop updates (`8f0d12c`).
- Hid already-placed songs in the left Song Pool by default (with count indicator and persisted preference).

## [1.0.0] - 2026-12-25
### Added
- Initial release of StageFlow (`f41db61`): Production Cue-Sheet Table, Bulk Paste Songs, Drag-to-Assign Artists/Band/Tech Specs, Multi-Select Block Move, MC & Break blocks, Optional Duration Rollup, Backing Track links, IndexedDB Multi-Project Manager, Bilingual TH/EN, Light/Dark Theme, Show Runner Mode, and Local Audio Player.
