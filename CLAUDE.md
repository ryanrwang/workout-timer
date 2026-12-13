# Workout Timer

Vanilla JS/CSS/HTML workout routine manager with timer, drag-and-drop, and optional cloud sync via PHP backend. No build tools, no frameworks, no npm. Deployed via FTP to Bluehost.

## Tech Stack

- Frontend: Vanilla JS (ES6+), CSS3, HTML5 — single-file architecture (script.js, style.css, index.html)
- Backend: PHP (api.php) with file-based JSON storage in `data/users/`
- Auth: HttpOnly cookies (wt_token), fallback to Bearer token
- Icons/Fonts: Google Fonts (Inter, Material Icons) — loaded via CDN

## Key Files

| File | Purpose |
|---|---|
| `index.html` | Page shell, modal markup, script/style includes |
| `script.js` | All client logic — routing, STATE, timer, drag/drop, audio, sync |
| `style.css` | All styles, CSS variable theme at `:root` |
| `api.php` | Sync endpoints — `save` / `load` / `check` / `sessions`, cookie+Bearer auth |

## Key Commands

- **Deploy**: Push to `main` — GitHub Actions FTPs to Bluehost (`.github/workflows/deploy.yml`)
- **Run locally**: PHP-capable server required (sync calls `api.php`).
  - **Windows:** PHP 8.4 via winget at `C:\Users\DarkD\AppData\Local\Microsoft\WinGet\Packages\PHP.PHP.8.4_Microsoft.Winget.Source_8wekyb3d8bbwe\php.exe`
  - **Mac:** PHP via Homebrew at `/opt/homebrew/bin/php`
  - `.claude/launch.json` has two configs: `workout-mac` and `workout-win`. Use the one matching the current OS with `preview_start`.
- **No tests exist.**

## Architecture

