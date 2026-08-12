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
| `api.php` | Sync endpoint — `save` / `load` / `check` actions, cookie+Bearer auth |

## Key Commands

- **Deploy**: Push to `main` — GitHub Actions FTPs to Bluehost (`.github/workflows/deploy.yml`)
- **Run locally**: PHP-capable server required (sync calls `api.php`).
  - **Windows:** PHP 8.4 via winget at `C:\Users\DarkD\AppData\Local\Microsoft\WinGet\Packages\PHP.PHP.8.4_Microsoft.Winget.Source_8wekyb3d8bbwe\php.exe`
  - **Mac:** PHP via Homebrew at `/opt/homebrew/bin/php`
  - `.claude/launch.json` has two configs: `workout-mac` and `workout-win`. Use the one matching the current OS with `preview_start`.
- **No tests exist.**

## Architecture

- **Routing**: Hash-based (`#home`, `#edit/{id}`, `#workout/{id}`). `_programmaticHashChanges` counter prevents race conditions with back button.
- **State**: Runtime `STATE` object + `localStorage` for persistence. Key: `workoutTimerData`, which carries `updatedAt` (epoch ms of the last local mutation) alongside groups/archived/history.
- **Progress reconciliation**: `workoutProgress_{id}` is a snapshot of a routine as it was when written; the routine can change afterwards. `reconcileProgress(group, saved)` normalizes it so every array is parallel to `group.exercises` and `exIndex`/`setIndex` are in range. Read progress through it (or `loadReconciledProgress`) — consuming a raw snapshot throws once a routine gains, loses, or resizes exercises.
- **Sync**: Debounced (500ms) save to server, flushed on `pagehide`/`visibilitychange` via `sendBeacon` (iOS-safe). Conflicts resolve on `updatedAt`: a startup pull that finds the server older than local pushes local instead of overwriting (this is the offline-workout case). `syncLoad(true)` forces the server's copy and is only used by "Link This Device". Token stored in `syncToken` localStorage key, with a `wt_sync_token` JS cookie as fallback. Known limitation: no multi-tab coordination — two tabs open to the same account is last-write-wins.
- **Audio**: Web Audio API oscillator chime (4-note Westminster). No audio files.
- **Drag & drop**: Custom implementation for both exercise and group reordering. Desktop uses the HTML5 drag API; touch screens use a parallel `touchstart`/`touchmove`/`touchend` path (`enableTouchReorder`) grabbed by the drag handle. No auto-scroll while touch-dragging (lists are short).

## Rules / Constraints

- **No build process** — all files are served directly. Do not introduce bundlers, transpilers, or package managers.
- **Never modify `data/users/*.json`** — these are live user data files, excluded from git and deploys.
- **Never remove `.htaccess` files** — root handles auth header passthrough; `data/.htaccess` blocks direct file access.
- **Keep single-file architecture** — all JS lives in `script.js`, all CSS in `style.css`. Do not split into modules.
- **localStorage keys are API** — changing key names (`workoutTimerData`, `workoutProgress_{id}`, `syncToken`, `syncName`, `workoutAudioMuted`) breaks existing users' data.
- **`api.php` auth flow**: cookie → Bearer header → query param (for sendBeacon). All three paths must work.
- **Login/register are throttled** — counters live in `data/ratelimit.json` (gitignored, deploy-excluded, blocked by `data/.htaccess`), keyed by salted hash so no raw IP or token is stored. 5 wrong PINs per token or 20 per IP in 15 min; a correct PIN clears the token counter. Keys come from `REMOTE_ADDR` only — `X-Forwarded-For` is client-supplied and would let an attacker reset their own counter.
- **CSS variables define the theme** — all colors use custom properties at `:root`. Never use hardcoded color values. Translucent tints use the `-rgb` triplet twins (`rgba(var(--primary-rgb), 0.15)`) because `rgba()` can't take a hex custom property; keep each triplet in sync with its hex. The one unavoidable exception is the `<select>` caret fill, which lives inside a `data:` URI that `var()` can't reach.
- **Modals open and close via `openModal()` / `closeModal()`** — never `classList` directly. They own Escape-to-close, the Tab focus trap, and focus return. Visibility is still the `hidden` class, which the workout-view edit flow observes.
- **Backward compat**: `globalRest` on groups migrates to per-exercise `betweenRest`. Don't remove migration code. History entries written before `durationSec` existed only carry the formatted `duration` string — readers must handle both.
- **Ids come from `uid()`** — not `Date.now().toString()`, which collides within a millisecond. Group ids are localStorage keys, hash-route segments, and history foreign keys.

## Deployment

- FTP via GitHub Actions on push to `main`
- Target: `./apps/workout/` on Bluehost
- Excludes: `.git*`, `data/users/**`
- Secrets: `FTP_SERVER`, `FTP_USERNAME`, `FTP_PASSWORD`