- **Routing**: Hash-based (`#home`, `#edit/{id}`, `#workout/{id}`, `#stats`). `_programmaticHashChanges` counter prevents race conditions with back button. A new route must set `restored = true` in `restoreFromHash()`, or the fallback `replaceState` strips the hash.
- **State**: Runtime `STATE` object + `localStorage` for persistence. Key: `workoutTimerData`, which carries `updatedAt` (epoch ms of the last local mutation) alongside groups/archived/history.
- **Progress reconciliation**: `workoutProgress_{id}` is a snapshot of a routine as it was when written; the routine can change afterwards. `reconcileProgress(group, saved)` normalizes it so every array is parallel to `group.exercises` and `exIndex`/`setIndex` are in range. Read progress through it (or `loadReconciledProgress`) — consuming a raw snapshot throws once a routine gains, loses, or resizes exercises.
- **Session log**: The permanent record of workouts performed, in its own `workoutSessions` key and `STATE.sessions`. Records are immutable snapshots — routine edits and renames cannot rewrite history. Kept out of `workoutTimerData` deliberately: `saveData()` runs on every keystroke of the routine-name input, and out of the main sync blob because that would re-upload every workout ever recorded on each save. See "Session log schema" below.
- **Sync**: Two channels. (1) The main blob — debounced (500ms) save, flushed on `pagehide`/`visibilitychange` via `sendBeacon` (iOS-safe). Saves carry `base` (the server copy's `updatedAt` as this device last saw it, `SYNC.serverAt`, persisted in the `syncState` key); the server returns `409` with its copy when it has moved on, so a stale device can't overwrite a newer one. The app pulls on coming back on screen and every 15s while visible (`syncPull`; `load&since=` answers `unchanged` cheaply). Pull outcomes: unchanged → push anything unsynced; local unsynced=no → adopt server; both changed → `mergeServerCopy` (routines/archive/history go to whichever side has `mainEdited`; progress per routine by newest snapshot `timestamp` vs `progressCleared` marker). `followActiveWorkout` moves an open workout to the other device's newer snapshot. `syncLoad(true)` forces the server's copy and is only used by sign-in (access code, or the legacy "Link This Device"). (2) `action=sessions` — pushes only changed records and pulls only new ones, merging by id inside a single exclusive lock (`updateUserLocked`). Never use `readUser`+`writeUser` for a merge: the lock is released between them, so simultaneous appends lose one. Token stored in `syncToken` localStorage key, with a `wt_sync_token` JS cookie as fallback. Known limitation: routines/archive/history merge as a whole (no per-item clocks), so edits to them on two devices between syncs keep only one side's. `save` runs under `updateUserLocked` so it can't drop sessions a concurrent `sessions` call added.
- **Audio**: Web Audio API oscillator chime (4-note Westminster). No audio files.
- **Drag & drop**: Custom implementation for both exercise and group reordering. Desktop uses the HTML5 drag API; touch screens use a parallel `touchstart`/`touchmove`/`touchend` path (`enableTouchReorder`) grabbed by the drag handle. No auto-scroll while touch-dragging (lists are short).

## Session log schema

`workoutSessions` → `{ v, seq, migrated, pending, pendingDeleted, sessions: [], deleted: [] }`. Unknown top-level keys are preserved on write so an older build can't drop a field a newer one added.

```jsonc
{
  "id": "m5k2x9ab12cd",     // uid(); the merge key across devices
  "start": 1770000000000,   // null when unknown (card-menu Complete, thin migrations)
  "end": 1770003600000,
  "mod": 1770003600000,     // last local edit; higher mod wins a merge collision
  "groupId": "...",         // may point at a deleted routine
  "name": "Arms",           // SNAPSHOT — renaming the routine can't rewrite history
  "how": "finish" | "complete" | "auto" | "migrated",
  "edited": true,           // set by the editor; commitSession leaves these alone
  "ex": [{
    // frozen copy of the exercise definition, same field names as the live object
    "name": "...", "tool": "...", "weight": 30, "unit": "lbs",
    "reps": 8, "sets": 3, "rest": 60, "betweenRest": 120,
    "setSec": [52, 48, 50],  // parallel to sets
    "restSec": [45, 47],     // parallel to sets-1
    "betweenRestSec": 118
  }]
}
```

- **Duration encoding**: `null` = never happened · `0` = happened but untimed (bulk "Complete Set", card-menu Complete) · `n > 0` = measured seconds. Consumers counting work filter `!= null`; consumers averaging times filter `> 0`.
- **`perSet(value, i)`** — `weight` and `reps` are scalar ("same for every set") or an array (per-set). The app has no per-set entry UI yet; the helper exists so adding one needs no migration. Always read those two fields through it.
- **Read layer** — `deriveSession()` and `aggregateSessions()` are the only consumers of the raw shape. Charts and the timeline read derived objects. Keep it that way: it's what makes the schema cheap to change.
- **Nothing derived is stored.** Volume, work/rest/idle split, set counts and rest adherence are recomputed on read so they can't drift.
- **Deletes need tombstones.** `deleted: [{id, at}]` — without them a device that still holds the record pushes it back. Deleting also clears any `sessionId` still pointing at it, or the next commit resurrects it.
- **`_seq`** is server-assigned, single-writer, and the pull cursor. Never derive it from a device clock. Reset it (`resetSessionSyncCursor`) whenever the account changes.

## Rules / Constraints

- **No build process** — all files are served directly. Do not introduce bundlers, transpilers, or package managers.
- **Never modify `data/users/*.json`** — these are live user data files, excluded from git and deploys.
- **Never remove `.htaccess` files** — root handles auth header passthrough; `data/.htaccess` blocks direct file access.
- **Keep `RewriteOptions Inherit` in the root `.htaccess`** — turning on `RewriteEngine` here replaces the site root's rewrite rules, so without it the site-wide redirect to `https://www.` never runs for this app (found in the 14 Oct 2026 audit). Inherited rules run after this file's own, so the Authorization passthrough still applies first.
- **Keep single-file architecture** — all JS lives in `script.js`, all CSS in `style.css`. Do not split into modules.
- **localStorage keys are API** — changing key names (`workoutTimerData`, `workoutProgress_{id}`, `workoutSessions`, `syncToken`, `syncName`, `syncCode`, `workoutAudioMuted`, `statsUnit`) breaks existing users' data.
- **Committing a session is an upsert, never an append.** `commitSession(group, how)` is the ONE seam between live progress and the log. It stamps `sessionId` onto the progress snapshot (and onto `STATE.activeWorkout`, or `saveWorkoutProgress` drops it), so every path that can fire twice for one workout updates a single record. Commit points: `finishWorkout`, `completeRoutineProgress`, `startWorkout` on a non-resumable snapshot, reset one/all, archive delete, and the `sweepStaleProgress` init pass. Two guards protect it: `baselineSets` (a run that adds nothing to what it inherited isn't a workout) and `HOW_RANK` (a bookkeeping commit must not relabel a deliberate `finish` as `auto`).
- **Backups must carry the session log** — `exportData` includes it, and import MERGES it rather than replacing. Everything else in a backup is a snapshot you can rebuild; workout history isn't.
- **`api.php` auth flow**: cookie → Bearer header → query param (for sendBeacon). All three paths must work.
- **Access codes are the login.** Each account has a code like `abc-def-ghk` (9 letters, no i/l/o) stored as `code` in its user file and indexed code → token in `data/codes.json` (gitignored, deploy-excluded, blocked by `data/.htaccess`). The token stays the internal id and auth cookie. Lock order is user file, then index — never the reverse. Accounts without a code get one on their next `check`/`login`. Token + PIN (`action=login`, `?u=` links) is legacy and kept only for old links; new accounts have no PIN.
- **Login/register are throttled** — counters live in `data/ratelimit.json` (gitignored, deploy-excluded, blocked by `data/.htaccess`), keyed by salted hash so no raw IP or token is stored. 5 wrong PINs per token or 20 per IP in 15 min, and 20 wrong access codes per IP in 15 min; a correct PIN clears the token counter. Keys come from `REMOTE_ADDR` only — `X-Forwarded-For` is client-supplied and would let an attacker reset their own counter.
- **CSS variables define the theme** — all colors use custom properties at `:root`. Never use hardcoded color values. Translucent tints use the `-rgb` triplet twins (`rgba(var(--primary-rgb), 0.15)`) because `rgba()` can't take a hex custom property; keep each triplet in sync with its hex. The one unavoidable exception is the `<select>` caret fill, which lives inside a `data:` URI that `var()` can't reach.
- **Modals open and close via `openModal()` / `closeModal()`** — never `classList` directly. They own Escape-to-close, the Tab focus trap, and focus return. Visibility is still the `hidden` class, which the workout-view edit flow observes.
- **Backward compat**: `globalRest` on groups migrates to per-exercise `betweenRest`. Don't remove migration code. History entries written before `durationSec` existed only carry the formatted `duration` string, and the oldest carry no `groupId` either — readers must handle both, and match on `groupId` only where present.
- **`STATE.history` is legacy and frozen.** Only `finishWorkout` writes to it, exactly as before; the History modal is unchanged. The stats timeline renders legacy entries as low-detail rows and de-dupes them against sessions by `sessionId`, falling back to name + time within `MIGRATE_MATCH_MS` because the two travel on different sync channels and can arrive out of step.
- **Migration is one-shot and additive** — `migrateSessionLog()` guards on the log's `migrated` flag, promotes completed progress snapshots, and pair-merges each with a matching legacy history entry (the snapshot has the sets, the entry has the duration). It persists via `persistData()`, NOT `saveData()`: bumping `updatedAt` for bookkeeping would make the first startup pull push this device over a genuinely newer one.
- **Ids come from `uid()`** — not `Date.now().toString()`, which collides within a millisecond. Group ids are localStorage keys, hash-route segments, and history foreign keys.

## Deployment

- FTP via GitHub Actions on push to `main`
- Target: `./apps/workout/` on Bluehost
- Excludes: `.git*`, `data/users/**`
- Secrets: `FTP_SERVER`, `FTP_USERNAME`, `FTP_PASSWORD`
- **After any `.htaccess` change:** `http://www.ryanrwang.com/apps/workout/` and `https://ryanrwang.com/apps/workout/` should both return `301` to `https://www.<same host>/apps/workout/`, and login, sync (including `sendBeacon` on page hide) and `api.php` should still work.
